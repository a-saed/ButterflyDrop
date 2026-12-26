// Keep byte-identical with the other copy: src/sync/core/canonical.ts ↔ server/src/sync/canonical.ts (cross-tested).
export function canonicalJson(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
    case "boolean":
      return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new Error("canonicalJson: non-finite number");
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).sort();
      return (
        "{" +
        keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") +
        "}"
      );
    }
    default:
      throw new Error(`canonicalJson: unsupported type ${typeof v}`);
  }
}
