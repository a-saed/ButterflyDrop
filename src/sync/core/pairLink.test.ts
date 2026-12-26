import { describe, expect, it } from "vitest";
import { buildPairLink, parsePairLink } from "./pairLink";

const id = "A".repeat(22);
const secret = "b_-".repeat(14) + "c"; // 43 chars
const ok = { inviteId: id, secret };

describe("pair links", () => {
  it("builds a hash-route link", () => {
    expect(buildPairLink("https://drop.example", id, secret)).toBe(`https://drop.example/#pair=${id}.${secret}`);
  });

  it("parses full URL, hash fragment and bare forms", () => {
    expect(parsePairLink(`https://drop.example/#pair=${id}.${secret}`)).toEqual(ok);
    expect(parsePairLink(`#pair=${id}.${secret}`)).toEqual(ok);
    expect(parsePairLink(`${id}.${secret}`)).toEqual(ok);
    expect(parsePairLink(`  ${id}.${secret}\n`)).toEqual(ok);
  });

  it("rejects wrong lengths, bad characters and other links", () => {
    expect(parsePairLink(`${id.slice(1)}.${secret}`)).toBeNull();
    expect(parsePairLink(`${id}.${secret}A`)).toBeNull();
    expect(parsePairLink(`${id}.${secret.slice(1)}`)).toBeNull();
    expect(parsePairLink(`${id}.${"+".repeat(43)}`)).toBeNull();
    expect(parsePairLink(`${"/".repeat(22)}.${secret}`)).toBeNull();
    expect(parsePairLink(`https://drop.example/#pair=${id}.${secret}&x=1`)).toBeNull();
    expect(parsePairLink("https://drop.example/#/session/ABCDEF")).toBeNull();
    expect(parsePairLink("https://drop.example/?code=123456")).toBeNull();
    expect(parsePairLink("")).toBeNull();
  });
});
