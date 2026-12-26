import { beforeAll, describe, expect, it } from "vitest";
import { classifyPath, isOfferer, isPrivateAddress, nextBackoffMs, openSignal, sealSignal, type SignalBody } from "./peerLogic";
import { createIdentity, type Identity, type Platform } from "./identity";
import type { TrustedDevice } from "./db";

const platform: Platform = { os: "linux", browser: "chrome", form: "desktop" };

describe("isOfferer", () => {
  it("is true only for the lexicographically smaller id", () => {
    expect(isOfferer("aaa", "bbb")).toBe(true);
    expect(isOfferer("bbb", "aaa")).toBe(false);
  });
});

describe("nextBackoffMs", () => {
  it("doubles from 1 s and caps at 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(nextBackoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

type Stat = { id: string; type: string; [k: string]: unknown };
const cand = (id: string, kind: "local" | "remote", candidateType: string, address?: string): Stat => ({
  id,
  type: `${kind}-candidate`,
  candidateType,
  ...(address ? { address } : {}),
});
const pair = (id: string, extra: Record<string, unknown> = {}): Stat => ({
  id,
  type: "candidate-pair",
  localCandidateId: `${id}-L`,
  remoteCandidateId: `${id}-R`,
  ...extra,
});
function pairWith(id: string, local: string, remote: string, extra: Record<string, unknown> = {}): Stat[] {
  return [pair(id, extra), cand(`${id}-L`, "local", local), cand(`${id}-R`, "remote", remote)];
}

describe("classifyPath", () => {
  it("uses the transport's selectedCandidatePairId (Chrome)", () => {
    const stats = [
      ...pairWith("p1", "host", "host", { nominated: true, state: "succeeded" }),
      ...pairWith("p2", "relay", "srflx", { nominated: true, state: "succeeded" }),
      { id: "T", type: "transport", selectedCandidatePairId: "p2" },
    ];
    expect(classifyPath(stats)).toBe("relay");
  });

  it("uses the selected flag when there is no transport stat (Firefox)", () => {
    const stats = [
      ...pairWith("p1", "relay", "relay", { nominated: true, state: "succeeded" }),
      ...pairWith("p2", "srflx", "host", { selected: true }),
    ];
    expect(classifyPath(stats)).toBe("direct");
  });

  it("falls back to a nominated, succeeded pair", () => {
    const stats = [
      ...pairWith("p1", "relay", "host", { nominated: true, state: "failed" }),
      ...pairWith("p2", "host", "host", { nominated: true, state: "succeeded" }),
    ];
    expect(classifyPath(stats)).toBe("lan");
  });

  it("host/host is lan", () => {
    expect(classifyPath(pairWith("p", "host", "host", { selected: true }))).toBe("lan");
  });

  it("srflx/host is direct", () => {
    expect(classifyPath(pairWith("p", "srflx", "host", { selected: true }))).toBe("direct");
  });

  it("relay on either side is relay", () => {
    expect(classifyPath(pairWith("p", "relay", "host", { selected: true }))).toBe("relay");
    expect(classifyPath(pairWith("p", "host", "relay", { selected: true }))).toBe("relay");
    expect(classifyPath(pairWith("p", "srflx", "relay", { selected: true }))).toBe("relay");
  });

  const withAddrs = (l: [string, string], r: [string, string], key = "address"): Stat[] => [
    pair("p", { selected: true }),
    { ...cand("p-L", "local", l[0]), [key]: l[1] },
    { ...cand("p-R", "remote", r[0]), [key]: r[1] },
  ];

  it("host + prflx on private addresses is lan", () => {
    expect(classifyPath(withAddrs(["host", "192.168.1.10"], ["prflx", "192.168.1.20"]))).toBe("lan");
    expect(classifyPath(withAddrs(["host", "192.168.1.10"], ["prflx", "192.168.1.20"], "ip"))).toBe("lan"); // legacy field
    expect(classifyPath(withAddrs(["host", "3f9c-uuid.local"], ["prflx", "10.1.2.3"]))).toBe("lan"); // mDNS host
    expect(classifyPath(withAddrs(["prflx", "fe80::1"], ["host", "fd12::5"]))).toBe("lan");
  });

  it("public or CGNAT addresses are direct", () => {
    expect(classifyPath(withAddrs(["srflx", "203.0.113.7"], ["host", "192.168.1.20"]))).toBe("direct");
    expect(classifyPath(withAddrs(["prflx", "100.64.1.2"], ["host", "10.0.0.2"]))).toBe("direct");
    expect(classifyPath(withAddrs(["srflx", "a.local"], ["prflx", "10.0.0.2"]))).toBe("direct"); // .local only counts on host
  });

  it("relay with private addresses is still relay", () => {
    expect(classifyPath(withAddrs(["relay", "10.0.0.1"], ["host", "10.0.0.2"]))).toBe("relay");
    expect(classifyPath(withAddrs(["host", "10.0.0.1"], ["relay", "192.168.0.2"]))).toBe("relay");
  });

  it("no stats is null", () => {
    expect(classifyPath([])).toBeNull();
  });

  it("accepts a one-shot iterator (RTCStatsReport.values())", () => {
    const stats = pairWith("p", "host", "host", { selected: true });
    expect(classifyPath(new Map(stats.map((s) => [s.id, s])).values())).toBe("lan");
  });
});

describe("isPrivateAddress", () => {
  it("knows the private and link-local ranges", () => {
    for (const a of ["10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "fc00::1", "fd00:1::2", "fe80::1", "FEBF::1"]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ["100.64.1.2", "172.15.0.1", "172.32.0.1", "8.8.8.8", "2001:db8::1", "fec0::1", "", "host.local"]) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });
});

describe("sealSignal / openSignal", () => {
  let a: Identity;
  let b: Identity;
  let c: Identity;
  const trusted = (i: Identity): TrustedDevice => ({
    deviceId: i.deviceId,
    publicKeySpki: i.publicKeySpki,
    name: i.name,
    platform,
    trustedAt: 0,
    lastSeenAt: null,
  });
  beforeAll(async () => {
    [a, b, c] = await Promise.all([
      createIdentity("A", platform),
      createIdentity("B", platform),
      createIdentity("C", platform),
    ]);
  });
  const offer: SignalBody = { kind: "offer", connId: "abc", sdp: "v=0 offer" };
  const wire = (v: unknown) => JSON.parse(JSON.stringify(v));

  it("round-trips offers and ICE candidates", async () => {
    expect(await openSignal(trusted(a), b.deviceId, wire(await sealSignal(a, b.deviceId, offer)))).toEqual(offer);
    const ice: SignalBody = {
      kind: "ice",
      connId: "abc",
      candidate: { candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    };
    expect(await openSignal(trusted(a), b.deviceId, wire(await sealSignal(a, b.deviceId, ice)))).toEqual(ice);
    const end: SignalBody = { kind: "ice", connId: "abc", candidate: null };
    expect(await openSignal(trusted(a), b.deviceId, wire(await sealSignal(a, b.deviceId, end)))).toEqual(end);
  });

  it("drops undefined candidate fields so the body can be signed", async () => {
    const env = await sealSignal(a, b.deviceId, {
      kind: "ice",
      connId: "x",
      candidate: { candidate: "c", sdpMid: undefined, sdpMLineIndex: 0, usernameFragment: undefined },
    });
    expect(await openSignal(trusted(a), b.deviceId, wire(env))).toEqual({
      kind: "ice",
      connId: "x",
      candidate: { candidate: "c", sdpMLineIndex: 0 },
    });
  });

  it("rejects a tampered sdp", async () => {
    const env = wire(await sealSignal(a, b.deviceId, offer));
    env.body.sdp = "v=0 evil";
    expect(await openSignal(trusted(a), b.deviceId, env)).toBeNull();
  });

  it("rejects an envelope addressed to another device", async () => {
    const env = wire(await sealSignal(a, c.deviceId, offer));
    expect(await openSignal(trusted(a), b.deviceId, env)).toBeNull();
  });

  it("rejects an envelope signed by an untrusted key", async () => {
    const env = wire(await sealSignal(c, b.deviceId, offer));
    expect(await openSignal(trusted(a), b.deviceId, env)).toBeNull();
  });

  it("rejects malformed or unsigned envelopes", async () => {
    const t = trusted(a);
    const good = wire(await sealSignal(a, b.deviceId, offer));
    for (const env of [
      null,
      "x",
      { body: offer },
      { body: offer, sig: 5 },
      { body: { ...offer, kind: "nope" }, sig: good.sig },
      { body: { kind: "offer", connId: "abc" }, sig: good.sig },
      { body: { kind: "ice", connId: "abc", candidate: { candidate: 3 } }, sig: good.sig },
      { body: { kind: "ice", connId: "abc", candidate: { candidate: "c", sdpMLineIndex: 1.5 } }, sig: good.sig },
      { body: { ...offer, extra: 1 }, sig: good.sig },
    ]) {
      expect(await openSignal(t, b.deviceId, env)).toBeNull();
    }
  });
});
