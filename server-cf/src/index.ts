import type { Env } from "./types.js";
import { corsHeaders, errorJson, json, preflight } from "./lib/cors.js";
import { handleTurn } from "./lib/turn.js";
import { handleRelayClear, handleRelayPull, handleRelayPush } from "./lib/relay-stubs.js";

export { DropSessionDO } from "./do/DropSessionDO.js";
export { SyncHubDO } from "./do/SyncHubDO.js";

/**
 * Routes:
 *   GET  /                           → health
 *   GET  /health                     → health
 *   GET  /turn-credentials           → Cloudflare Realtime TURN creds
 *   WS   /session/:sessionId         → DropSessionDO (sharded by sessionId)
 *   WS   /sync                       → SyncHubDO (single global instance)
 *   GET  /bdp/relay/pull             → stub: empty envelopes + serverTime
 *   DELETE /bdp/relay/clear          → stub: deleted=0
 *   POST /bdp/relay/push             → 410 Gone (never silently succeed)
 *   OPTIONS *                        → CORS preflight
 */

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === "OPTIONS") return preflight(req, env);

    const url = new URL(req.url);
    const path = url.pathname;

    try {
      // ── WebSocket routes ────────────────────────────────────────────────
      if (req.headers.get("Upgrade") === "websocket") {
        const sessionMatch = path.match(/^\/session\/([A-Za-z0-9_-]{1,128})$/);
        if (sessionMatch) {
          const sessionId = sessionMatch[1];
          const id = env.DROP_SESSION.idFromName(sessionId);
          const stub = env.DROP_SESSION.get(id);
          return stub.fetch(req);
        }
        // Sync v2's client connects to the bare signaling URL (no path) —
        // same as the old Node server, which doesn't route by path either.
        // "/sync" is also accepted for explicitness.
        if (path === "/" || path === "/sync") {
          const id = env.SYNC_HUB.idFromName("singleton");
          const stub = env.SYNC_HUB.get(id);
          return stub.fetch(req);
        }
        return new Response("WebSocket route not found", { status: 404 });
      }

      // ── HTTP routes ─────────────────────────────────────────────────────
      if (path === "/" || path === "/health") {
        return json(
          {
            status: "healthy",
            service: "butterfly-drop-signaling",
            runtime: "cloudflare-workers",
            version: "0.1.0",
            timestamp: new Date().toISOString(),
          },
          req,
          env,
        );
      }

      if (path === "/turn-credentials") {
        if (req.method !== "GET") return errorJson("Method not allowed", req, env, 405);
        return handleTurn(req, env);
      }

      // BDP relay compat stubs — keep the old client happy during transition.
      if (path === "/bdp/relay/pull") {
        if (req.method !== "GET") return errorJson("Method not allowed", req, env, 405);
        return handleRelayPull(req, env);
      }
      if (path === "/bdp/relay/clear") {
        if (req.method !== "DELETE") return errorJson("Method not allowed", req, env, 405);
        return handleRelayClear(req, env);
      }
      if (path === "/bdp/relay/push") {
        if (req.method !== "POST") return errorJson("Method not allowed", req, env, 405);
        return handleRelayPush(req, env);
      }

      return new Response("Not Found", {
        status: 404,
        headers: corsHeaders(req, env, { "Content-Type": "text/plain" }),
      });
    } catch (err) {
      console.error("[worker] Unhandled error:", err);
      return errorJson("Internal Server Error", req, env, 500);
    }
  },
};
