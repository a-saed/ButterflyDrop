import { describe, expect, it } from "vitest";
import { Lane } from "./lane";

describe("Lane", () => {
  it("runs one job at a time, in the order they were queued", async () => {
    const lane = new Lane();
    const log: string[] = [];
    let release!: () => void;
    const first = lane.run(async () => {
      log.push("first starts");
      await new Promise<void>((r) => (release = r));
      log.push("first ends");
      return 1;
    });
    const second = lane.run(async () => {
      log.push("second");
      return 2;
    });
    await Promise.resolve();
    release();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(log).toEqual(["first starts", "first ends", "second"]);
  });

  it("keeps going after a job fails, and gives the failure to its caller only", async () => {
    const lane = new Lane();
    const failed = lane.run(() => Promise.reject(new Error("boom")));
    const next = lane.run(async () => "ok");
    await expect(failed).rejects.toThrow("boom");
    expect(await next).toBe("ok");
  });
});
