import { describe, expect, it } from "vitest";
import { nextBackoffMs } from "./peerLogic";

describe("nextBackoffMs", () => {
  it("doubles from 1 s and caps at 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(nextBackoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});
