import type { Env } from "../types.js";
import { corsHeaders, errorJson } from "./cors.js";

interface CachedCreds {
  iceServers: unknown;
  expiresAt: number;
}

let cached: CachedCreds | null = null;

async function fetchCloudflareTurnCreds(env: Env): Promise<CachedCreds | null> {
  const keyId = env.CLOUDFLARE_TURN_KEY_ID;
  const apiToken = env.CLOUDFLARE_TURN_API_TOKEN;
  if (!keyId || !apiToken) return null;

  // Serve from cache if still valid (serve for 23h, TTL is 24h).
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached;

  const ttl = 86_400;
  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl }),
    });
    if (!response.ok) {
      console.error(`[TURN] Cloudflare API ${response.status}: ${await response.text()}`);
      return null;
    }
    const data = (await response.json()) as { iceServers?: unknown };
    if (!data.iceServers) return null;
    cached = { iceServers: data.iceServers, expiresAt: Date.now() + ttl * 1000 };
    return cached;
  } catch (err) {
    console.error("[TURN] fetch failed:", err);
    return null;
  }
}

export async function handleTurn(req: Request, env: Env): Promise<Response> {
  const creds = await fetchCloudflareTurnCreds(env);
  if (!creds) return errorJson("TURN credentials unavailable", req, env, 503);
  return new Response(JSON.stringify({ iceServers: creds.iceServers }), {
    status: 200,
    headers: corsHeaders(req, env, {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600",
    }),
  });
}
