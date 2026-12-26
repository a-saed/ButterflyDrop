import { canonicalJson } from "./canonical.js";

const subtle = globalThis.crypto.subtle;

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toB64url(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function deviceIdFromSpki(spkiB64: string): Promise<string> {
  const digest = await subtle.digest("SHA-256", fromB64url(spkiB64));
  return toB64url(new Uint8Array(digest)).slice(0, 22);
}

export async function verifyJson(
  spkiB64: string,
  v: unknown,
  sig: string,
): Promise<boolean> {
  try {
    const key = await subtle.importKey(
      "spki",
      fromB64url(spkiB64),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      fromB64url(sig),
      new TextEncoder().encode(canonicalJson(v)),
    );
  } catch {
    return false;
  }
}
