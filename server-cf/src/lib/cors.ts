import type { Env } from "../types.js";

const DEFAULT_ORIGINS = [
  "https://butterfly-drop.vercel.app",
  "https://butterfly-drop.pages.dev",
  "http://localhost:5173",
  "http://localhost:3000",
];

export function allowedOrigins(env: Env): string[] {
  if (!env.ALLOWED_ORIGINS) return DEFAULT_ORIGINS;
  return env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean);
}

export function pickOrigin(req: Request, env: Env): string {
  const origin = req.headers.get("Origin");
  const list = allowedOrigins(env);
  if (origin && list.includes(origin)) return origin;
  return list[0] ?? "*";
}

export function corsHeaders(req: Request, env: Env, extra: Record<string, string> = {}): HeadersInit {
  return {
    "Access-Control-Allow-Origin": pickOrigin(req, env),
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    ...extra,
  };
}

export function preflight(req: Request, env: Env): Response {
  return new Response(null, { status: 204, headers: corsHeaders(req, env) });
}

export function json(
  body: unknown,
  req: Request,
  env: Env,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(req, env, init.headers ?? {}),
    },
  });
}

export function errorJson(
  message: string,
  req: Request,
  env: Env,
  status = 500,
): Response {
  return json({ error: message }, req, env, { status });
}
