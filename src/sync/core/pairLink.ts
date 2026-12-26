const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

export function buildPairLink(origin: string, inviteId: string, secret: string): string {
  return `${origin}/#pair=${inviteId}.${secret}`;
}

/** Accepts a full link, "#pair=…", or a bare "inviteId.secret". Returns null for anything else. */
export function parsePairLink(text: string): { inviteId: string; secret: string } | null {
  let s = text.trim();
  const at = s.indexOf("#pair=");
  if (at >= 0) s = s.slice(at + "#pair=".length);
  const dot = s.indexOf(".");
  if (dot < 0) return null;
  const inviteId = s.slice(0, dot);
  const secret = s.slice(dot + 1);
  if (!ID_RE.test(inviteId) || !SECRET_RE.test(secret)) return null;
  return { inviteId, secret };
}
