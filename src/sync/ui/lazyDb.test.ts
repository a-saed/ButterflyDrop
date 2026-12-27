import { describe, expect, it, vi } from "vitest";
import { createMemorySyncDb } from "../core/db";
import { lazySyncDb } from "./lazyDb";

describe("lazySyncDb", () => {
  it("does not open the database until first use, then opens it once", async () => {
    const inner = createMemorySyncDb();
    const open = vi.fn(async () => inner);
    const db = lazySyncDb(open);
    expect(open).not.toHaveBeenCalled();
    expect(await db.getIdentity()).toBeNull();
    await db.listTrusted();
    await db.removeTrusted("x");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("forwards every method to the opened database", async () => {
    const db = lazySyncDb(async () => createMemorySyncDb());
    const d = {
      deviceId: "a".repeat(22),
      publicKeySpki: "spki",
      name: "Mac · Safari",
      platform: { os: "macos", browser: "safari", form: "desktop" } as const,
      trustedAt: 1,
      lastSeenAt: null,
    };
    await db.putTrusted(d);
    expect(await db.listTrusted()).toEqual([d]);
    await db.removeTrusted(d.deviceId);
    expect(await db.listTrusted()).toEqual([]);
  });

  it("rejects every call when opening fails, so the engine can report an error", async () => {
    const db = lazySyncDb(() => Promise.reject(new Error("blocked")));
    await expect(db.getIdentity()).rejects.toThrow("blocked");
    await expect(db.listTrusted()).rejects.toThrow("blocked");
  });
});
