import { afterEach, describe, expect, it, vi } from "vitest";
import { holdReload, notifyReloadGuard, setReloadBlocker, whenReloadSafe } from "./reloadGuard";

afterEach(() => setReloadBlocker(() => false));

describe("reloadGuard", () => {
  it("runs at once when nothing blocks", () => {
    const fn = vi.fn();
    whenReloadSafe(fn);
    expect(fn).toHaveBeenCalledOnce();
  });
  it("waits while blocked and runs once when unblocked", () => {
    let busy = true;
    setReloadBlocker(() => busy);
    const a = vi.fn();
    const b = vi.fn();
    whenReloadSafe(a);
    whenReloadSafe(b);
    notifyReloadGuard();
    expect(a).not.toHaveBeenCalled();
    busy = false;
    notifyReloadGuard();
    notifyReloadGuard();
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });
  it("a hold blocks on its own until released, and releasing defers to the blocker", () => {
    let busy = false;
    setReloadBlocker(() => busy);
    const release = holdReload();
    const fn = vi.fn();
    whenReloadSafe(fn);
    notifyReloadGuard();
    expect(fn).not.toHaveBeenCalled();
    busy = true; // the pairing took over before the hold was released
    release();
    release(); // idempotent
    expect(fn).not.toHaveBeenCalled();
    busy = false;
    notifyReloadGuard();
    expect(fn).toHaveBeenCalledOnce();
  });
});
