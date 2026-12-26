import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical";
import { canonicalJson as serverCanonical } from "../../../server/src/sync/canonical";

describe("canonicalJson", () => {
  it("sorts keys recursively without whitespace", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }], e: "x" })).toBe(
      '{"a":[{"c":3,"d":2}],"b":1,"e":"x"}',
    );
  });
  it("throws on undefined, NaN, Infinity, functions", () => {
    expect(() => canonicalJson({ a: undefined })).toThrow();
    expect(() => canonicalJson(NaN)).toThrow();
    expect(() => canonicalJson(Infinity)).toThrow();
    expect(() => canonicalJson(-Infinity)).toThrow();
    expect(() => canonicalJson({ f: () => 1 })).toThrow();
  });
  it("escapes strings exactly like JSON.stringify", () => {
    const s = "é😀\u2028\u2029\"\\\n\u0001";
    expect(canonicalJson(s)).toBe(JSON.stringify(s));
  });
  it("sorts by UTF-16 code unit order", () => {
    expect(canonicalJson({ "\uffff": 1, "😀": 2, a: 3 })).toBe('{"a":3,"😀":2,"\uffff":1}');
  });

  const fixtures: unknown[] = [
    null, true, false, 0, -1.5, 1e21, "", "\u2028", "é😀", [], {}, [[], {}],
    { a: {}, b: [] }, { z: { y: { x: {} } } }, { b: 1, a: 2 }, [3, 1, 2],
    { "": 1, " ": 2 }, { "\u2028": "\u2029" }, { n: null, a: [null, { b: [] }] },
    { inviter: { deviceId: "abc", publicKeySpki: "xyz" }, joiner: { deviceId: "d" } },
  ];
  it("client and server produce identical output on 20 fixtures", () => {
    expect(fixtures).toHaveLength(20);
    for (const f of fixtures) expect(serverCanonical(f)).toBe(canonicalJson(f));
  });
});
