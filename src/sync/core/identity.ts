import { canonicalJson } from "./canonical";
import { fromB64url, toB64url } from "./encoding";

export type Os = "ios" | "android" | "macos" | "windows" | "linux" | "chromeos" | "other";
export type Browser = "chrome" | "edge" | "firefox" | "safari" | "brave" | "samsung" | "other";
export interface Platform {
  os: Os;
  browser: Browser;
  form: "phone" | "tablet" | "desktop";
}
export interface Identity {
  deviceId: string;
  publicKeySpki: string;
  privateKey: CryptoKey;
  name: string;
  platform: Platform;
  createdAt: number;
}

const subtle = () => globalThis.crypto.subtle;
const ECDSA = { name: "ECDSA", hash: "SHA-256" } as const;

export async function deviceIdFromSpki(spkiB64: string): Promise<string> {
  const digest = await subtle().digest("SHA-256", fromB64url(spkiB64));
  return toB64url(new Uint8Array(digest)).slice(0, 22);
}

export async function createIdentity(name: string, platform: Platform): Promise<Identity> {
  const pair = await subtle().generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const spki = await subtle().exportKey("spki", pair.publicKey);
  const publicKeySpki = toB64url(new Uint8Array(spki));
  return {
    deviceId: await deviceIdFromSpki(publicKeySpki),
    publicKeySpki,
    privateKey: pair.privateKey,
    name,
    platform,
    createdAt: Date.now(),
  };
}

export async function signJson(id: Identity, v: unknown): Promise<string> {
  const sig = await subtle().sign(
    ECDSA,
    id.privateKey,
    new TextEncoder().encode(canonicalJson(v)),
  );
  return toB64url(new Uint8Array(sig));
}

export async function verifyJson(spkiB64: string, v: unknown, sig: string): Promise<boolean> {
  try {
    const key = await subtle().importKey(
      "spki",
      fromB64url(spkiB64),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await subtle().verify(
      ECDSA,
      key,
      fromB64url(sig),
      new TextEncoder().encode(canonicalJson(v)),
    );
  } catch {
    return false;
  }
}

export function detectPlatform(
  ua: string,
  opts: { brave?: boolean; maxTouchPoints?: number } = {},
): Platform {
  let os: Os = "other";
  let form: Platform["form"] = "desktop";
  if (/iPhone|iPod/.test(ua)) {
    os = "ios";
    form = "phone";
  } else if (/iPad/.test(ua) || (/Macintosh/.test(ua) && (opts.maxTouchPoints ?? 0) > 1)) {
    os = "ios";
    form = "tablet";
  } else if (/Android/.test(ua)) {
    os = "android";
    form = /Mobile/.test(ua) ? "phone" : "tablet";
  } else if (/CrOS/.test(ua)) os = "chromeos";
  else if (/Windows/.test(ua)) os = "windows";
  else if (/Macintosh|Mac OS X/.test(ua)) os = "macos";
  else if (/Linux|X11/.test(ua)) os = "linux";

  let browser: Browser = "other";
  if (/Edg(e|A|iOS)?\//.test(ua)) browser = "edge";
  else if (/Firefox\/|FxiOS\//.test(ua)) browser = "firefox";
  else if (/SamsungBrowser\//.test(ua)) browser = "samsung";
  else if (/OPR\/|Opera/.test(ua)) browser = "other";
  else if (/Chrome\/|CriOS\//.test(ua)) browser = "chrome";
  else if (/Safari\//.test(ua)) browser = "safari";
  if (opts.brave && browser === "chrome") browser = "brave";

  return { os, browser, form };
}

const OS_NAMES: Record<Os, string> = {
  ios: "iPhone",
  android: "Android phone",
  macos: "Mac",
  windows: "Windows PC",
  linux: "Linux PC",
  chromeos: "Chromebook",
  other: "Device",
};
const BROWSER_NAMES: Record<Browser, string> = {
  chrome: "Chrome",
  edge: "Edge",
  firefox: "Firefox",
  safari: "Safari",
  brave: "Brave",
  samsung: "Samsung Internet",
  other: "Browser",
};

export function defaultDeviceName(p: Platform): string {
  let device = OS_NAMES[p.os];
  if (p.form === "tablet") {
    if (p.os === "ios") device = "iPad";
    else if (p.os === "android") device = "Android tablet";
  }
  return `${device} · ${BROWSER_NAMES[p.browser]}`;
}

export async function keyFingerprint(spkiB64: string): Promise<string> {
  const digest = new Uint8Array(
    await subtle().digest("SHA-256", fromB64url(spkiB64)),
  );
  const hex = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return hex.match(/.{4}/g)!.join(" ");
}
