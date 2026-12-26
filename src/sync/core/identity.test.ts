import { describe, expect, it } from "vitest";
import {
  createIdentity, defaultDeviceName, detectPlatform, deviceIdFromSpki,
  keyFingerprint, signJson, verifyJson, type Platform,
} from "./identity";
import { randomB64url, toB64url, fromB64url } from "./encoding";
import {
  verifyJson as serverVerify,
  deviceIdFromSpki as serverDeviceId,
} from "../../../server/src/sync/verify";

const P: Platform = { os: "linux", browser: "chrome", form: "desktop" };

describe("encoding", () => {
  it("round-trips base64url", () => {
    const b = new Uint8Array([0, 250, 251, 252, 253, 254, 255, 1]);
    const s = toB64url(b);
    expect(s).not.toMatch(/[+/=]/);
    expect(Array.from(fromB64url(s))).toEqual(Array.from(b));
    expect(randomB64url(16)).toHaveLength(22);
  });
});

describe("identity", () => {
  it("signs and verifies", async () => {
    const id = await createIdentity("A", P);
    const v = { a: 1, b: ["x"] };
    const sig = await signJson(id, v);
    expect(fromB64url(sig)).toHaveLength(64);
    expect(await verifyJson(id.publicKeySpki, v, sig)).toBe(true);
    expect(await verifyJson(id.publicKeySpki, { a: 2, b: ["x"] }, sig)).toBe(false);
  });
  it("rejects another identity's key and garbage", async () => {
    const a = await createIdentity("A", P);
    const b = await createIdentity("B", P);
    const sig = await signJson(a, { k: 1 });
    expect(await verifyJson(b.publicKeySpki, { k: 1 }, sig)).toBe(false);
    expect(await verifyJson(a.publicKeySpki, { k: 1 }, "!!!not-a-sig")).toBe(false);
    expect(await verifyJson("garbage", { k: 1 }, sig)).toBe(false);
  });
  it("deviceId is deterministic, 22 chars, matches identity", async () => {
    const id = await createIdentity("A", P);
    expect(id.deviceId).toHaveLength(22);
    expect(await deviceIdFromSpki(id.publicKeySpki)).toBe(id.deviceId);
    expect(await serverDeviceId(id.publicKeySpki)).toBe(id.deviceId);
  });
  it("private key is non-extractable", async () => {
    const id = await createIdentity("A", P);
    expect(id.privateKey.extractable).toBe(false);
  });
  it("server verifyJson accepts a client signature and rejects tampering", async () => {
    const id = await createIdentity("A", P);
    const v = { t: "hello", n: [1, { z: 1, a: 2 }] };
    const sig = await signJson(id, v);
    expect(await serverVerify(id.publicKeySpki, v, sig)).toBe(true);
    expect(await serverVerify(id.publicKeySpki, { ...v, t: "x" }, sig)).toBe(false);
    expect(await serverVerify(id.publicKeySpki, v, "garbage")).toBe(false);
  });
  it("fingerprint is 4 groups of 4 uppercase hex", async () => {
    const id = await createIdentity("A", P);
    expect(await keyFingerprint(id.publicKeySpki)).toMatch(/^([0-9A-F]{4} ){3}[0-9A-F]{4}$/);
  });
});

describe("detectPlatform", () => {
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  const PIXEL = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
  const EDGE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
  const FF = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
  const CHROME_LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  it("detects common platforms", () => {
    expect(detectPlatform(IPHONE)).toEqual({ os: "ios", browser: "safari", form: "phone" });
    expect(detectPlatform(MAC, { maxTouchPoints: 5 })).toEqual({ os: "ios", browser: "safari", form: "tablet" });
    expect(detectPlatform(MAC, { maxTouchPoints: 0 })).toEqual({ os: "macos", browser: "safari", form: "desktop" });
    expect(detectPlatform(PIXEL)).toEqual({ os: "android", browser: "chrome", form: "phone" });
    expect(detectPlatform(EDGE)).toEqual({ os: "windows", browser: "edge", form: "desktop" });
    expect(detectPlatform(FF)).toEqual({ os: "linux", browser: "firefox", form: "desktop" });
    expect(detectPlatform(CHROME_LINUX, { brave: true }).browser).toBe("brave");
  });
  it("names devices", () => {
    expect(defaultDeviceName({ os: "ios", browser: "safari", form: "phone" })).toBe("iPhone · Safari");
    expect(defaultDeviceName({ os: "macos", browser: "safari", form: "desktop" })).toBe("Mac · Safari");
    expect(defaultDeviceName({ os: "ios", browser: "safari", form: "tablet" })).toBe("iPad · Safari");
  });
});
