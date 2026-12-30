import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyReloadGuard, setReloadBlocker, whenReloadSafe } from "./reloadGuard";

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
});
