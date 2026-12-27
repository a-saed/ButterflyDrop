import { describe, expect, it, vi } from "vitest";
import { takePairLink } from "./pairHash";

const ID = "A".repeat(22);
const SECRET = "b".repeat(43);

function env(href: string) {
  const url = new URL(href);
  const loc = { hash: url.hash, pathname: url.pathname, search: url.search, href };
  const hist = { replaceState: vi.fn() };
  return { loc, hist };
}

describe("takePairLink", () => {
  it("returns the pairing link and strips it from history", () => {
    const { loc, hist } = env(`https://bd.app/?x=1#pair=${ID}.${SECRET}`);
    expect(takePairLink(loc, hist)).toBe(`https://bd.app/?x=1#pair=${ID}.${SECRET}`);
    expect(hist.replaceState).toHaveBeenCalledWith(null, "", "/?x=1");
  });

  it("can put a previous hash back instead of clearing it", () => {
    const { loc, hist } = env(`https://bd.app/#pair=${ID}.${SECRET}`);
    takePairLink(loc, hist, "#session=abcdefgh1234");
    expect(hist.replaceState).toHaveBeenCalledWith(null, "", "/#session=abcdefgh1234");
  });

  it("strips even a malformed pairing hash, and returns it so the dialog can say it's invalid", () => {
    const { loc, hist } = env("https://bd.app/#pair=nope");
    expect(takePairLink(loc, hist)).toBe("https://bd.app/#pair=nope");
    expect(hist.replaceState).toHaveBeenCalledOnce();
  });

  it("leaves other hashes alone", () => {
    for (const h of ["https://bd.app/#session=abcdefgh1234", "https://bd.app/", "https://bd.app/#pairing"]) {
      const { loc, hist } = env(h);
      expect(takePairLink(loc, hist)).toBeNull();
      expect(hist.replaceState).not.toHaveBeenCalled();
    }
  });
});
