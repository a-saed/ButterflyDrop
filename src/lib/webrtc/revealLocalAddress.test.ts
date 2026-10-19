import { describe, it, expect, vi } from "vitest";
import { revealLocalAddress } from "@/lib/webrtc/revealLocalAddress";
const err = (name: string) => Object.assign(new Error(name), { name });
const stream = (stop = vi.fn()) => ({ getTracks: () => [{ stop }, { stop }] });

describe("revealLocalAddress", () => {
  it("is unsupported without getUserMedia", async () => { expect(await revealLocalAddress(undefined)).toEqual({ granted: false, reason: "unsupported" }); });
  it("grants with video and stops every track", async () => {
    const stop = vi.fn(); const gum = vi.fn().mockResolvedValue(stream(stop));
    expect(await revealLocalAddress(gum)).toEqual({ granted: true, kind: "video" });
    expect(gum).toHaveBeenCalledWith({ video: true }); expect(stop).toHaveBeenCalledTimes(2);
  });
  it("falls back to audio when no camera exists", async () => {
    const gum = vi.fn().mockRejectedValueOnce(err("NotFoundError")).mockResolvedValueOnce(stream());
    expect(await revealLocalAddress(gum)).toEqual({ granted: true, kind: "audio" });
    expect(gum).toHaveBeenNthCalledWith(2, { audio: true });
  });
  it("reports denied on NotAllowedError without trying audio", async () => {
    const gum = vi.fn().mockRejectedValue(err("NotAllowedError"));
    expect(await revealLocalAddress(gum)).toEqual({ granted: false, reason: "denied" }); expect(gum).toHaveBeenCalledTimes(1);
  });
  it("reports unavailable when neither device exists", async () => {
    const gum = vi.fn().mockRejectedValue(err("NotFoundError"));
    expect(await revealLocalAddress(gum)).toEqual({ granted: false, reason: "unavailable" });
  });
  it("still grants when a track's stop() throws", async () => {
    const gum = vi.fn().mockResolvedValue(stream(vi.fn(() => { throw new Error("boom"); })));
    expect(await revealLocalAddress(gum)).toEqual({ granted: true, kind: "video" });
  });
});
