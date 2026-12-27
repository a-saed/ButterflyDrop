interface LocationLike {
  hash: string;
  pathname: string;
  search: string;
  href: string;
}
interface HistoryLike {
  replaceState(data: unknown, unused: string, url?: string): void;
}

/**
 * If the URL carries a pairing link (`#pair=…`), remove it from the address bar and history
 * right away — it holds the pairing secret — and return the full link for the dialog.
 * `restoreHash` puts back what was there before (e.g. Drop's `#session=…` on a hashchange).
 */
export function takePairLink(loc: LocationLike, hist: HistoryLike, restoreHash = ""): string | null {
  if (!loc.hash.startsWith("#pair=")) return null;
  const link = loc.href;
  hist.replaceState(null, "", `${loc.pathname}${loc.search}${restoreHash}`);
  return link;
}
