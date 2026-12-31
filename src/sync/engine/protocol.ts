import { isIgnored, MAX_PATH, normalisePath } from "./paths";
import type { ChunkRef, DeviceId, Entry, Hash, LocalRow, Member, Vv } from "./types";
import { MAX_VV } from "./versions";

export interface SharedFolder {
  folderId: string;
  name: string;
  nameUpdatedAt: number;
  nameUpdatedBy: DeviceId;
  createdBy: DeviceId;
  createdAt: number;
  members: Member[];
}

export type EngineFrame =
  | { t: "HELLO"; protocol: 2; folders: { folderId: string; epoch: string; headSeq: number }[] }
  | { t: "FOLDER_OFFER"; folder: SharedFolder }
  | { t: "FOLDER_META"; folder: SharedFolder }
  | { t: "FOLDER_ACCEPT"; folderId: string }
  | { t: "FOLDER_DECLINE"; folderId: string }
  | { t: "INDEX_REQ"; folderId: string; epoch: string; sinceSeq: number }
  | { t: "INDEX"; folderId: string; epoch: string; fromSeq: number; toSeq: number; headSeq: number; entries: Entry[] }
  | { t: "CHUNK_REQ"; requestId: number; folderId: string; hash: Hash; size: number }
  | { t: "CHUNK_ERR"; requestId: number; code: "NOT_AVAILABLE" | "READ_ERROR" }
  | { t: "CANCEL"; requestId: number }
  | { t: "SYNCED"; folderId: string; epoch: string; withSeq: number };

// Device ids, folder ids and epochs: 16 random or hashed bytes, base64url.
const ID = /^[A-Za-z0-9_-]{22}$/;
const HASH = /^[A-Za-z0-9_-]{43}$/;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{1,1024}$/;

const MIN_CHUNK = 64 * 1024;
const MAX_CHUNK = 1024 * 1024;
export const MAX_CHUNKS = 200_000;
export const MAX_MEMBERS = 64;
export const MAX_NAME = 100;
const MAX_ENTRIES = 5000;
const MAX_FOLDERS = 10_000;
export const MAX_TIME = 8.64e15;
const MAX_REQUEST_ID = 0xffffffff;
const BATCH_BYTES = 48 * 1024;

type Json = Record<string, unknown>;

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error("invalid frame");
}

function object(v: unknown): Json {
  check(typeof v === "object" && v !== null && !Array.isArray(v));
  return v as Json;
}

function list<T>(v: unknown, max: number, item: (x: unknown) => T): T[] {
  check(Array.isArray(v) && v.length <= max);
  return (v as unknown[]).map(item);
}

function unique<T>(items: T[], key: (x: T) => string): T[] {
  check(new Set(items.map(key)).size === items.length);
  return items;
}

function int(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  check(Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max);
  return v as number;
}

const time = (v: unknown) => int(v, 0, MAX_TIME);

function matching(v: unknown, pattern: RegExp): string {
  check(typeof v === "string" && pattern.test(v));
  return v as string;
}

const id = (v: unknown) => matching(v, ID);
const hash = (v: unknown) => matching(v, HASH);

function name(v: unknown): string {
  check(typeof v === "string" && v.length >= 1 && v.length <= MAX_NAME);
  return v as string;
}

function path(v: unknown): string {
  check(typeof v === "string" && v.length <= MAX_PATH && normalisePath(v) === v && !isIgnored(v));
  return v as string;
}

function vv(v: unknown): Vv {
  const components = Object.entries(object(v));
  check(components.length <= MAX_VV);
  return Object.fromEntries(components.map(([epoch, count]) => [id(epoch), int(count)]));
}

function chunk(v: unknown): ChunkRef {
  const c = object(v);
  return { hash: hash(c.hash), size: int(c.size, 1, MAX_CHUNK) };
}

function entry(v: unknown): Entry {
  const e = object(v);
  const { kind, deleted } = e;
  check(kind === "file" || kind === "dir");
  check(typeof deleted === "boolean");
  const out: Entry = {
    path: path(e.path),
    kind,
    size: int(e.size),
    mtime: time(e.mtime),
    hash: e.hash === null ? null : hash(e.hash),
    chunks: list(e.chunks, MAX_CHUNKS, chunk),
    vv: vv(e.vv),
    modifiedBy: id(e.modifiedBy),
    deleted,
  };
  if (deleted) out.deletedAt = time(e.deletedAt);

  if (deleted || kind === "dir") {
    check(out.hash === null && out.chunks.length === 0 && out.size === 0);
  } else {
    check(out.hash !== null);
    let total = 0;
    out.chunks.forEach((c, i) => {
      check(c.size >= MIN_CHUNK || i === out.chunks.length - 1);
      total += c.size;
    });
    check(total === out.size);
  }
  return out;
}

function member(v: unknown): Member {
  const m = object(v);
  const out: Member = {
    deviceId: id(m.deviceId),
    name: name(m.name),
    publicKey: matching(m.publicKey, PUBLIC_KEY),
    addedBy: id(m.addedBy),
    addedAt: time(m.addedAt),
    updatedAt: time(m.updatedAt),
    updatedBy: id(m.updatedBy),
  };
  if (m.acceptedAt !== undefined) out.acceptedAt = time(m.acceptedAt);
  if (m.removedAt !== undefined) out.removedAt = time(m.removedAt);
  return out;
}

function sharedFolder(v: unknown): SharedFolder {
  const f = object(v);
  return {
    folderId: id(f.folderId),
    name: name(f.name),
    nameUpdatedAt: time(f.nameUpdatedAt),
    nameUpdatedBy: id(f.nameUpdatedBy),
    createdBy: id(f.createdBy),
    createdAt: time(f.createdAt),
    members: unique(list(f.members, MAX_MEMBERS, member), (m) => m.deviceId),
  };
}

function helloFolder(v: unknown) {
  const f = object(v);
  return { folderId: id(f.folderId), epoch: id(f.epoch), headSeq: int(f.headSeq) };
}

function frame(f: Json): EngineFrame {
  const { t } = f;
  switch (t) {
    case "HELLO":
      check(f.protocol === 2);
      return { t, protocol: 2, folders: unique(list(f.folders, MAX_FOLDERS, helloFolder), (x) => x.folderId) };
    case "FOLDER_OFFER":
    case "FOLDER_META":
      return { t, folder: sharedFolder(f.folder) };
    case "FOLDER_ACCEPT":
    case "FOLDER_DECLINE":
      return { t, folderId: id(f.folderId) };
    case "INDEX_REQ":
      return { t, folderId: id(f.folderId), epoch: id(f.epoch), sinceSeq: int(f.sinceSeq) };
    case "INDEX": {
      const fromSeq = int(f.fromSeq, 1);
      const toSeq = int(f.toSeq, fromSeq);
      return {
        t,
        folderId: id(f.folderId),
        epoch: id(f.epoch),
        fromSeq,
        toSeq,
        headSeq: int(f.headSeq, toSeq),
        entries: unique(list(f.entries, MAX_ENTRIES, entry), (e) => e.path),
      };
    }
    case "CHUNK_REQ":
      return {
        t,
        requestId: int(f.requestId, 1, MAX_REQUEST_ID),
        folderId: id(f.folderId),
        hash: hash(f.hash),
        size: int(f.size, 1, MAX_CHUNK),
      };
    case "CHUNK_ERR": {
      const { code } = f;
      check(code === "NOT_AVAILABLE" || code === "READ_ERROR");
      return { t, requestId: int(f.requestId, 1, MAX_REQUEST_ID), code };
    }
    case "CANCEL":
      return { t, requestId: int(f.requestId, 1, MAX_REQUEST_ID) };
    case "SYNCED":
      return { t, folderId: id(f.folderId), epoch: id(f.epoch), withSeq: int(f.withSeq) };
    default:
      throw new Error("unknown frame type");
  }
}

/** A clean copy of a frame from a peer, or null. One bad part rejects the whole frame. */
export function parseFrame(raw: { t: string } & Record<string, unknown>): EngineFrame | null {
  try {
    return frame(raw);
  } catch {
    return null;
  }
}

/** Splits journal rows so each batch's entries fit `maxBytes` of JSON; a larger entry goes alone. */
export function batchEntries(rows: LocalRow[], maxBytes = BATCH_BYTES): LocalRow[][] {
  const encoder = new TextEncoder();
  const batches: LocalRow[][] = [];
  let batch: LocalRow[] = [];
  let used = 0;
  for (const row of rows) {
    // +1 for the comma or closing bracket; the opening bracket is the initial 1.
    const bytes = encoder.encode(JSON.stringify(row.entry)).length + 1;
    if (!batch.length || used + bytes > maxBytes || batch.length === MAX_ENTRIES) {
      batch = [];
      batches.push(batch);
      used = 1;
    }
    batch.push(row);
    used += bytes;
  }
  return batches;
}
