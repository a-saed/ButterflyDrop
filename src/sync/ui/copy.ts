/**
 * Every user-facing string the Sync UI derives from engine state, in one place (§8.6):
 * sentences a person would say, never protocol words.
 */
import type { DeviceView, SpeedResult } from "../core/client";
import type { Browser, Platform } from "../core/identity";
import type { PairingErrorCode } from "../core/pairing";

const MIN = 60_000;
const HOUR = 60 * MIN;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function startOfDay(t: number): number {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 0 = same local calendar day as `now`, 1 = yesterday, … */
function daysBefore(t: number, now: number): number {
  return Math.round((startOfDay(now) - startOfDay(t)) / (24 * HOUR));
}

function shortDate(t: number, now: number): string {
  const d = new Date(t);
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date(now).getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** "just now", "5 min ago", "3 h ago", "yesterday", "12 Dec" (year added when it differs). */
export function relativeTime(t: number, now: number): string {
  const diff = now - t;
  if (diff < MIN) return "just now";
  if (diff < HOUR) return `${Math.floor(diff / MIN)} min ago`;
  const days = daysBefore(t, now);
  if (diff < 12 * HOUR || days === 0) return `${Math.floor(diff / HOUR)} h ago`;
  if (days === 1) return "yesterday";
  return shortDate(t, now);
}

export type StatusTone = "connected" | "connecting" | "offline";

export function statusTone(d: DeviceView): StatusTone {
  if (d.link === "connected") return "connected";
  return d.online ? "connecting" : "offline";
}

const PATH_TEXT = { lan: "same Wi‑Fi", direct: "over the internet", relay: "via relay" } as const;

export function deviceStatus(d: DeviceView, now: number): string {
  switch (statusTone(d)) {
    case "connected":
      return d.path ? `Connected · ${PATH_TEXT[d.path]}` : "Connected";
    case "connecting":
      return d.stalled ? "Can't connect yet" : "Connecting…";
    case "offline":
      return d.lastSeenAt === null ? "Not seen yet" : `Last seen ${relativeTime(d.lastSeenAt, now)}`;
  }
}

/** Changes only when what we'd announce changes — not on RTT or last-seen ticks. */
export function statusKey(d: DeviceView): string {
  const tone = statusTone(d);
  if (tone === "connected") return `${tone}:${d.path ?? ""}`;
  return tone === "connecting" && d.stalled ? "stalled" : tone;
}

/** For the polite live region. */
export function announceStatus(d: DeviceView): string {
  switch (statusTone(d)) {
    case "connected":
      return d.path ? `${d.name} is connected · ${PATH_TEXT[d.path]}` : `${d.name} is connected`;
    case "connecting":
      return d.stalled ? `Still can't connect to ${d.name}` : `Connecting to ${d.name}…`;
    case "offline":
      return `${d.name} is offline`;
  }
}

/** Shown in the device sheet while a device is online but can't be reached. */
export function stalledHelp(name: string): { title: string; body: string } {
  return {
    title: `Can't reach ${name} yet`,
    body:
      "Both devices are online, but the network may be blocking the connection. Keep Butterfly Drop open on both — " +
      "we'll keep trying. Joining the same Wi‑Fi usually helps.",
  };
}

export const pairingErrorText: Record<PairingErrorCode, { title: string; body: string }> = {
  expired: { title: "This code expired", body: "Codes last 10 minutes. Make a new one and scan it again." },
  used: { title: "This code was already used", body: "Each code works once. Make a new one on the other device." },
  unknown: { title: "That code isn't valid", body: "Check you scanned the code from Butterfly Drop, or make a new one." },
  mismatch: { title: "The codes don't match", body: "Someone may be interfering. Start over." },
  network: { title: "Couldn't reach the other device", body: "Check both devices are online, then try again." },
  cancelled: {
    title: "Pairing stopped",
    body: "{peer} stopped pairing, or it took too long. You can start again any time.",
  },
  self: { title: "That's this device's own code", body: "Scan it from the device you want to add." },
  "rate-limited": { title: "Too many codes at once", body: "Wait a minute, then try again." },
};

export function pairingError(code: PairingErrorCode, peerName?: string): { title: string; body: string } {
  const t = pairingErrorText[code];
  return { title: t.title, body: t.body.replace("{peer}", peerName || "The other device") };
}

export function formatSpeed(mbPerSec: number): string {
  if (mbPerSec >= 10) return `${Math.round(mbPerSec)} MB/s`;
  if (mbPerSec >= 1) return `${mbPerSec.toFixed(1)} MB/s`;
  if (mbPerSec <= 0) return "0 MB/s";
  return `${Number(mbPerSec.toPrecision(1))} MB/s`;
}

export function formatLatency(ms: number): string {
  return ms < 1 ? "<1 ms" : `${Math.round(ms)} ms`;
}

/** Remaining time as m:ss, rounded up so it reads 10:00 at the start and 0:00 only at the end. */
export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function pairedOn(trustedAt: number, now: number): string {
  const days = daysBefore(trustedAt, now);
  if (days <= 0) return "Paired today";
  if (days === 1) return "Paired yesterday";
  return `Paired ${shortDate(trustedAt, now)}`;
}

export function securityCode(fingerprint: string): string {
  return `Security code ${fingerprint}`;
}

const BROWSER_NAMES: Record<Browser, string> = {
  chrome: "Chrome",
  edge: "Edge",
  firefox: "Firefox",
  safari: "Safari",
  brave: "Brave",
  samsung: "Samsung Internet",
  other: "Browser",
};

export function browserName(p: Platform): string {
  return BROWSER_NAMES[p.browser];
}

export type PlatformGlyph = "phone" | "tablet" | "laptop" | "monitor";

export function platformGlyph(p: Platform): PlatformGlyph {
  if (p.form === "phone") return "phone";
  if (p.form === "tablet") return "tablet";
  return p.os === "macos" || p.os === "chromeos" ? "laptop" : "monitor";
}

/** The browser, as a secondary label — or null when the device name already says it. */
export function platformDetail(name: string, p: Platform): string | null {
  const browser = browserName(p);
  return name.toLowerCase().includes(browser.toLowerCase()) ? null : browser;
}

/**
 * For a `network` failure while this device was still making or showing its code: the lost
 * connection is ours, not the other device's.
 */
export const selfOfflineError = {
  title: "Lost the connection",
  body: "Check you're online, then make a new code.",
} as const;

/**
 * Sizes and speeds use one unit throughout: 1 MB = 1024 × 1024 bytes, as file sizes are shown.
 * Relayed links get a smaller test — relay bandwidth is paid for and may be someone's mobile data.
 */
const MB = 1024 * 1024;
export function speedTestPlan(path: DeviceView["path"]): { bytes: number; mb: number; relay: boolean } {
  const mb = path === "relay" ? 16 : 64;
  return { bytes: mb * MB, mb, relay: path === "relay" };
}

export function speedMBps(r: SpeedResult): number {
  return r.ms > 0 ? r.bytes / MB / (r.ms / 1000) : 0;
}
