export type Hash = string;
export type DeviceId = string;
/**
 * Counts per epoch: a device's folder index has a random one, renewed when the device joins again. Its old
 * versions are unknown to the new index, so they must not look like earlier ones of the new.
 */
export type Vv = Record<string, number>;

export interface ChunkRef {
  hash: Hash;
  size: number;
}

export interface Entry {
  path: string;
  kind: "file" | "dir";
  size: number;
  mtime: number;
  hash: Hash | null;
  chunks: ChunkRef[];
  vv: Vv;
  modifiedBy: DeviceId;
  deleted: boolean;
  deletedAt?: number;
}

export interface Observed {
  size: number;
  mtime: number;
}

export interface LocalRow {
  folderId: string;
  entry: Entry;
  localSeq: number;
  /**
   * The localSeq at which what is stored here was last written by the applier or found by a scan. localSeq
   * also moves when only the entry is journaled again. Never sent to peers.
   */
  contentSeq: number;
  observed: Observed | null;
}

export interface Member {
  deviceId: DeviceId;
  name: string;
  publicKey: string;
  addedBy: DeviceId;
  addedAt: number;
  acceptedAt?: number;
  removedAt?: number;
  updatedAt: number;
  updatedBy: DeviceId;
}

export interface FolderRecord {
  folderId: string;
  name: string;
  nameUpdatedAt: number;
  nameUpdatedBy: DeviceId;
  createdBy: DeviceId;
  createdAt: number;
  members: Member[];
  epoch: string;
  headSeq: number;
  lastStamp: number;
  scannedSeq: number;
  status: "offered" | "active" | "left";
  /** The store looked wiped, so the folder is paused until the user confirms or the files are back. Never sent to peers. */
  emptied?: boolean;
  /**
   * We have left since the index was made, so it must be deleted before the folder is used again: a file missing
   * from it is no delete. Never sent to peers.
   */
  stale?: boolean;
  /** Who sent the offer; only while the status is "offered". */
  offeredBy?: DeviceId;
}

export interface PendingRow {
  folderId: string;
  peerId: DeviceId;
  entry: Entry;
  error?: string;
}

export interface Cursor {
  epoch: string;
  receivedUpTo: number;
  ackEpoch: string;
  ackedUpTo: number;
}
