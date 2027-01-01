// BDP relay compatibility stubs.
// Keep the old client (still in the wild until the new one rolls out) able to
// call `/bdp/relay/*` without errors. The old client never calls `push` on
// production traffic, but if it ever did, a fake success would silently lose
// the envelope (the client marks it delivered and never resends). So `push`
// returns 410; `pull` and `clear` return an empty, valid result shape.

import type { Env } from "../types.js";
import { corsHeaders, json } from "./cors.js";

export function handleRelayPull(req: Request, env: Env): Response {
  return json({ envelopes: [], serverTime: Date.now() }, req, env);
}

export function handleRelayClear(req: Request, env: Env): Response {
  return json({ deleted: 0 }, req, env);
}

export function handleRelayPush(req: Request, env: Env): Response {
  return new Response(
    JSON.stringify({ error: "BDP relay is no longer supported on this server" }),
    {
      status: 410,
      headers: corsHeaders(req, env, { "Content-Type": "application/json" }),
    },
  );
}
