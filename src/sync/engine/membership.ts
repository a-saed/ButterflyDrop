import { canonicalJson } from "../core/canonical";
import { MAX_MEMBER_RECORDS, MAX_TIME, type SharedFolder } from "./protocol";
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

/** Nothing can be later than MAX_TIME, so there a removal wins: no member may make itself permanent. */
const memberRank = (m: Member): Rank => [
  m.updatedAt,
  m.updatedAt >= MAX_TIME && m.removedAt !== undefined ? 1 : 0,
  m.updatedBy,
  canonicalJson(m),
];

/** The time for a change to something last changed at `previous`: later, also if our clock is behind. */
export const nextTime = (now: number, previous: number) => Math.min(MAX_TIME, Math.max(now, previous + 1));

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

export const findMember = (f: SharedFolder, id: DeviceId) => f.members.find((m) => m.deviceId === id);

export interface Hearing {
  me: DeviceId;
  now: number;
  from: DeviceId;
  /** `from` sent it as an offer, is an active member by it, and we are invited by it. */
  offer: boolean;
}

/** `mine` after hearing `theirs`, of which only that counts which the sender has a say in. */
export function hear(mine: SharedFolder, theirs: SharedFolder, { me, now, from, offer }: Hearing): SharedFolder {
  const trusted = isActiveMember(mine, from);
  const active = isActiveMember(mine, me);
  const sender = findMember(mine, from);
  // Of a folder we left our copy is old, so a sender it has as removed may have been invited again since.
  const hasLeft = findMember(mine, me)?.removedAt !== undefined;
  const isBack = () => hasLeft && isActiveMember(mergeFolder(mine, theirs), from);
  // We may have been away when the sender joined.
  const invites = offer && !active && (sender?.removedAt === undefined || isBack());
  // Two active members may each have the other as invited only. Each says again that it has accepted.
  const reinvites = offer && active && sender !== undefined && sender.removedAt === undefined;

  const counts = (held: Member | undefined, said: Member): Member | null => {
    if (said.deviceId === me) return held && (trusted || invites || reinvites) ? aboutUs(held, said, now) : null;
    // Whoever is removed gets nothing more, so that much we take from anyone who may invite us.
    if (invites && !trusted && (!held || said.removedAt !== undefined)) return said;
    if (said.deviceId !== from && !trusted) return null;
    if (invites && held?.removedAt !== undefined) return said;
    if (!held) return trusted ? said : null;
    if (active && held.removedAt !== undefined && said.removedAt === undefined && isSameInvitation(held, said)) {
      return isLater(said, held) ? { ...held, updatedAt: nextTime(now, said.updatedAt), updatedBy: me } : null;
    }
    return trusted ? said : answer(held, said);
  };

  const members: Member[] = [];
  let room = MAX_MEMBER_RECORDS - mine.members.length;
  for (const said of theirs.members) {
    const held = findMember(mine, said.deviceId);
    const taken = counts(held, said);
    if (!taken || (!held && room-- <= 0)) continue;
    members.push(taken);
  }
  return mergeFolder(mine, { ...(trusted ? theirs : mine), ...(invites ? nameOf(theirs) : {}), members });
}

const isLater = (a: Member, b: Member) => compare(memberRank(a), memberRank(b)) > 0;

const nameOf = ({ name, nameUpdatedAt, nameUpdatedBy }: SharedFolder) => ({ name, nameUpdatedAt, nameUpdatedBy });

/**
 * Every new invitation gets a new `addedAt`. Within one, a removal is final: an acceptance that crossed it may
 * have the later time, as clocks differ.
 */
const isSameInvitation = (a: Member, b: Member) => a.addedAt === b.addedAt && a.addedBy === b.addedBy;

/** Others can invite and remove us. Whether we have accepted or left is ours to say, so we say it again, later. */
function aboutUs(held: Member, said: Member, now: number): Member | null {
  if (!isLater(said, held)) return null;
  if (said.removedAt !== undefined) return said;
  const isActive = held.acceptedAt !== undefined && held.removedAt === undefined;
  if (said.acceptedAt === undefined && !isActive) return said;
  const { acceptedAt, removedAt, deviceId } = held;
  return { ...said, acceptedAt, removedAt, updatedAt: nextTime(now, said.updatedAt), updatedBy: deviceId };
}

/** What a device that isn't active says about itself: that it accepts the invitation we know of, or is out. */
function answer(held: Member, { acceptedAt, removedAt, updatedAt, updatedBy }: Member): Member | null {
  if (removedAt === undefined && (acceptedAt === undefined || held.removedAt !== undefined)) return null;
  return { ...held, acceptedAt, removedAt, updatedAt, updatedBy };
}

export function isActiveMember(f: SharedFolder, id: DeviceId): boolean {
  return f.members.some((m) => m.deviceId === id && m.acceptedAt !== undefined && m.removedAt === undefined);
}
