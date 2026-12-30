import { describe, expect, it } from "vitest";
import type { DeviceView } from "../core/client";
import type { PairingErrorCode } from "../core/pairing";
import {
  announceStatus,
  browserName,
  platformDetail,
  selfOfflineError,
  speedMBps,
  speedTestPlan,
  deviceStatus,
  formatCountdown,
  formatLatency,
  formatSpeed,
  pairedOn,
  pairingError,
  pairingErrorText,
  platformGlyph,
  relativeTime,
  securityCode,
  statusKey,
  statusTone,
} from "./copy";

// Local-time construction keeps calendar-day tests independent of the machine's time zone.
const NOW = new Date(2026, 11, 27, 15, 30, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

function device(over: Partial<DeviceView> = {}): DeviceView {
  return {
    deviceId: "d".repeat(22),
    name: "Pixel 8",
    platform: { os: "android", browser: "chrome", form: "phone" },
    trustedAt: NOW - 3 * 24 * HOUR,
    lastSeenAt: null,
    online: false,
    link: "idle",
    path: null,
    rttMs: null,
    stalled: false,
    ...over,
  };
}

describe("relativeTime", () => {
  it("says just now under a minute, and for clocks slightly ahead", () => {
    expect(relativeTime(NOW, NOW)).toBe("just now");
    expect(relativeTime(NOW - 59_000, NOW)).toBe("just now");
    expect(relativeTime(NOW + 5 * MIN, NOW)).toBe("just now");
  });
  it("counts minutes under an hour", () => {
    expect(relativeTime(NOW - MIN, NOW)).toBe("1 min ago");
    expect(relativeTime(NOW - 5 * MIN, NOW)).toBe("5 min ago");
    expect(relativeTime(NOW - 59 * MIN - 59_000, NOW)).toBe("59 min ago");
  });
  it("counts hours on the same day", () => {
    expect(relativeTime(NOW - HOUR, NOW)).toBe("1 h ago");
    expect(relativeTime(NOW - 3 * HOUR - 10 * MIN, NOW)).toBe("3 h ago");
    expect(relativeTime(new Date(2026, 11, 27, 0, 5).getTime(), NOW)).toBe("15 h ago");
  });
  it("counts hours across midnight when it was less than 12 h ago", () => {
    const at0030 = new Date(2026, 11, 28, 0, 30).getTime();
    expect(relativeTime(at0030 - 2 * HOUR, at0030)).toBe("2 h ago");
  });
  it("says yesterday for the previous calendar day", () => {
    expect(relativeTime(new Date(2026, 11, 26, 9, 0).getTime(), NOW)).toBe("yesterday");
  });
  it("shows a short date for older times, with the year only when it differs", () => {
    expect(relativeTime(new Date(2026, 11, 12, 9, 0).getTime(), NOW)).toBe("12 Dec");
    expect(relativeTime(new Date(2026, 0, 3, 9, 0).getTime(), NOW)).toBe("3 Jan");
    expect(relativeTime(new Date(2025, 10, 30, 9, 0).getTime(), NOW)).toBe("30 Nov 2025");
  });
});

describe("deviceStatus", () => {
  it("names the path when connected", () => {
    const c = { online: true, link: "connected" as const };
    expect(deviceStatus(device({ ...c, path: "lan" }), NOW)).toBe("Connected · same Wi‑Fi");
    expect(deviceStatus(device({ ...c, path: "direct" }), NOW)).toBe("Connected · over the internet");
    expect(deviceStatus(device({ ...c, path: "relay" }), NOW)).toBe("Connected · via relay");
    expect(deviceStatus(device({ ...c, path: null }), NOW)).toBe("Connected");
  });
  it("says Connecting… while online but not connected", () => {
    expect(deviceStatus(device({ online: true, link: "idle" }), NOW)).toBe("Connecting…");
    expect(deviceStatus(device({ online: true, link: "connecting" }), NOW)).toBe("Connecting…");
  });
  it("shows when an offline device was last seen", () => {
    expect(deviceStatus(device({ lastSeenAt: NOW - 10_000 }), NOW)).toBe("Last seen just now");
    expect(deviceStatus(device({ lastSeenAt: NOW - 5 * MIN }), NOW)).toBe("Last seen 5 min ago");
    expect(deviceStatus(device({ lastSeenAt: NOW - 3 * HOUR }), NOW)).toBe("Last seen 3 h ago");
    expect(deviceStatus(device({ lastSeenAt: new Date(2026, 11, 26, 8).getTime() }), NOW)).toBe("Last seen yesterday");
    expect(deviceStatus(device({ lastSeenAt: new Date(2026, 11, 12, 8).getTime() }), NOW)).toBe("Last seen 12 Dec");
  });
  it("says Not seen yet for a device never seen", () => {
    expect(deviceStatus(device(), NOW)).toBe("Not seen yet");
  });
  it("never uses protocol words", () => {
    const all = [
      device({ online: true, link: "connected", path: "relay" }),
      device({ online: true, link: "connected", path: "direct" }),
      device({ online: true }),
      device({ lastSeenAt: NOW - HOUR }),
    ].map((d) => deviceStatus(d, NOW));
    for (const s of all) expect(s).not.toMatch(/\b(seq|vv|SDP|ICE|DTLS|TURN|key)\b/i);
  });
});

describe("a stalled device", () => {
  const d = device({ online: true, link: "connecting", stalled: true });
  it("says it can't connect instead of Connecting… forever", () => {
    expect(deviceStatus(d, NOW)).toBe("Can't connect yet");
    expect(announceStatus(d)).toBe("Still can't connect to Pixel 8");
    expect(statusKey(d)).not.toBe(statusKey({ ...d, stalled: false }));
    expect(statusTone(d)).toBe("connecting");
  });
  it("offline and connected win over stalled", () => {
    expect(deviceStatus({ ...d, link: "connected" }, NOW)).toBe("Connected");
    expect(deviceStatus({ ...d, link: "idle", online: false }, NOW)).toBe("Not seen yet");
  });
});

describe("statusTone / statusKey / announceStatus", () => {
  it("maps link state to a tone", () => {
    expect(statusTone(device({ online: true, link: "connected" }))).toBe("connected");
    expect(statusTone(device({ online: true, link: "connecting" }))).toBe("connecting");
    expect(statusTone(device({ online: true, link: "idle" }))).toBe("connecting");
    expect(statusTone(device({ online: false, link: "idle" }))).toBe("offline");
  });
  it("keys on tone and path only, so RTT and last-seen ticks are not changes", () => {
    const a = device({ online: true, link: "connected", path: "lan", rttMs: 3 });
    const b = { ...a, rttMs: 40, lastSeenAt: NOW };
    expect(statusKey(a)).toBe(statusKey(b));
    expect(statusKey(a)).not.toBe(statusKey({ ...a, path: "relay" }));
    expect(statusKey(a)).not.toBe(statusKey({ ...a, link: "connecting" }));
  });
  it("announces in plain sentences", () => {
    expect(announceStatus(device({ online: true, link: "connected", path: "lan" }))).toBe(
      "Pixel 8 is connected · same Wi‑Fi",
    );
    expect(announceStatus(device({ online: true, link: "connected" }))).toBe("Pixel 8 is connected");
    expect(announceStatus(device({ online: true }))).toBe("Connecting to Pixel 8…");
    expect(announceStatus(device())).toBe("Pixel 8 is offline");
  });
});

describe("pairingErrorText", () => {
  const codes: PairingErrorCode[] = [
    "expired",
    "used",
    "unknown",
    "mismatch",
    "network",
    "cancelled",
    "self",
    "rate-limited",
  ];
  it("has a title and body for every error code", () => {
    expect(Object.keys(pairingErrorText).sort()).toEqual([...codes].sort());
    for (const c of codes) {
      expect(pairingErrorText[c].title.length).toBeGreaterThan(0);
      expect(pairingErrorText[c].body.length).toBeGreaterThan(0);
    }
  });
  it("uses the exact agreed strings", () => {
    expect(pairingErrorText.expired).toEqual({
      title: "This code expired",
      body: "Codes last 10 minutes. Make a new one and scan it again.",
    });
    expect(pairingErrorText.used).toEqual({
      title: "This code was already used",
      body: "Each code works once. Make a new one on the other device.",
    });
    expect(pairingErrorText.unknown).toEqual({
      title: "That code isn't valid",
      body: "Check you scanned the code from Butterfly Drop, or make a new one.",
    });
    expect(pairingErrorText.mismatch).toEqual({
      title: "The codes don't match",
      body: "Someone may be interfering. Start over.",
    });
    expect(pairingErrorText.network).toEqual({
      title: "Couldn't reach the other device",
      body: "Check both devices are online, then try again.",
    });
    expect(pairingErrorText.cancelled).toEqual({
      title: "Pairing stopped",
      body: "{peer} stopped pairing, or it took too long. You can start again any time.",
    });
    expect(pairingErrorText.self).toEqual({
      title: "That's this device's own code",
      body: "Scan it from the device you want to add.",
    });
    expect(pairingErrorText["rate-limited"]).toEqual({
      title: "Too many codes at once",
      body: "Wait a minute, then try again.",
    });
  });
  it("fills in the peer name, or 'The other device'", () => {
    expect(pairingError("cancelled", "Pixel 8").body).toBe(
      "Pixel 8 stopped pairing, or it took too long. You can start again any time.",
    );
    expect(pairingError("cancelled").body).toBe(
      "The other device stopped pairing, or it took too long. You can start again any time.",
    );
    expect(pairingError("expired", "Pixel 8")).toEqual(pairingErrorText.expired);
  });
});

describe("formatting", () => {
  it("formats speed with sensible precision", () => {
    expect(formatSpeed(84.37)).toBe("84 MB/s");
    expect(formatSpeed(123.9)).toBe("124 MB/s");
    expect(formatSpeed(8.44)).toBe("8.4 MB/s");
    expect(formatSpeed(0.04)).toBe("0.04 MB/s");
    expect(formatSpeed(0)).toBe("0 MB/s");
  });
  it("formats latency", () => {
    expect(formatLatency(12.4)).toBe("12 ms");
    expect(formatLatency(0)).toBe("<1 ms");
    expect(formatLatency(0.4)).toBe("<1 ms");
  });
  it("formats a countdown as m:ss, never negative", () => {
    expect(formatCountdown(10 * MIN)).toBe("10:00");
    expect(formatCountdown(9 * MIN + 41_000)).toBe("9:41");
    expect(formatCountdown(9 * MIN + 40_001)).toBe("9:41");
    expect(formatCountdown(5_000)).toBe("0:05");
    expect(formatCountdown(-1)).toBe("0:00");
  });
  it("describes when a device was paired", () => {
    expect(pairedOn(NOW - HOUR, NOW)).toBe("Paired today");
    expect(pairedOn(new Date(2026, 11, 26, 23).getTime(), NOW)).toBe("Paired yesterday");
    expect(pairedOn(new Date(2026, 11, 12).getTime(), NOW)).toBe("Paired 12 Dec");
    expect(pairedOn(new Date(2025, 6, 4).getTime(), NOW)).toBe("Paired 4 Jul 2025");
  });
  it("labels the security code in groups", () => {
    expect(securityCode("AB12 CD34 EF56 7890")).toBe("Security code AB12 CD34 EF56 7890");
  });
});

describe("platform", () => {
  it("names browsers", () => {
    expect(browserName({ os: "ios", browser: "safari", form: "phone" })).toBe("Safari");
    expect(browserName({ os: "android", browser: "samsung", form: "phone" })).toBe("Samsung Internet");
    expect(browserName({ os: "linux", browser: "other", form: "desktop" })).toBe("Browser");
  });
  it("adds the browser only when the name doesn't already say it", () => {
    const p = { os: "linux", browser: "chrome", form: "desktop" } as const;
    expect(platformDetail("Linux PC · Chrome", p)).toBeNull();
    expect(platformDetail("Studio", p)).toBe("Chrome");
    expect(platformDetail("my chrome box", p)).toBeNull();
  });
  it("picks a glyph from the form factor", () => {
    expect(platformGlyph({ os: "ios", browser: "safari", form: "phone" })).toBe("phone");
    expect(platformGlyph({ os: "ios", browser: "safari", form: "tablet" })).toBe("tablet");
    expect(platformGlyph({ os: "macos", browser: "chrome", form: "desktop" })).toBe("laptop");
    expect(platformGlyph({ os: "chromeos", browser: "chrome", form: "desktop" })).toBe("laptop");
    expect(platformGlyph({ os: "windows", browser: "edge", form: "desktop" })).toBe("monitor");
    expect(platformGlyph({ os: "linux", browser: "firefox", form: "desktop" })).toBe("monitor");
  });
});

describe("speed test plan and units", () => {
  it("sends 64 MB normally and 16 MB through a relay", () => {
    expect(speedTestPlan("lan")).toEqual({ bytes: 64 * 1024 * 1024, mb: 64, relay: false });
    expect(speedTestPlan("direct")).toEqual({ bytes: 64 * 1024 * 1024, mb: 64, relay: false });
    expect(speedTestPlan(null)).toEqual({ bytes: 64 * 1024 * 1024, mb: 64, relay: false });
    expect(speedTestPlan("relay")).toEqual({ bytes: 16 * 1024 * 1024, mb: 16, relay: true });
  });
  it("measures in the same MB as the size (1 MB = 1024 × 1024 bytes)", () => {
    expect(speedMBps({ bytes: 64 * 1024 * 1024, ms: 1000, mbPerSec: 67.1 })).toBe(64);
    expect(speedMBps({ bytes: 16 * 1024 * 1024, ms: 4000, mbPerSec: 4.19 })).toBe(4);
    expect(speedMBps({ bytes: 1024, ms: 0, mbPerSec: 0 })).toBe(0);
  });
});

describe("selfOfflineError", () => {
  it("blames this device's connection, not the other device", () => {
    expect(selfOfflineError).toEqual({
      title: "Lost the connection",
      body: "Check you're online, then make a new code.",
    });
  });
});
