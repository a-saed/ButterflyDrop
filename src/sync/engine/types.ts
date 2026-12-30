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
