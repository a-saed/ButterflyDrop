export type Hash = string;
export type DeviceId = string;
export type Vv = Record<DeviceId, number>;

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
  observed: Observed | null;
  error?: string;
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
