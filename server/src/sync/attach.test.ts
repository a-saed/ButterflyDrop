import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "http";
import { clientIp } from "./attach.js";

const req = (xff: string | string[] | undefined, remote = "10.0.0.9") =>
  ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

describe("clientIp", () => {
  it("uses the last X-Forwarded-For hop (the proxy's), not a forgeable earlier one", () => {
    expect(clientIp(req("6.6.6.6, 203.0.113.7"))).toBe("203.0.113.7");
    expect(clientIp(req("203.0.113.7"))).toBe("203.0.113.7");
    expect(clientIp(req(["6.6.6.6", "203.0.113.7 "]))).toBe("203.0.113.7");
  });

  it("falls back to the socket address", () => {
    expect(clientIp(req(undefined))).toBe("10.0.0.9");
    expect(clientIp(req(" , "))).toBe("10.0.0.9");
  });
});
