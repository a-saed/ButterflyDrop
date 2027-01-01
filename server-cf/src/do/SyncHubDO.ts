import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env } from "../types.js";
import { SyncHub, type HubConn } from "../../../server/src/sync/hub.js";

/**
 * Single global SyncHub DO (routed by SYNC_HUB.idFromName("singleton")).
 * Wraps the existing `SyncHub` business-logic class — which is deliberately
 * transport-agnostic via the `HubConn` interface — and adapts a Workers
 * WebSocket to that interface.
 *
 * V1 uses regular `ws.accept()` (no hibernation). Reason: the sync feature is
 * still pre-launch per T3-Code; no production users connect to /sync yet, so
 * the DO never spawns and duration cost is zero. Once sync has live users,
 * migrate to hibernation (state.acceptWebSocket) with SQLite-backed hub state
 * so device/trust/invite data survives wake cycles.
 */

const MAX_MESSAGE_BYTES = 64 * 1024;

export class SyncHubDO implements DurableObject {
  private readonly hub: SyncHub;
  private readonly connByWs = new WeakMap<WebSocket, HubConn>();

  constructor(_state: DurableObjectState, _env: Env) {
    this.hub = new SyncHub();
  }

  async fetch(req: Request): Promise<Response> {
    const upgrade = req.headers.get("Upgrade");
    if (upgrade !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    this.wireSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private wireSocket(ws: WebSocket): void {
    const conn: HubConn = {
      send: (msg) => {
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          /* socket gone; close handler will detach */
        }
      },
      close: (code, reason) => {
        try {
          ws.close(code, reason);
        } catch {
          /* already gone */
        }
      },
    };
    this.connByWs.set(ws, conn);
    this.hub.attach(conn);

    ws.addEventListener("message", (event: MessageEvent) => {
      const raw = event.data as string | ArrayBuffer;
      const byteLength =
        typeof raw === "string" ? new TextEncoder().encode(raw).length : raw.byteLength;
      if (byteLength > MAX_MESSAGE_BYTES) {
        try {
          ws.close(1009, "message too big");
        } catch {
          /* ignore */
        }
        return;
      }
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
      let msg: { type: string } & Record<string, unknown>;
      try {
        msg = JSON.parse(text);
      } catch {
        try {
          ws.send(JSON.stringify({ type: "error", error: "Invalid message format" }));
        } catch {
          /* ignore */
        }
        return;
      }
      if (typeof msg.type !== "string" || !msg.type.startsWith("sync-")) {
        try {
          ws.send(JSON.stringify({ type: "error", error: "Non-sync message on /sync endpoint" }));
        } catch {
          /* ignore */
        }
        return;
      }
      void this.hub.handle(conn, msg);
    });

    ws.addEventListener("close", () => {
      this.hub.detach(conn);
      this.connByWs.delete(ws);
    });

    ws.addEventListener("error", () => {
      this.hub.detach(conn);
      this.connByWs.delete(ws);
    });
  }
}
