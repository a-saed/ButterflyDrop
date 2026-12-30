import type { IncomingMessage } from "http";
import { WebSocket, type ServerOptions, type WebSocketServer } from "ws";
import type { HubConn, SyncHub } from "./hub.js";

/**
 * WebSocketServer options shared by the real server and the integration tests. `maxPayload` makes
 * `ws` close an oversized message's socket with 1009 before any handler sees it.
 */
export const WSS_OPTIONS = {
  perMessageDeflate: false, // Disable for better performance
  clientTracking: true,
  maxPayload: 64 * 1024,
} as const satisfies ServerOptions;

/** A sync socket that answers nothing for one whole round is dropped (so within 30–60 s). */
export const SYNC_HEARTBEAT_MS = 30_000;

/** The handlers for everything that isn't sync (Drop's session signaling). */
export interface OtherTraffic {
  onConnection?(ws: WebSocket, clientIp: string | undefined): void;
  /** A parsed non-`sync-*` message. A throw is answered with "Invalid message format". */
  onMessage(ws: WebSocket, message: unknown): void;
  onClose?(ws: WebSocket, clientIp: string | undefined): void;
}

/**
 * The last `X-Forwarded-For` hop, the one our proxy (Render) appended, else the socket's peer
 * address. Earlier hops come from the client and can be forged. Logging only.
 */
export function clientIp(req: IncomingMessage): string | undefined {
  const xff = req.headers["x-forwarded-for"];
  const raw = Array.isArray(xff) ? xff.join(",") : xff;
  const last = raw?.split(",").map((h) => h.trim()).filter(Boolean).at(-1);
  return last || req.socket.remoteAddress;
}

function isSyncMessage(m: unknown): m is { type: string } & Record<string, unknown> {
  const type = (m as { type?: unknown } | null)?.type;
  return typeof type === "string" && type.startsWith("sync-");
}

/**
 * Wire every connection of `wss` to the sync hub: attach on connect, `sync-*` messages to the hub,
 * detach on close. Everything else goes to `other` unchanged.
 */
export function attachSyncHub(
  wss: WebSocketServer,
  hub: SyncHub,
  other: OtherTraffic,
  opts: { heartbeatMs?: number } = {},
): void {
  // Sockets that speak sync → heard from since the last round. A suspended phone's socket can stay
  // "open" for many minutes; without this the device would look online to the others all that time.
  // Drop's sockets are left alone.
  const alive = new Map<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const [ws, heard] of alive) {
      if (!heard) {
        ws.terminate(); // its "close" handler does the rest
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, opts.heartbeatMs ?? SYNC_HEARTBEAT_MS);
  heartbeat.unref();
  wss.on("close", () => clearInterval(heartbeat));

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const ip = clientIp(req);
    other.onConnection?.(ws, ip);

    const hubConn: HubConn = {
      send: (msg) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      },
      close: (code, reason) => ws.close(code, reason),
    };
    hub.attach(hubConn);

    ws.on("pong", () => {
      if (alive.has(ws)) alive.set(ws, true);
    });

    ws.on("message", (data: Buffer) => {
      if (alive.has(ws)) alive.set(ws, true);
      try {
        const message: unknown = JSON.parse(data.toString());
        if (isSyncMessage(message)) {
          alive.set(ws, true);
          // Sync payloads are deliberately not logged.
          void hub.handle(hubConn, message);
          return;
        }
        other.onMessage(ws, message);
      } catch (error: unknown) {
        console.error("Failed to parse message:", error);
        ws.send(
          JSON.stringify({
            type: "error",
            sessionId: "",
            error: "Invalid message format",
          }),
        );
      }
    });

    ws.on("close", () => {
      alive.delete(ws);
      hub.detach(hubConn);
      other.onClose?.(ws, ip);
    });

    ws.on("error", (error: Error) => {
      console.error("WebSocket error:", error);
    });
  });
}
