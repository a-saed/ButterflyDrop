import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env } from "../types.js";

/**
 * A single Drop session. One DO per sessionId (sharded by DROP_SESSION.idFromName).
 * Relays WebRTC signaling (offer, answer, ice-candidate) between peers that
 * joined the same session. Uses WebSocket Hibernation so the DO can sleep
 * between events without dropping connections.
 *
 * Behavioural contract preserved from the Node server:
 *  - session-create and session-join are equivalent (P2P model, no sender/receiver)
 *  - if a peerId reconnects on a new socket, the old one is closed with 4001 "superseded"
 *  - on disconnect, wait 12s grace before removing the peer (client auto-reconnect window)
 *  - offer/answer/ice-candidate are forwarded to the target peer with senderPeerId attached
 *  - `ping` → `pong`
 */

const PEER_GRACE_MS = 12_000;
const ID_MAX = 128;
// Matches the old Node server's shared `ws` WebSocketServer maxPayload, which
// capped every message (Drop and Sync traffic alike) at 64 KiB and closed the
// socket with 1009 when exceeded.
const MAX_MESSAGE_BYTES = 64 * 1024;

/** Byte length of a WS message payload, not JS string length (UTF-16 code units undercount multi-byte text). */
function byteLengthOf(raw: string | ArrayBuffer): number {
  return typeof raw === "string" ? new TextEncoder().encode(raw).length : raw.byteLength;
}

interface PeerAttachment {
  peerId: string;
  peerName: string;
  deviceType: string;
  joinedAt: number;
}

interface DropMsg {
  type: string;
  sessionId?: string;
  peerId?: string;
  peerName?: string;
  deviceType?: string;
  data?: unknown;
}

function isStr(v: unknown, max = ID_MAX): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

export class DropSessionDO implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly sql: SqlStorage;

  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
    this.sql = state.storage.sql;
    // Track peers whose socket closed but are still within the grace window.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_removal (
        peer_id TEXT PRIMARY KEY,
        deadline_ms INTEGER NOT NULL
      )
    `);
  }

  async fetch(req: Request): Promise<Response> {
    const upgrade = req.headers.get("Upgrade");
    if (upgrade !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ── WebSocket Hibernation API handlers ────────────────────────────────────

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (byteLengthOf(raw) > MAX_MESSAGE_BYTES) {
      try {
        ws.close(1009, "message too big");
      } catch {
        /* already gone */
      }
      return;
    }

    let msg: DropMsg;
    try {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      msg = JSON.parse(text) as DropMsg;
    } catch {
      this.sendError(ws, "Invalid message format");
      return;
    }

    switch (msg.type) {
      case "session-create":
      case "session-join":
        return this.handleJoin(ws, msg);
      case "offer":
        return this.forward(ws, msg, "offer");
      case "answer":
        return this.forward(ws, msg, "answer");
      case "ice-candidate":
        return this.forward(ws, msg, "ice-candidate");
      case "session-leave":
        return this.handleLeave(ws, msg);
      case "ping":
        return this.safeSend(ws, { type: "pong" });
      case "pong":
        return;
      default:
        console.warn(`[drop] Unhandled message type: ${msg.type}`);
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment) return;
    const { peerId } = attachment;

    // If another WS already holds this peerId (reconnection happened concurrently), keep the peer.
    if (this.findPeer(peerId)) return;

    const deadline = Date.now() + PEER_GRACE_MS;
    this.sql.exec(
      "INSERT OR REPLACE INTO pending_removal (peer_id, deadline_ms) VALUES (?, ?)",
      peerId,
      deadline,
    );
    await this.ensureAlarm(deadline);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("[drop] WebSocket error:", error);
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const rows = this.sql
      .exec<{ peer_id: string; deadline_ms: number }>("SELECT peer_id, deadline_ms FROM pending_removal")
      .toArray();

    let removedAny = false;
    let nextDeadline: number | null = null;
    for (const { peer_id: peerId, deadline_ms: deadline } of rows) {
      if (deadline > now) {
        if (nextDeadline === null || deadline < nextDeadline) nextDeadline = deadline;
        continue;
      }
      // Re-check for live socket: a reconnect may have happened after we scheduled.
      if (this.findPeer(peerId)) {
        this.sql.exec("DELETE FROM pending_removal WHERE peer_id = ?", peerId);
        continue;
      }
      this.sql.exec("DELETE FROM pending_removal WHERE peer_id = ?", peerId);
      removedAny = true;
    }

    if (removedAny) this.broadcastPeerList();
    if (nextDeadline !== null) await this.state.storage.setAlarm(nextDeadline);
  }

  // ── Drop message handlers ─────────────────────────────────────────────────

  private handleJoin(ws: WebSocket, msg: DropMsg): void {
    if (!isStr(msg.sessionId)) {
      this.sendError(ws, "Session ID required");
      return;
    }
    const peerId = isStr(msg.peerId) ? msg.peerId : `peer-${Date.now()}`;
    const peerName = isStr(msg.peerName, 200) ? msg.peerName : "Unknown Device";
    const deviceType = isStr(msg.deviceType, 32) ? msg.deviceType : "desktop";

    // Same peerId on a different socket → supersede the old one.
    const existing = this.findPeer(peerId);
    if (existing && existing !== ws) {
      try {
        existing.close(4001, "superseded");
      } catch {
        /* already gone */
      }
    }

    ws.serializeAttachment({
      peerId,
      peerName,
      deviceType,
      joinedAt: Date.now(),
    } satisfies PeerAttachment);

    // If this peerId was pending removal, cancel it.
    this.sql.exec("DELETE FROM pending_removal WHERE peer_id = ?", peerId);

    const peers = this.peerList();
    this.broadcastPeerList(peers);
    this.safeSend(ws, {
      type: msg.type,
      sessionId: msg.sessionId,
      peers,
      success: true,
    });
  }

  private handleLeave(ws: WebSocket, msg: DropMsg): void {
    const attachment = ws.deserializeAttachment() as PeerAttachment | null;
    if (!attachment) return;
    if (msg.peerId && msg.peerId !== attachment.peerId) return;
    try {
      ws.close(1000, "session-leave");
    } catch {
      /* ignore */
    }
    // webSocketClose will fire the grace-period scheduling.
  }

  private forward(ws: WebSocket, msg: DropMsg, type: string): void {
    if (!isStr(msg.sessionId)) return this.sendError(ws, "Session ID required");
    if (!isStr(msg.peerId)) return this.sendError(ws, "Target peer ID required");

    const sender = ws.deserializeAttachment() as PeerAttachment | null;
    const senderPeerId = sender?.peerId;
    const target = this.findPeer(msg.peerId);
    if (!target) return this.sendError(ws, "Target peer not found");

    this.safeSend(target, {
      type,
      sessionId: msg.sessionId,
      peerId: senderPeerId,
      data: msg.data,
    });
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private findPeer(peerId: string): WebSocket | null {
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment() as PeerAttachment | null;
      if (a?.peerId === peerId) return ws;
    }
    return null;
  }

  private peerList(): Array<{ id: string; name: string; deviceType: string; isOnline: boolean }> {
    const out: Array<{ id: string; name: string; deviceType: string; isOnline: boolean }> = [];
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment() as PeerAttachment | null;
      if (!a) continue;
      out.push({ id: a.peerId, name: a.peerName, deviceType: a.deviceType, isOnline: true });
    }
    return out;
  }

  private broadcastPeerList(peers?: ReturnType<DropSessionDO["peerList"]>): void {
    const list = peers ?? this.peerList();
    for (const ws of this.state.getWebSockets()) {
      this.safeSend(ws, { type: "peer-list", peers: list });
    }
  }

  private safeSend(ws: WebSocket, msg: object): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* already closed */
    }
  }

  private sendError(ws: WebSocket, error: string): void {
    this.safeSend(ws, { type: "error", error });
  }

  private async ensureAlarm(at: number): Promise<void> {
    const existing = await this.state.storage.getAlarm();
    if (existing === null || existing > at) {
      await this.state.storage.setAlarm(at);
    }
  }
}
