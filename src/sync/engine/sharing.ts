import { canonicalJson } from "../core/canonical";
import { randomB64url } from "../core/encoding";
import type { FolderDb } from "./folderDb";
import { Lane } from "./lane";
import { findMember, hear, isActiveMember, mergeFolder, nextTime } from "./membership";
import { MAX_MEMBERS, MAX_NAME, type EngineFrame, type SharedFolder } from "./protocol";
import { isKeyOf, type PeerSession, type SharingFrame } from "./session";
import type { DeviceId, FolderRecord, Member } from "./types";

/** Offers from one peer that may wait for an answer, so that it can't fill the database with them. */
const MAX_OFFERS = 100;

type FolderFrame = Extract<EngineFrame, { folder: SharedFolder }>;

export interface SharingHost {
  me: DeviceId;
  now: () => number;
  db: FolderDb;
  isRunning(): boolean;
  /** Writes a record. Once it resolves, whoever that removes gets nothing more. */
  write(folderId: string, fn: (f: FolderRecord | null) => FolderRecord): Promise<FolderRecord>;
  /** `SyncEngine.reloadFolders`: starts what the written records allow, and cleans up. */
  reload(): Promise<void>;
  sessions: ReadonlyMap<DeviceId, PeerSession>;
}

export interface Invitee {
  deviceId: DeviceId;
  name: string;
  publicKey: string;
}

export function folderName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_NAME) throw new Error(`a folder name has 1 to ${MAX_NAME} characters`);
  return trimmed;
}

/** Peers refuse a frame with a name that is empty or too long. */
export const deviceName = (name: string) => name.trim().slice(0, MAX_NAME) || "Device";

/**
 * Who is in which folder. Every change is first written to the folder's record and put into effect, then told to
 * the peers. If the device stops in between, `reload` and `greet` do the rest after the next start.
 */
export class Sharing {
  private readonly host: SharingHost;
  /** Nothing in it waits for a store or for a peer. */
  private readonly lane = new Lane();
  private jobs = 0;

  constructor(host: SharingHost) {
    this.host = host;
  }

  get busy(): boolean {
    return this.jobs > 0;
  }

  /** Resolves when nothing writes to the database any more. */
  async drained(): Promise<void> {
    await this.lane.run(async () => {});
  }

  async offer(folderId: string, { deviceId, name, publicKey }: Invitee): Promise<void> {
    const { me } = this.host;
    if (deviceId === me) throw new Error("a device can't invite itself");
    if (!(await isKeyOf(deviceId, publicKey))) throw new Error("the key does not belong to the device");
    await this.edit(folderId, (record) => {
      const held = findMember(record, deviceId);
      if (held && held.removedAt === undefined) {
        // Again, in case it did not arrive.
        if (held.acceptedAt === undefined) this.sendTo(deviceId, record);
        return null;
      }
      if (!held && record.members.length >= MAX_MEMBERS) throw new Error(`a folder has at most ${MAX_MEMBERS} members`);
      const at = nextTime(this.host.now(), held?.updatedAt ?? 0);
      const invited: Member = {
        deviceId, name: deviceName(name), publicKey, addedBy: me, addedAt: at, updatedAt: at, updatedBy: me,
      };
      return withMember(record, invited);
    });
  }

  async rename(folderId: string, to: string): Promise<void> {
    const name = folderName(to);
    await this.edit(folderId, (record) => {
      if (record.name === name) return null;
      const nameUpdatedAt = nextTime(this.host.now(), record.nameUpdatedAt);
      return { ...record, name, nameUpdatedAt, nameUpdatedBy: this.host.me };
    });
  }

  async remove(folderId: string, deviceId: DeviceId): Promise<void> {
    if (deviceId === this.host.me) throw new Error("use leaveFolder to leave a folder");
    await this.edit(folderId, (record) => {
      const held = findMember(record, deviceId);
      if (!held) throw new Error("the device is not a member of the folder");
      return held.removedAt === undefined ? withMember(record, this.changed(held, "removedAt")) : record;
    });
  }

  accept(folderId: string): Promise<void> {
    return this.answer(folderId, "active", "offered", "acceptedAt");
  }

  decline(folderId: string): Promise<void> {
    return this.answer(folderId, "left", "offered", "removedAt");
  }

  leave(folderId: string): Promise<void> {
    return this.answer(folderId, "left", "active", "removedAt");
  }

  /** What the peer may have missed while it was away. */
  async greet(session: PeerSession): Promise<void> {
    await this.run(async () => {
      for (const record of await this.host.db.listFolders()) {
        const frame = this.frameFor(session.link.peerId, record);
        if (frame) session.send(frame);
      }
    });
  }

  receive(from: DeviceId, f: SharingFrame): Promise<void> {
    return this.run(async () => {
      if (f.t === "FOLDER_ACCEPT" || f.t === "FOLDER_DECLINE") return this.receiveAnswer(from, f);
      const { me, db, now } = this.host;
      const { folder } = f;
      const us = findMember(folder, me);
      if (f.t === "FOLDER_OFFER" && !(us && isActiveMember(folder, from))) return;
      const offer = isOffer(f, me);

      const record = await db.getFolder(folder.folderId);
      if (record) {
        const next = hear(record, folder, { me, now: now(), from, offer });
        if (!isSame(next, record)) await this.save(record, next, { from, folder });
        else this.correct(from, folder, record);
      } else if (offer) {
        const waiting = (await db.listFolders()).filter((r) => r.status === "offered" && r.offeredBy === from);
        if (waiting.length >= MAX_OFFERS) {
          console.error(`[sync] ignoring an offer from ${from}: ${MAX_OFFERS} others wait for an answer`);
          return;
        }
        // Whatever it says, we have accepted nothing.
        await this.save(null, withMember(folder, { ...us!, acceptedAt: undefined }), { from, folder });
      }
    });
  }

  /**
   * Answers with our copy if `from`, whose copy is `theirs`, would take something from it. It may have refused that
   * before, when it did not know yet that we are invited. Every answer brings its copy forward, so this ends.
   */
  private correct(from: DeviceId, theirs: SharedFolder, record: FolderRecord): void {
    const { me, now } = this.host;
    const frame = this.frameFor(from, record);
    if (!frame) return;
    const after = hear(theirs, frame.folder, { me: from, now: now(), from: me, offer: isOffer(frame, from) });
    if (!isSame(after, theirs)) this.host.sessions.get(from)?.send(frame);
  }

  /** A short form of the FOLDER_META that says the same. */
  private async receiveAnswer(from: DeviceId, { t, folderId }: Extract<SharingFrame, { folderId: string }>) {
    const { me, db } = this.host;
    const record = await db.getFolder(folderId);
    const held = record && findMember(record, from);
    if (!held || !isActiveMember(record, me) || held.removedAt !== undefined) return;
    if (t === "FOLDER_ACCEPT" && held.acceptedAt !== undefined) return;
    // Without our clock: whatever the peer itself has written, or will write, must win.
    const answered = this.changed(held, t === "FOLDER_ACCEPT" ? "acceptedAt" : "removedAt", from, 0);
    await this.save(record, withMember(record, answered));
  }

  private changed(m: Member, what: "acceptedAt" | "removedAt", by = this.host.me, now = this.host.now()): Member {
    const at = nextTime(now, m.updatedAt);
    return { ...m, [what]: at, updatedAt: at, updatedBy: by };
  }

  private async answer(
    folderId: string,
    to: FolderRecord["status"],
    from: FolderRecord["status"],
    what: "acceptedAt" | "removedAt",
  ): Promise<void> {
    await this.run(async () => {
      const record = await this.record(folderId);
      if (record.status === to) return this.save(record, record);
      if (record.status !== from) {
        throw new Error(from === "offered" ? "there is no offer of the folder" : "this device is not a member of the folder");
      }
      const us = findMember(record, this.host.me)!;
      await this.save(record, withMember(record, this.changed(us, what)));
    });
  }

  /** For changes that only a member can make. `fn` returns null if there is nothing to change. */
  private edit(folderId: string, fn: (record: FolderRecord) => SharedFolder | null): Promise<void> {
    return this.run(async () => {
      const record = await this.record(folderId);
      if (record.status !== "active" || !isActiveMember(record, this.host.me)) {
        throw new Error("this device is not a member of the folder");
      }
      const next = fn(record);
      if (next) await this.save(record, next);
    });
  }

  private async record(folderId: string): Promise<FolderRecord> {
    const record = await this.host.db.getFolder(folderId);
    if (!record) throw new Error(`unknown folder: ${folderId}`);
    return record;
  }

  private async run(fn: () => Promise<void>): Promise<void> {
    this.jobs++;
    try {
      await this.lane.run(async () => {
        if (!this.host.isRunning()) throw new Error("the sync engine is not running");
        await fn();
      });
    } finally {
      this.jobs--;
    }
  }

  /**
   * `heard`: the frame that has led to the change. With `folder` the same as `before`, everything is done again:
   * the last time, something after the write may have failed.
   */
  private async save(
    before: FolderRecord | null,
    folder: SharedFolder,
    heard?: { from: DeviceId; folder: SharedFolder },
  ): Promise<void> {
    const next = tidy(folder);
    const { removedAt, acceptedAt } = findMember(next, this.host.me)!;
    const status = removedAt !== undefined ? "left" : acceptedAt !== undefined ? "active" : "offered";
    const record = await this.host.write(next.folderId, (f) => {
      const written: FolderRecord = {
        ...(f ?? { epoch: randomB64url(16), headSeq: 0, lastStamp: 0, scannedSeq: 0 }),
        ...next,
        status,
      };
      if (before?.status === "active" && status !== "active") written.stale = true;
      if (before?.status !== "active" && status === "active") written.epoch = randomB64url(16);
      if (status !== "offered") delete written.offeredBy;
      else if (heard && !(written.offeredBy && isActiveMember(next, written.offeredBy))) written.offeredBy = heard.from;
      return written;
    });
    try {
      await this.host.reload();
    } finally {
      this.tell(folder === before ? null : before, record, heard);
    }
  }

  private tell(before: FolderRecord | null, record: FolderRecord, heard?: { from: DeviceId; folder: SharedFolder }): void {
    for (const m of record.members) {
      if (heard?.from === m.deviceId && isSame(heard.folder, record)) continue;
      // Changes that aren't about a former member are not its business, not even that there are any.
      const old = before && findMember(before, m.deviceId);
      if (m.removedAt !== undefined && old?.removedAt !== undefined && old.updatedAt === m.updatedAt) continue;
      this.sendTo(m.deviceId, record);
    }
  }

  private sendTo(peerId: DeviceId, record: FolderRecord): void {
    const frame = this.frameFor(peerId, record);
    if (frame) this.host.sessions.get(peerId)?.send(frame);
  }

  /** What `peerId` may and should know about the folder. */
  private frameFor(peerId: DeviceId, record: FolderRecord): FolderFrame | null {
    const { me } = this.host;
    const peer = findMember(record, peerId);
    const wasMember = findMember(record, me)?.acceptedAt !== undefined;
    if (!peer || peerId === me || record.status === "offered") return null;
    if (peer.removedAt !== undefined) {
      const knows = peer.updatedBy === peerId;
      return knows || !wasMember ? null : { t: "FOLDER_META", folder: onlyAbout(record, peerId) };
    }
    if (record.status === "active") {
      return { t: peer.acceptedAt === undefined ? "FOLDER_OFFER" : "FOLDER_META", folder: tidy(record) };
    }
    // Perhaps nobody else has heard yet of what we did before we left, such as inviting someone.
    const all = wasMember && peer.acceptedAt !== undefined;
    return { t: "FOLDER_META", folder: all ? tidy(record) : onlyAbout(record, me) };
  }
}

const isOffer = ({ t, folder }: FolderFrame, to: DeviceId) =>
  t === "FOLDER_OFFER" && findMember(folder, to)?.removedAt === undefined;

const withMember = <T extends SharedFolder>(f: T, m: Member): T => ({
  ...f,
  members: [...f.members.filter((x) => x.deviceId !== m.deviceId), m],
});

/** Only the fields that peers may see, in the one form that can be compared. */
const tidy = (f: SharedFolder): SharedFolder => mergeFolder(f, f);

const isSame = (a: SharedFolder, b: SharedFolder) => canonicalJson(tidy(a)) === canonicalJson(tidy(b));

/** For, or about, a device that is out: one member's record, and a name that is older than any real one. */
function onlyAbout(record: FolderRecord, deviceId: DeviceId): SharedFolder {
  const { folderId, createdBy, createdAt } = record;
  const members = tidy(record).members.filter((m) => m.deviceId === deviceId);
  return { folderId, name: "-", nameUpdatedAt: 0, nameUpdatedBy: createdBy, createdBy, createdAt, members };
}
