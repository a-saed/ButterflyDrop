import { createHash } from "node:crypto";
import { ChangedError, NotEmptyError, NotFoundError, type ChunkCache, type LocalStore } from "../engine/store";
import type { Hash, Observed } from "../engine/types";

type Node = { kind: "dir"; mtime: number } | { kind: "file"; mtime: number; data: Uint8Array; sha256?: string };

const encoder = new TextEncoder();
/** Kept, as nobody changes `data` in place. */
const hashOf = (node: Extract<Node, { kind: "file" }>) =>
  (node.sha256 ??= createHash("sha256").update(node.data).digest("hex"));
const foldCase = (path: string) => path.toUpperCase();
const sizeOf = (node: Node) => (node.kind === "file" ? node.data.length : 0);

function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export class MemoryStore implements LocalStore {
  trashed: string[] = [];
  private readonly trashedHashes = new Set<string>();
  /** As on most disks of Macs and PCs: two names that differ only by case can't both exist. */
  caseInsensitive = false;
  failOn: { write?: (path: string) => Error | null; read?: (path: string) => Error | null } = {};
  private readonly nodes = new Map<string, Node>();
  // Outlives deletion, so a recreated path never repeats an earlier mtime.
  private readonly stamps = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async *list() {
    // Code-unit order puts every dir before its children.
    const snapshot = [...this.nodes.keys()].sort().map((path) => {
      const node = this.nodes.get(path)!;
      return { path, kind: node.kind, size: sizeOf(node), mtime: node.mtime };
    });
    for (const item of snapshot) {
      await Promise.resolve();
      yield item;
    }
  }

  async stat(path: string) {
    const node = this.nodes.get(path);
    return node ? { kind: node.kind, size: sizeOf(node), mtime: node.mtime } : null;
  }

  async read(path: string): Promise<ReadableStream<Uint8Array>> {
    const data = this.fileData(path).slice();
    return new ReadableStream({
      start(controller) {
        if (data.length) controller.enqueue(data);
        controller.close();
      },
    });
  }

  async readRange(path: string, offset: number, size: number): Promise<Uint8Array> {
    return this.fileData(path).slice(offset, offset + size);
  }

  async write(path: string, chunks: AsyncIterable<Uint8Array>, expected?: Observed | null): Promise<Observed> {
    const failure = this.failOn.write?.(path);
    if (failure) throw failure;
    this.checkWritable(path, expected);
    const parts: Uint8Array[] = [];
    for await (const chunk of chunks) parts.push(new Uint8Array(chunk));
    this.checkWritable(path, expected);
    return this.put(path, concat(parts));
  }

  async mkdir(path: string): Promise<void> {
    this.makeDirs(path);
  }

  async trash(path: string, expected?: Observed): Promise<void> {
    if (expected) this.checkExpected(path, expected);
    const node = this.nodes.get(path);
    if (!node) throw new NotFoundError(path);
    if (node.kind === "file") {
      this.trashed.push(path);
      this.trashedHashes.add(hashOf(node));
    } else if (this.below(path).length > 0) throw new NotEmptyError(path);
    this.nodes.delete(path);
  }

  userWrite(path: string, data: Uint8Array | string): void {
    this.checkWritable(path);
    this.put(path, typeof data === "string" ? encoder.encode(data) : new Uint8Array(data));
  }

  userDelete(path: string): void {
    if (!this.nodes.has(path)) throw new NotFoundError(path);
    for (const p of [path, ...this.below(path)]) this.nodes.delete(p);
  }

  /** A file, or a dir with everything in it. */
  userMove(from: string, to: string): void {
    if (!this.nodes.has(from)) throw new NotFoundError(from);
    if (this.nodes.has(to) || to.startsWith(`${from}/`)) throw new Error(`can't move ${from} to ${to}`);
    const before = [...this.nodes];
    const moved = [from, ...this.below(from)].sort().map((path) => [path, this.nodes.get(path)!] as const);
    // First, as the new name may be the old one in another case.
    this.userDelete(from);
    try {
      this.checkParents(to);
    } catch (error) {
      this.nodes.clear();
      for (const [path, node] of before) this.nodes.set(path, node);
      throw error;
    }
    const parent = ancestors(to).at(-1);
    if (parent !== undefined) this.makeDirs(parent);
    for (const [path, node] of moved) {
      const target = to + path.slice(from.length);
      if (node.kind === "dir") this.makeDirs(target);
      else this.put(target, node.data);
    }
  }

  userRead(path: string): Uint8Array {
    return this.fileData(path);
  }

  /** The folder's disk is gone, with the trash. Call the result to bring back what was on it. */
  wipe(): () => void {
    const before = [...this.nodes];
    const trash = [...this.trashedHashes];
    this.nodes.clear();
    this.trashedHashes.clear();
    return () => {
      for (const hash of trash) this.trashedHashes.add(hash);
      for (const [path, node] of before) {
        if (this.nodes.has(path)) continue;
        this.checkParents(path);
        this.nodes.set(path, node);
      }
    };
  }

  /** By SHA-256. */
  isInTrash(hash: string): boolean {
    return this.trashedHashes.has(hash);
  }

  /** path → sha-256 hex of the content; dirs → "dir". */
  files(): Map<string, string> {
    return new Map([...this.nodes].map(([path, node]) => [path, node.kind === "dir" ? "dir" : hashOf(node)]));
  }

  private fileData(path: string): Uint8Array {
    const failure = this.failOn.read?.(path);
    if (failure) throw failure;
    const node = this.nodes.get(path);
    if (node?.kind !== "file") throw new NotFoundError(path);
    return node.data;
  }

  private below(path: string): string[] {
    return [...this.nodes.keys()].filter((p) => p.startsWith(`${path}/`));
  }

  /** Throws if a parent of `path` is a file, or if `path` or a parent exists under a name in another case. */
  private checkParents(path: string): void {
    if (path.split("/").some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`invalid path: ${path}`);
    }
    for (const dir of ancestors(path)) {
      if (this.nodes.get(dir)?.kind === "file") throw new Error(`not a directory: ${dir}`);
    }
    if (this.caseInsensitive) this.checkNames([...ancestors(path), path]);
  }

  private checkNames(paths: string[]): void {
    const stored = new Map([...this.nodes.keys()].map((p) => [foldCase(p), p]));
    for (const path of paths) {
      const name = stored.get(foldCase(path));
      if (name !== undefined && name !== path) throw new Error(`${path} exists as ${name}`);
    }
  }

  private checkWritable(path: string, expected?: Observed | null): void {
    this.checkParents(path);
    if (this.nodes.get(path)?.kind === "dir") throw new Error(`is a directory: ${path}`);
    if (expected !== undefined) this.checkExpected(path, expected);
  }

  private checkExpected(path: string, expected: Observed | null): void {
    const node = this.nodes.get(path);
    const same = expected === null ? !node : node && sizeOf(node) === expected.size && node.mtime === expected.mtime;
    if (!same) throw new ChangedError(path);
  }

  private makeDirs(path: string): void {
    this.checkParents(path);
    if (this.nodes.get(path)?.kind === "file") throw new Error(`file exists: ${path}`);
    for (const dir of [...ancestors(path), path]) {
      if (!this.nodes.has(dir)) this.nodes.set(dir, { kind: "dir", mtime: this.stamp(dir) });
    }
  }

  private put(path: string, data: Uint8Array): Observed {
    const parent = ancestors(path).at(-1);
    if (parent !== undefined) this.makeDirs(parent);
    const mtime = this.stamp(path);
    this.nodes.set(path, { kind: "file", mtime, data });
    return { size: data.length, mtime };
  }

  private stamp(path: string): number {
    const mtime = Math.max(this.now(), (this.stamps.get(path) ?? -Infinity) + 1);
    this.stamps.set(path, mtime);
    return mtime;
  }
}

export class MemoryChunkCache implements ChunkCache {
  private readonly chunks = new Map<Hash, Uint8Array>();

  get size(): number {
    return this.chunks.size;
  }

  async has(h: Hash): Promise<boolean> {
    return this.chunks.has(h);
  }

  async get(h: Hash): Promise<Uint8Array | null> {
    return this.chunks.get(h)?.slice() ?? null;
  }

  async put(h: Hash, data: Uint8Array): Promise<void> {
    this.chunks.set(h, new Uint8Array(data));
  }

  async delete(h: Hash): Promise<void> {
    this.chunks.delete(h);
  }
}
