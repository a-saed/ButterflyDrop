import { canonicalJson } from "../core/canonical";
import type { SharedFolder } from "./protocol";
import type { DeviceId, Member } from "./types";

type Rank = (string | number)[];

/** Code-unit order, not localeCompare: every device must reach the same answer. */
function compare(a: Rank, b: Rank): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

const memberRank = (m: Member): Rank => [m.updatedAt, m.updatedBy, canonicalJson(m)];

/** Both arguments must be the same folderId. */
export function mergeFolder(mine: SharedFolder, theirs: SharedFolder): SharedFolder {
  const members = new Map<DeviceId, Member>();
  for (const input of [...mine.members, ...theirs.members]) {
    // A copy, without the fields set to undefined that canonicalJson rejects.
    const m: Member = JSON.parse(JSON.stringify(input));
    const held = members.get(m.deviceId);
    if (!held || compare(memberRank(m), memberRank(held)) > 0) members.set(m.deviceId, m);
  }
  const named =
    compare(
      [theirs.nameUpdatedAt, theirs.nameUpdatedBy, theirs.name],
      [mine.nameUpdatedAt, mine.nameUpdatedBy, mine.name],
    ) > 0
      ? theirs
      : mine;
  // These never change; if two copies disagree anyway, the earliest wins.
  const origin = compare([theirs.createdAt, theirs.createdBy], [mine.createdAt, mine.createdBy]) < 0 ? theirs : mine;
  return {
    folderId: theirs.folderId < mine.folderId ? theirs.folderId : mine.folderId,
    name: named.name,
    nameUpdatedAt: named.nameUpdatedAt,
    nameUpdatedBy: named.nameUpdatedBy,
    createdBy: origin.createdBy,
    createdAt: origin.createdAt,
    members: [...members.values()].sort((a, b) => compare([a.deviceId], [b.deviceId])),
  };
}

export function isActiveMember(f: SharedFolder, id: DeviceId): boolean {
  return f.members.some((m) => m.deviceId === id && m.acceptedAt !== undefined && m.removedAt === undefined);
}
