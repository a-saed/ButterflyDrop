import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { randomB64url } from "../core/encoding";
import { makeRig, rigIdentity, setupRigs, type Rig } from "../testing/engineRig";
import { SyncEngine } from "./engine";
import type { EngineFrame, SharedFolder } from "./protocol";
import type { FolderRecord, Member } from "./types";

setupRigs();
vi.setConfig({ testTimeout: 60_000 });

const DAY = 24 * 3600_000;

const invitee = (rig: Rig, i: number) => {
  const { id, publicKey } = rig.devices[i];
  return { deviceId: id, name: `Device ${i}`, publicKey };
};
const offer = (rig: Rig, i: number, F: string, j: number) =>
  rig.run(rig.devices[i].engine.offerFolder(F, invitee(rig, j)));
const accept = (rig: Rig, i: number, F: string) => rig.run(rig.devices[i].engine.acceptFolder(F));
const record = async (rig: Rig, i: number, F: string) => rig.run(rig.devices[i].db.getFolder(F));
const memberIn = async (rig: Rig, i: number, F: string, j: number): Promise<Member | undefined> =>
  (await record(rig, i, F))?.members.find((m) => m.deviceId === rig.devices[j].id);
const status = (rig: Rig, i: number, F: string) =>
  rig.devices[i].engine.getSnapshot().find((f) => f.folderId === F);
const names = (rig: Rig, i: number, F: string) => [...rig.devices[i].store(F).files().keys()].sort();
const sentTo = (rig: Rig, to: number, from = 0) => rig.frames.slice(from).filter((f) => f.to === to).map((f) => f.frame);
const quietErrors = () => vi.spyOn(console, "error").mockImplementation(() => {});

/** Writes a file on device i and lets it spread. */
async function write(rig: Rig, i: number, F: string, path: string, data = path): Promise<void> {
  rig.devices[i].store(F).userWrite(path, data);
  await rig.run(rig.devices[i].engine.scan(F));
  await rig.settle();
}

/** Device 0 has a folder with a file in it; nobody is invited or connected. */
async function alone(n: number) {
  const rig = await makeRig(n);
  const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));
  await write(rig, 0, F, "a.txt");
  return { rig, F };
}

/** Everyone is in the folder through real offers from device 0, and connected in a line. */
async function shared(n: number) {
  const { rig, F } = await alone(n);
  for (let i = 1; i < n; i++) {
    rig.connect(0, i);
    await offer(rig, 0, F, i);
    await rig.settle();
    await accept(rig, i, F);
    await rig.settle();
  }
  for (let i = 2; i < n; i++) {
    rig.disconnect(0, i);
    rig.connect(i - 1, i);
  }
  await rig.settle();
  rig.expectConverged(F);
  return { rig, F };
}

describe("offering and accepting", () => {
  it("offer, accept, sync", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await rig.settle();
    const [a, b] = rig.devices;
    const told = vi.fn();
    b.engine.subscribe(told);
    const snapshot = b.engine.getSnapshot();
    await offer(rig, 0, F, 1);
    await rig.settle();
    expect(b.engine.listOffers()).toEqual([{ folderId: F, name: "Photos", from: a.id }]);
    expect(b.engine.listOffers()).toBe(b.engine.listOffers());
    expect(told).toHaveBeenCalled();
    expect(b.engine.getSnapshot()).toBe(snapshot);

    await accept(rig, 1, F);
    expect(b.engine.listOffers()).toEqual([]);
    await rig.settle();
    rig.expectConverged(F);
    await write(rig, 1, F, "b.txt");
    expect(names(rig, 0, F)).toEqual(["a.txt", "b.txt"]);
    for (const i of [0, 1]) expect(status(rig, i, F)!.state).toBe("up-to-date");
    expect(await record(rig, 1, F)).not.toHaveProperty("offeredBy");
    // Accepting again changes nothing.
    const before = await record(rig, 1, F);
    await accept(rig, 1, F);
    expect(await record(rig, 1, F)).toEqual(before);
  });

  it("nothing but the offer is sent before acceptance", async () => {
    const { rig, F } = await alone(2);
    await offer(rig, 0, F, 1);
    rig.connect(0, 1);
    await write(rig, 0, F, "secret.txt");
    const { epoch } = (await record(rig, 0, F))!;
    for (const f of [
      { t: "INDEX_REQ", folderId: F, epoch, sinceSeq: 0 },
      { t: "CHUNK_REQ", requestId: 1, folderId: F, hash: "h".repeat(43), size: 10 },
    ]) rig.inject(1, 0, f);
    await rig.settle();
    const sent = sentTo(rig, 1);
    expect(new Set(sent.map((f) => f.t))).toEqual(new Set(["HELLO", "FOLDER_OFFER", "CHUNK_ERR"]));
    for (const f of sent) if (f.t === "HELLO") expect(f.folders).toEqual([]);
    expect(JSON.stringify(sent)).not.toMatch(/\.txt|epoch|headSeq/);
  });

  it("an offer survives a restart of the invitee and of the inviter", async () => {
    const { rig, F } = await alone(2);
    await offer(rig, 0, F, 1);
    await rig.devices[0].restart();
    rig.connect(0, 1);
    await rig.settle();
    await rig.devices[1].restart();
    expect(rig.devices[1].engine.listOffers()).toEqual([{ folderId: F, name: "Photos", from: rig.devices[0].id }]);
    // The inviter is away.
    await accept(rig, 1, F);
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
  });

  it("an offer made by A is delivered by B when A is away", async () => {
    const rig = await makeRig(3);
    const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));
    await write(rig, 0, F, "a.txt");
    await rig.share(F, 1);
    rig.connect(0, 1);
    await rig.settle();
    await offer(rig, 0, F, 2);
    await rig.settle();
    rig.disconnect(0, 1);
    rig.connect(1, 2);
    await rig.settle();
    expect(rig.devices[2].engine.listOffers()).toEqual([{ folderId: F, name: "Photos", from: rig.devices[1].id }]);
    await accept(rig, 2, F);
    await rig.settle();
    expect(names(rig, 2, F)).toEqual(["a.txt"]);
    rig.connect(0, 1);
    await rig.settle();
    expect(await memberIn(rig, 0, F, 2)).toHaveProperty("acceptedAt");
    rig.expectConverged(F);
  });

  it("an offer that a second member repeats still counts as the first one's", async () => {
    const { rig, F } = await alone(3);
    await rig.share(F, 1);
    rig.connect(0, 1);
    rig.connect(0, 2);
    await offer(rig, 0, F, 2);
    await rig.settle();
    rig.connect(1, 2);
    await rig.settle();
    await rig.run(rig.devices[1].engine.renameFolder(F, "New"));
    await rig.settle();
    expect(rig.devices[2].engine.listOffers()).toEqual([{ folderId: F, name: "New", from: rig.devices[0].id }]);
  });

  it("one peer can't fill the database with offers, and can't accept them for us", async () => {
    const errors = quietErrors();
    const { rig, F } = await alone(2);
    await offer(rig, 0, F, 1);
    rig.connect(0, 1);
    await rig.settle();
    const { members, ...rest } = toShared((await record(rig, 0, F))!);
    const at = Date.now();
    for (let i = 0; i < 120; i++) {
      const folder = { ...rest, folderId: randomB64url(16), members: members.map((m) => ({ ...m, acceptedAt: at })) };
      rig.inject(0, 1, { t: "FOLDER_OFFER", folder });
    }
    await rig.settle();
    expect(rig.devices[1].engine.listOffers()).toHaveLength(100);
    expect(errors).toHaveBeenCalledTimes(21);
    expect(rig.devices[1].engine.getSnapshot()).toEqual([]);
  });

  it("stop waits for a change that is being written", async () => {
    const { rig, F } = await alone(1);
    const { db, engine } = rig.devices[0];
    const { updateFolder } = db;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    db.updateFolder = async (...args) => {
      await held;
      return updateFolder(...args);
    };
    const rename = engine.renameFolder(F, "New");
    await rig.elapse(10);
    let stopped = false;
    const stop = engine.stop().then(() => void (stopped = true));
    await rig.elapse(100);
    expect(stopped).toBe(false);
    release();
    await rig.run(Promise.all([rename, stop]));
    expect((await record(rig, 0, F))!.name).toBe("New");
    await expect(rig.run(engine.renameFolder(F, "Newer"))).rejects.toThrow("not running");
  });

  it("a link that was up before the engine started is told too", async () => {
    const { rig, F } = await alone(2);
    await offer(rig, 0, F, 1);
    rig.connect(0, 1);
    const { db, cache } = rig.devices[0];
    const late = new SyncEngine({
      me: rig.devices[0].id, self: () => ({ name: "", publicKey: "" }), db, cache,
      openStore: async (id) => rig.devices[0].store(id), now: Date.now,
    });
    const send = vi.fn();
    late.peerUp({ peerId: rig.devices[1].id, channel: stubChannel(), send });
    await rig.run(late.start());
    await rig.elapse(100);
    expect(send.mock.calls.map(([f]) => f.t)).toContain("FOLDER_OFFER");
    await rig.run(late.stop());
  });

  it("accepting with files already there merges both sides", async () => {
    const { rig, F } = await alone(2);
    await write(rig, 0, F, "same.txt", "same");
    await write(rig, 0, F, "both.txt", "from 0");
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    const mine = rig.devices[1].store(F);
    mine.userWrite("same.txt", "same");
    mine.userWrite("both.txt", "from 1");
    mine.userWrite("mine.txt", "mine");
    await accept(rig, 1, F);
    await rig.settle();
    rig.expectConverged(F);
    const all = names(rig, 0, F);
    expect(all.filter((p) => !p.includes("(conflict "))).toEqual(["a.txt", "both.txt", "mine.txt", "same.txt"]);
    expect(all).toHaveLength(5);
  });

  it("declining tells the inviter and nothing syncs", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    await rig.run(rig.devices[1].engine.declineFolder(F));
    expect(rig.devices[1].engine.listOffers()).toEqual([]);
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    expect(names(rig, 1, F)).toEqual([]);
    const answers = sentTo(rig, 0).filter((f) => f.t === "FOLDER_META");
    expect(answers.map((f) => f.folder.members.map((m) => m.deviceId))).toEqual([[rig.devices[1].id]]);
    expect(sentTo(rig, 1).some((f) => f.t === "INDEX")).toBe(false);
    await expect(rig.run(rig.devices[1].engine.acceptFolder(F))).rejects.toThrow("offer");
  });

  it("declining while the inviter is away still reaches it, also after a restart", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    rig.disconnect(0, 1);
    await rig.run(rig.devices[1].engine.declineFolder(F));
    await rig.devices[1].restart();
    rig.connect(0, 1);
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    expect(rig.devices[1].engine.listOffers()).toEqual([]);
    // It knows that itself, so nothing about it comes back.
    expect(sentTo(rig, 1).filter((f) => f.t === "FOLDER_META")).toEqual([]);
  });

  it("re-inviting after a decline works", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    await rig.run(rig.devices[1].engine.declineFolder(F));
    await rig.settle();
    await offer(rig, 0, F, 1);
    await rig.settle();
    expect(rig.devices[1].engine.listOffers()).toHaveLength(1);
    const again = (await memberIn(rig, 0, F, 1))!;
    expect(again).not.toHaveProperty("removedAt");
    expect(again).not.toHaveProperty("acceptedAt");
    await accept(rig, 1, F);
    await rig.settle();
    rig.expectConverged(F);
  });

  it("an offer withdrawn before it was accepted disappears", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    rig.disconnect(0, 1);
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    rig.connect(0, 1);
    await rig.settle();
    expect(rig.devices[1].engine.listOffers()).toEqual([]);
  });

  it("an acceptance that crosses the withdrawal loses, however the clocks are set", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    rig.disconnect(0, 1);
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    await rig.elapse(1000);
    await accept(rig, 1, F);
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F)).toBeUndefined();
    expect((await record(rig, 1, F))!.status).toBe("left");
    expect(sentTo(rig, 1).some((f) => f.t === "INDEX")).toBe(false);
  });

  it("offerFolder refuses what it can't stand for", async () => {
    const { rig, F } = await alone(3);
    const { engine, db } = rig.devices[0];
    const refused = (to: Parameters<typeof engine.offerFolder>[1], why: string, by = engine) =>
      expect(rig.run(by.offerFolder(F, to))).rejects.toThrow(why);
    await refused(invitee(rig, 0), "itself");
    await refused({ ...invitee(rig, 1), publicKey: invitee(rig, 2).publicKey }, "key");
    await refused({ ...invitee(rig, 1), publicKey: "not base64!" }, "key");
    // The same bytes and so the same id, but not as other devices write them.
    await refused({ ...invitee(rig, 1), deviceId: idOf("A".repeat(22)), publicKey: `${"A".repeat(21)}B` }, "key");
    await refused(invitee(rig, 2), "unknown folder", rig.devices[1].engine);

    await offer(rig, 0, F, 1);
    const once = await record(rig, 0, F);
    await offer(rig, 0, F, 1);
    expect(await record(rig, 0, F)).toEqual(once);
    rig.connect(0, 1);
    await rig.settle();
    await refused(invitee(rig, 2), "member", rig.devices[1].engine);
    const offers = () => sentTo(rig, 1).filter((f) => f.t === "FOLDER_OFFER").length;
    const sent = offers();
    await offer(rig, 0, F, 1);
    expect(offers()).toBe(sent + 1);
    await accept(rig, 1, F);
    await rig.settle();
    const joined = await record(rig, 0, F);
    await offer(rig, 0, F, 1);
    expect(await record(rig, 0, F)).toEqual(joined);

    const crowd = Array.from({ length: 62 }, (_, i): Member => ({
      ...joined!.members[0], deviceId: String(i).padStart(22, "0"), removedAt: 1,
    }));
    await rig.run(db.updateFolder(F, (f) => ({ ...f!, members: [...f!.members, ...crowd] })));
    await refused(invitee(rig, 2), "64");
  });
});

describe("leaving and removing", () => {
  it("leave, change files, rejoin: nothing on either side is lost", async () => {
    const { rig, F } = await shared(2);
    for (const p of ["edited-0", "edited-1", "deleted-0", "deleted-1", "both"]) await write(rig, 0, F, p, "base");
    const old = (await record(rig, 1, F))!;
    await rig.run(rig.devices[1].engine.leaveFolder(F));
    await rig.settle();
    const left = (await record(rig, 1, F))!;
    expect(left).toMatchObject({ status: "left", headSeq: 0, lastStamp: old.lastStamp });
    expect((await rig.run(rig.devices[1].db.allRows(F))).size).toBe(0);
    expect(names(rig, 1, F)).toHaveLength(6);

    const [s0, s1] = rig.devices.map((d) => d.store(F));
    s0.userWrite("edited-0", "new 0");
    s1.userWrite("edited-1", "new 1");
    s0.userWrite("both", "both 0");
    s1.userWrite("both", "both 1");
    s0.userWrite("added-0", "0");
    s1.userWrite("added-1", "1");
    s0.userDelete("deleted-0");
    s1.userDelete("deleted-1");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    expect(names(rig, 1, F)).not.toContain("added-0");
    expect(names(rig, 0, F)).not.toContain("deleted-0");

    await offer(rig, 0, F, 1);
    await rig.settle();
    await accept(rig, 1, F);
    await rig.settle();
    rig.expectConverged(F);
    expect((await record(rig, 1, F))!.epoch).not.toBe(old.epoch);
    const hashes = [...s0.files().values()];
    const probe = await makeRig(1);
    const reference = probe.devices[0].store(F);
    for (const text of ["new 0", "new 1", "both 0", "both 1", "0", "1", "base"]) reference.userWrite(text, text);
    for (const [text, hash] of reference.files()) expect(hashes, text).toContain(hash);
    // Intended: whoever joins again starts without a history. What it lacks is no delete, and what it still has
    // counts as new, so both files are back: rather a file too many than one lost.
    expect(names(rig, 0, F)).toEqual(expect.arrayContaining(["deleted-0", "deleted-1"]));
    for (const i of [0, 1]) expect(status(rig, i, F)!.state).toBe("up-to-date");
  });

  it("leaving is quick while the store hangs, and rejoining waits until the old index is gone", async () => {
    const { rig, F } = await shared(2);
    const b = rig.devices[1];
    const store = b.store(F);
    let release = () => {};
    const real = store.write.bind(store);
    vi.spyOn(store, "write").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => (release = resolve));
      return real(...args);
    });
    rig.devices[0].store(F).userWrite("slow.txt", "slow");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.until(() => vi.mocked(store.write).mock.calls.length > 0);

    const at = Date.now();
    const wiped = vi.spyOn(b.db, "deleteFolderData");
    await rig.run(b.engine.leaveFolder(F));
    await rig.until(() => sentTo(rig, 0).some((f) => f.t === "FOLDER_META" && f.folder.members.some((m) => m.removedAt)));
    await rig.elapse(100);
    await offer(rig, 0, F, 1);
    await rig.until(() => b.engine.listOffers().length > 0);
    await accept(rig, 1, F);
    expect(Date.now() - at).toBeLessThan(2000);
    expect(wiped).not.toHaveBeenCalled();
    await rig.elapse(300);
    // Nothing is wrong with the folder: it only waits for the old write.
    expect(status(rig, 1, F)).toMatchObject({ name: "Photos", state: "syncing" });
    expect(status(rig, 1, F)).not.toHaveProperty("attention");
    release();
    await rig.settle();
    expect(wiped).toHaveBeenCalledTimes(1);
    rig.expectConverged(F);
    expect(names(rig, 1, F)).toEqual(["a.txt", "slow.txt"]);
  });

  it("a leave cut short by a crash is finished at the next start, also if the folder was joined again", async () => {
    for (const rejoined of [false, true]) {
      const { rig, F } = await shared(2);
      await write(rig, 0, F, "b.txt");
      const b = rig.devices[1];
      const { epoch } = (await record(rig, 1, F))!;
      // As if the device had stopped right after the record was written.
      vi.spyOn(b.db, "deleteFolderData").mockRejectedValue(new Error("crash"));
      const errors = quietErrors();
      await rig.run(b.engine.leaveFolder(F));
      await rig.settle();
      if (rejoined) {
        await offer(rig, 0, F, 1);
        await rig.settle();
        await accept(rig, 1, F);
        await rig.settle();
        expect((await record(rig, 1, F))!.status).toBe("active");
      }
      expect((await rig.run(b.db.allRows(F))).size).toBe(2);
      errors.mockRestore();
      vi.mocked(b.db.deleteFolderData).mockRestore();
      b.store(F).userDelete("b.txt");
      await b.restart();
      await rig.settle();
      expect((await record(rig, 1, F))!.epoch).not.toBe(epoch);
      if (rejoined) {
        rig.connect(0, 1);
        await rig.settle();
        rig.expectConverged(F);
        // The old index would have made the missing file a delete.
        expect(names(rig, 1, F)).toEqual(["a.txt", "b.txt"]);
      } else {
        expect((await rig.run(b.db.allRows(F))).size).toBe(0);
        expect(await record(rig, 1, F)).toMatchObject({ status: "left", headSeq: 0 });
      }
    }
  });

  it("rows left behind in a folder we are not in are deleted at the start", async () => {
    const { rig, F } = await alone(1);
    const [a] = rig.devices;
    await rig.run(a.db.updateFolder(F, (f) => ({ ...f!, status: "left" })));
    await a.restart();
    expect((await rig.run(a.db.allRows(F))).size).toBe(0);
    expect(names(rig, 0, F)).toEqual(["a.txt"]);
  });

  it("after a rejoin nothing remote is applied before the first scan", async () => {
    const { rig, F } = await shared(2);
    const [a, b] = rig.devices;
    await rig.run(b.engine.leaveFolder(F));
    await rig.settle();
    b.store(F).userWrite("a.txt", "changed while away");
    await write(rig, 0, F, "a.txt", "changed at home");
    await offer(rig, 0, F, 1);
    await rig.settle();
    const order: string[] = [];
    const store = b.store(F);
    const [list, put] = [store.list.bind(store), store.write.bind(store)];
    vi.spyOn(store, "list").mockImplementation(() => (order.push("scan"), list()));
    vi.spyOn(store, "write").mockImplementation((...args) => (order.push("write"), put(...args)));
    await accept(rig, 1, F);
    await rig.settle();
    expect(order[0]).toBe("scan");
    rig.expectConverged(F);
    expect(new Set(a.store(F).files().values()).size).toBe(2);
  });

  it("a removed device stops receiving and keeps its files", async () => {
    const { rig, F } = await shared(3);
    const told = rig.frames.filter((f) => f.from === 0 && f.to === 1 && f.frame.t === "FOLDER_META").length;
    const from = rig.frames.length;
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    await rig.settle();
    await write(rig, 0, F, "secret.txt");
    await rig.run(rig.devices[0].engine.renameFolder(F, "Hidden name"));
    await rig.settle();
    // Told of its removal, and of nothing after that.
    expect(rig.frames.filter((f) => f.from === 0 && f.to === 1 && f.frame.t === "FOLDER_META")).toHaveLength(told + 1);
    rig.disconnect(0, 1);
    rig.connect(0, 1);
    await rig.settle();
    expect(names(rig, 1, F)).toEqual(["a.txt"]);
    expect(status(rig, 1, F)).toBeUndefined();
    expect(await record(rig, 1, F)).toMatchObject({ status: "left", headSeq: 0 });
    const sent = sentTo(rig, 1, from);
    expect(JSON.stringify(sent)).not.toMatch(/secret|Hidden/);
    const metas = sent.filter((f) => f.t === "FOLDER_META");
    expect(metas.length).toBeGreaterThan(0);
    for (const { folder } of metas) expect(folder.members.map((m) => m.deviceId)).toEqual([rig.devices[1].id]);
    // Device 2 was only connected to the removed one, and hears of it from that one.
    expect(await memberIn(rig, 2, F, 1)).toHaveProperty("removedAt");
  });

  it("a device removed while it was away hears of it on its next link", async () => {
    const { rig, F } = await shared(2);
    rig.disconnect(0, 1);
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    await rig.devices[0].restart();
    rig.connect(0, 1);
    await rig.settle();
    expect((await record(rig, 1, F))!.status).toBe("left");
    expect(sentTo(rig, 1).filter((f) => f.t === "HELLO").at(-1)).toMatchObject({ folders: [] });
  });

  it("a removed device can't re-add itself", async () => {
    const { rig, F } = await shared(2);
    const [a, b] = rig.devices;
    const before = (await record(rig, 1, F))!;
    await rig.run(a.engine.removeMember(F, b.id));
    await rig.settle();
    const at = Date.now() + 10 * DAY;
    const forged = (over: Partial<Member>): SharedFolder => ({
      ...toShared(before),
      name: "Mine now",
      nameUpdatedAt: at,
      members: before.members.map((m) =>
        m.deviceId === b.id ? { ...m, updatedAt: at, acceptedAt: at, ...over } : { ...m, removedAt: at, updatedAt: at }),
    });
    const { epoch } = (await record(rig, 0, F))!;
    const from = rig.frames.length;
    for (const folder of [forged({}), forged({ addedAt: at })]) {
      for (const t of ["FOLDER_META", "FOLDER_OFFER"] as const) rig.inject(1, 0, { t, folder });
    }
    rig.inject(1, 0, { t: "FOLDER_ACCEPT", folderId: F });
    rig.inject(1, 0, { t: "HELLO", protocol: 2, folders: [{ folderId: F, epoch: randomB64url(16), headSeq: 0 }] });
    rig.inject(1, 0, { t: "INDEX_REQ", folderId: F, epoch, sinceSeq: 0 });
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    expect(await memberIn(rig, 0, F, 0)).not.toHaveProperty("removedAt");
    expect(await record(rig, 0, F)).toMatchObject({ name: "Photos", status: "active" });
    expect(sentTo(rig, 1, from).some((f) => f.t === "INDEX")).toBe(false);
  });

  it("a member that has put its record at the end of time can still be removed", async () => {
    const { rig, F } = await shared(2);
    const [a, b] = rig.devices;
    const mine = (await record(rig, 1, F))!;
    const members = mine.members.map((m) => (m.deviceId === b.id ? { ...m, updatedAt: 8.64e15, updatedBy: "z".repeat(22) } : m));
    rig.inject(1, 0, { t: "FOLDER_META", folder: { ...toShared(mine), members } });
    await rig.settle();
    await rig.run(a.engine.removeMember(F, b.id));
    await rig.settle();
    rig.inject(1, 0, { t: "FOLDER_META", folder: { ...toShared(mine), members } });
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    expect((await record(rig, 1, F))!.status).toBe("left");
  });

  it("removed and invited again while it was away, a device stays a member", async () => {
    const { rig, F } = await shared(3);
    const [a, b] = rig.devices;
    rig.disconnect(0, 1);
    rig.disconnect(1, 2);
    await rig.settle();
    await rig.run(a.engine.removeMember(F, b.id));
    rig.connect(0, 2);
    await rig.settle();
    rig.disconnect(0, 2);
    await offer(rig, 0, F, 1);
    await write(rig, 0, F, "while-away.txt");
    rig.connect(0, 1);
    await rig.settle();
    expect(names(rig, 1, F)).toContain("while-away.txt");
    rig.connect(1, 2);
    rig.connect(0, 2);
    await rig.settle();
    rig.expectConverged(F);
    for (const i of [0, 1, 2]) {
      expect(status(rig, i, F)).toMatchObject({ state: "up-to-date" });
      expect(status(rig, i, F)!.peers).toHaveLength(2);
    }
  });

  it("removeMember and leaveFolder refuse what makes no sense", async () => {
    const { rig, F } = await alone(2);
    const { engine, id } = rig.devices[0];
    await expect(rig.run(engine.removeMember(F, id))).rejects.toThrow("leaveFolder");
    await expect(rig.run(engine.removeMember(F, rig.devices[1].id))).rejects.toThrow("member");
    await expect(rig.run(rig.devices[1].engine.leaveFolder(F))).rejects.toThrow("unknown folder");
    await rig.run(engine.leaveFolder(F));
    await rig.run(engine.leaveFolder(F));
    await expect(rig.run(engine.renameFolder(F, "x"))).rejects.toThrow("member");
    await expect(offer(rig, 0, F, 1)).rejects.toThrow("member");
  });
});

const toShared = ({ folderId, name, nameUpdatedAt, nameUpdatedBy, createdBy, createdAt, members }: FolderRecord): SharedFolder =>
  ({ folderId, name, nameUpdatedAt, nameUpdatedBy, createdBy, createdAt, members });

describe("who may say what", () => {
  it("a stranger's folder frames are ignored", async () => {
    const { rig, F } = await alone(3);
    rig.connect(0, 1);
    await rig.settle();
    const [a, b] = rig.devices;
    const before = (await record(rig, 0, F))!;
    const at = Date.now() + DAY;
    const { id: x, publicKey } = b;
    const stranger: Member = {
      deviceId: x, name: "X", publicKey, addedBy: a.id, addedAt: 1, acceptedAt: 1, updatedAt: at, updatedBy: a.id,
    };
    const folder: SharedFolder = {
      ...toShared(before), name: "Taken", nameUpdatedAt: at,
      members: [{ ...before.members[0], removedAt: at, updatedAt: at }, stranger],
    };
    const notMine = { ...folder, folderId: randomB64url(16) };
    const { epoch, headSeq } = before;
    const frames: EngineFrame[] = [
      { t: "HELLO", protocol: 2, folders: [{ folderId: F, epoch: randomB64url(16), headSeq: 3 }] },
      { t: "FOLDER_OFFER", folder },
      { t: "FOLDER_META", folder },
      { t: "FOLDER_META", folder: notMine },
      // We are not listed; its sender has not accepted; we have been removed.
      { t: "FOLDER_OFFER", folder: { ...notMine, members: [stranger] } },
      { t: "FOLDER_OFFER", folder: { ...notMine, members: [before.members[0], { ...stranger, acceptedAt: undefined }] } },
      { t: "FOLDER_OFFER", folder: notMine },
      { t: "FOLDER_ACCEPT", folderId: F },
      { t: "FOLDER_DECLINE", folderId: F },
      { t: "INDEX_REQ", folderId: F, epoch, sinceSeq: 0 },
      { t: "INDEX", folderId: F, epoch, fromSeq: 1, toSeq: 1, headSeq: 1, entries: [] },
      { t: "CHUNK_REQ", requestId: 1, folderId: F, hash: "h".repeat(43), size: 5 },
      { t: "SYNCED", folderId: F, epoch, withSeq: headSeq },
    ];
    const from = rig.frames.length;
    for (const f of frames) rig.inject(1, 0, JSON.parse(JSON.stringify(f)));
    await rig.settle();
    expect(await rig.run(a.db.listFolders())).toEqual([before]);
    expect(a.engine.listOffers()).toEqual([]);
    expect(sentTo(rig, 1, from)).toEqual([{ t: "CHUNK_ERR", requestId: 1, code: "NOT_AVAILABLE" }]);

    // The session goes on.
    await offer(rig, 0, F, 1);
    await rig.settle();
    expect(b.engine.listOffers()).toHaveLength(1);
  });

  it("an invited device can only accept or decline for itself", async () => {
    const { rig, F } = await alone(3);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await offer(rig, 0, F, 2);
    await rig.settle();
    const [a, b, c] = rig.devices;
    const before = (await record(rig, 0, F))!;
    const at = Date.now() + 1;
    const say = (members: Member[]) =>
      rig.inject(1, 0, { t: "FOLDER_META", folder: { ...toShared(before), name: "Taken", nameUpdatedAt: at, members } });
    say(before.members.map((m) => ({ ...m, ...(m.deviceId === b.id ? {} : { removedAt: at }), acceptedAt: at, updatedAt: at, name: "?" })));
    await rig.settle();
    const after = (await record(rig, 0, F))!;
    expect(after.name).toBe("Photos");
    const by = (id: string, r = after) => r.members.find((m) => m.deviceId === id);
    expect(by(a.id)).toEqual(by(a.id, before));
    expect(by(c.id)).toEqual(by(c.id, before));
    expect(by(b.id)).toEqual({ ...by(b.id, before)!, acceptedAt: at, updatedAt: at });
  });

  it("an invited device that offers us the folder can't remove us or anyone else by that", async () => {
    for (const about of [{ acceptedAt: 1, removedAt: 1 }, { acceptedAt: undefined }]) {
      const { rig, F } = await alone(3);
      rig.connect(0, 1);
      await offer(rig, 0, F, 1);
      await offer(rig, 0, F, 2);
      await rig.settle();
      const before = (await record(rig, 0, F))!;
      const at = Date.now() + DAY;
      const [a, b] = rig.devices;
      const members = before.members.map((m): Member => {
        if (m.deviceId === a.id) return { ...m, ...about, addedAt: at, updatedAt: at };
        return m.deviceId === b.id ? { ...m, acceptedAt: at, updatedAt: at } : { ...m, removedAt: at, updatedAt: at };
      });
      rig.inject(1, 0, JSON.parse(JSON.stringify({ t: "FOLDER_OFFER", folder: { ...toShared(before), members } })));
      await rig.settle();
      expect((await record(rig, 0, F))!.status).toBe("active");
      expect(await memberIn(rig, 0, F, 0)).not.toHaveProperty("removedAt");
      expect(await memberIn(rig, 0, F, 2)).not.toHaveProperty("removedAt");
    }
  });

  it("the short answers count for the sender's own record only", async () => {
    const { rig, F } = await alone(3);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await offer(rig, 0, F, 2);
    await rig.settle();
    const held = (await memberIn(rig, 0, F, 1))!;
    rig.inject(1, 0, { t: "FOLDER_ACCEPT", folderId: F });
    await rig.settle();
    // Just after the invitation, so that whatever the device itself writes is later.
    expect(await memberIn(rig, 0, F, 1)).toEqual(
      { ...held, acceptedAt: held.updatedAt + 1, updatedAt: held.updatedAt + 1, updatedBy: held.deviceId });
    rig.inject(1, 0, { t: "FOLDER_DECLINE", folderId: F });
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    rig.inject(1, 0, { t: "FOLDER_ACCEPT", folderId: F });
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    const other = (await memberIn(rig, 0, F, 2))!;
    expect(other).not.toHaveProperty("acceptedAt");
    expect(other).not.toHaveProperty("removedAt");
  });

  it("nobody can accept for us, or take back that we left", async () => {
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    const [, b] = rig.devices;
    const claim = async (over: Partial<Member>) => {
      const r = (await record(rig, 0, F))!;
      const at = Date.now() + DAY;
      const members = r.members.map((m) => (m.deviceId === b.id ? { ...m, ...over, updatedAt: at } : m));
      rig.inject(0, 1, { t: "FOLDER_META", folder: JSON.parse(JSON.stringify({ ...toShared(r), members })) });
      await rig.settle();
    };
    await claim({ acceptedAt: 5 });
    expect((await record(rig, 1, F))!.status).toBe("offered");
    expect(await memberIn(rig, 1, F, 1)).not.toHaveProperty("acceptedAt");
    await rig.run(b.engine.declineFolder(F));
    await rig.settle();
    expect(await memberIn(rig, 0, F, 1)).toHaveProperty("removedAt");
    await claim({ acceptedAt: 5, removedAt: undefined });
    expect((await record(rig, 1, F))!.status).toBe("left");
    // It says so again, later than the claim.
    expect((await memberIn(rig, 1, F, 1))!.updatedAt).toBeGreaterThan(Date.now() + DAY - 60_000);
  });

  it("an offer from a device we know as removed counts only if we left and its membership is newer", async () => {
    for (const [status, ahead, shown] of [["left", DAY, true], ["left", -DAY, false], ["offered", DAY, false]] as const) {
      const { rig, F } = await shared(2);
      const [a, b] = rig.devices;
      const third = rigIdentity(2);
      const at = Date.now();
      await rig.run(b.engine.leaveFolder(F));
      await rig.settle();
      if (status === "offered") {
        await offer(rig, 0, F, 1);
        await rig.settle();
      }
      const gone: Member = {
        deviceId: third.id, name: "C", publicKey: third.publicKey, addedBy: a.id, addedAt: 1, acceptedAt: 1, removedAt: at,
        updatedAt: at, updatedBy: a.id,
      };
      await rig.run(b.db.updateFolder(F, (f) => ({ ...f!, members: [...f!.members, gone] })));
      await rig.run(b.engine.reloadFolders());
      const before = b.engine.listOffers();
      const held = (await record(rig, 1, F))!;
      const members = held.members.map((m): Member => {
        if (m.deviceId === b.id) return { ...m, removedAt: undefined, acceptedAt: undefined, addedAt: at + DAY, updatedAt: at + DAY };
        return m.deviceId === third.id ? { ...m, removedAt: undefined, addedAt: at + ahead, updatedAt: at + ahead } : m;
      });
      b.engine.peerUp({ peerId: third.id, channel: stubChannel(), send: () => {} });
      b.engine.onFrame(third.id, JSON.parse(JSON.stringify({ t: "FOLDER_OFFER", folder: { ...toShared(held), members } })));
      await rig.settle();
      expect(b.engine.listOffers()).toEqual(shown ? [{ folderId: F, name: "Photos", from: third.id }] : before);
      if (!shown) expect((await record(rig, 1, F))!.members.find((m) => m.deviceId === third.id)).toEqual(gone);
    }
  });

  it.each(["FOLDER_OFFER", "FOLDER_META"])("a %s with a key that is not its member's ends the session", async (t) => {
    const errors = quietErrors();
    const { rig, F } = await shared(2);
    const before = (await record(rig, 1, F))!;
    const { id } = rigIdentity(2);
    const fake: Member = { ...before.members[0], deviceId: id, publicKey: rigIdentity(3).publicKey };
    rig.inject(0, 1, { t, folder: { ...toShared(before), members: [...before.members, fake] } });
    await rig.settle();
    expect(await record(rig, 1, F)).toEqual(before);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(status(rig, 1, F)!.state).toBe("offline");
    expect(rig.link(0, 1)).toBeDefined();
  });

  it("HELLO doesn't list folders the peer isn't in", async () => {
    const { rig, F } = await shared(2);
    const { engine } = rig.devices[0];
    const G = await rig.run(engine.createFolder("Private"));
    const H = await rig.run(engine.createFolder("Offered"));
    await offer(rig, 0, H, 1);
    await rig.settle();
    const hellos = sentTo(rig, 1).filter((f) => f.t === "HELLO");
    expect(hellos.at(-1)!.folders.map((f) => f.folderId)).toEqual([F]);
    expect(JSON.stringify(hellos)).not.toMatch(new RegExp(`${G}|${H}`));
    expect(JSON.stringify(rig.frames)).not.toContain(G);
  });

  it("a member list never grows past what a frame may hold", async () => {
    const { rig, F } = await shared(2);
    const held = (await record(rig, 1, F))!;
    const extra = Array.from({ length: 62 }, (_, i): Member => {
      const key = Buffer.from(`extra ${i}`).toString("base64url");
      return { ...held.members[0], deviceId: idOf(key), publicKey: key, removedAt: 1 };
    });
    const more = Buffer.from("one more").toString("base64url");
    const send = (members: Member[]) => rig.inject(0, 1, { t: "FOLDER_META", folder: { ...toShared(held), members } });
    send([...held.members, ...extra]);
    send([held.members[0], { ...extra[0], deviceId: idOf(more), publicKey: more }]);
    await rig.settle();
    expect((await record(rig, 1, F))!.members).toHaveLength(64);
    rig.disconnect(0, 1);
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F)!.state).toBe("up-to-date");
  });
});

const idOf = (key: string) => createHash("sha256").update(Buffer.from(key, "base64url")).digest("base64url").slice(0, 22);

const stubChannel = () => ({
  readyState: "open" as const,
  bufferedAmount: 0,
  bufferedAmountLowThreshold: 0,
  send: () => {},
  close: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
});

describe("when something fails or comes early", () => {
  it("an offer that comes before the engine has started is not lost, and the link stays", async () => {
    const { rig, F } = await alone(2);
    await offer(rig, 0, F, 1);
    const folder = toShared((await record(rig, 0, F))!);
    const { db, cache } = rig.devices[1];
    const make = () =>
      new SyncEngine({
        me: rig.devices[1].id, self: () => ({ name: "", publicKey: "" }), db, cache,
        openStore: async (id) => rig.devices[1].store(id), now: Date.now,
      });
    const from = rig.devices[0].id;
    for (const ended of [true, false]) {
      const engine = make();
      const close = vi.fn();
      engine.peerUp({ peerId: from, channel: { ...stubChannel(), close }, send: () => {} });
      engine.onFrame(from, { t: "FOLDER_OFFER", folder });
      await rig.elapse(50);
      expect(close).not.toHaveBeenCalled();
      // A new link: the peer says everything again on that one.
      if (ended) engine.peerUp({ peerId: from, channel: stubChannel(), send: () => {} });
      await rig.run(engine.start());
      await rig.elapse(50);
      expect(engine.listOffers()).toHaveLength(ended ? 0 : 1);
      await rig.run(engine.stop());
    }
  });

  it.each(["remove", "leave"] as const)("%s takes effect although the folders can't be read afterwards", async (what) => {
    quietErrors();
    const { rig, F } = await shared(2);
    const [a, b] = rig.devices;
    const act = () => rig.run(what === "remove" ? a.engine.removeMember(F, b.id) : a.engine.leaveFolder(F));
    const list = vi.spyOn(a.db, "listFolders").mockRejectedValueOnce(new Error("no"));
    await act().catch(() => {});
    expect(list).toHaveBeenCalled();
    const from = rig.frames.length;
    let chunks = 0;
    rig.onSend = (i, to, x) => {
      if (i === 0 && to === 1 && x === "chunk") chunks++;
    };
    a.store(F).userWrite("secret.txt", "secret");
    await rig.run(a.engine.scan(F).catch(() => {}));
    await rig.settle();
    const sent = () => sentTo(rig, 1, from);
    expect(sent().some((f) => f.t === "INDEX")).toBe(false);
    expect(chunks).toBe(0);
    const hello = sentTo(rig, 1).filter((f) => f.t === "HELLO").at(-1);
    expect(hello).toMatchObject({ folders: [] });
    // The peer was told, and doing it again tells it again.
    const before = (await record(rig, 1, F))!;
    if (what === "remove") expect(before.status).toBe("left");
    else expect(await memberIn(rig, 1, F, 0)).toHaveProperty("removedAt");
    const again = rig.frames.length;
    await act();
    expect(sentTo(rig, 1, again).map((f) => f.t)).toContain("FOLDER_META");
    await rig.settle();
    if (what === "leave") expect((await rig.run(a.db.allRows(F))).size).toBe(0);
  });

  it("accepting again starts a folder that could not start the first time, which shows meanwhile", async () => {
    quietErrors();
    const { rig, F } = await alone(2);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    vi.spyOn(rig.devices[1].db, "listFolders").mockRejectedValueOnce(new Error("no"));
    await accept(rig, 1, F).catch(() => {});
    expect(rig.devices[1].engine.listOffers()).toEqual([]);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "attention", attention: "store" });
    await accept(rig, 1, F);
    await rig.settle();
    rig.expectConverged(F);
    expect(status(rig, 1, F)!.state).toBe("up-to-date");
  });

  it.each(["scan", "link"])("a folder whose old index can't be deleted shows, and is tried again by a %s", async (by) => {
    quietErrors();
    const { rig, F } = await shared(2);
    const b = rig.devices[1];
    const wipe = vi.spyOn(b.db, "deleteFolderData").mockRejectedValue(new Error("no"));
    await rig.run(b.engine.leaveFolder(F));
    await rig.settle();
    expect(status(rig, 1, F)).toBeUndefined();
    await offer(rig, 0, F, 1);
    await rig.settle();
    await accept(rig, 1, F);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ name: "Photos", state: "attention", attention: "store" });
    wipe.mockRestore();
    if (by === "scan") await rig.run(b.engine.scan(F));
    else {
      rig.disconnect(0, 1);
      rig.connect(0, 1);
    }
    await rig.settle();
    expect(status(rig, 1, F)!.state).toBe("up-to-date");
    rig.expectConverged(F);
  });
});

describe("members that invite each other", () => {
  async function meet(rig: Rig, F: string): Promise<void> {
    for (const [i, j] of [[0, 1], [1, 0]]) {
      await offer(rig, i, F, j);
      await rig.settle();
    }
    for (const i of [0, 1]) {
      expect((await record(rig, i, F))!.status).toBe("active");
      expect(rig.devices[i].engine.listOffers()).toEqual([]);
      for (const j of [0, 1]) {
        const m = (await memberIn(rig, i, F, j))!;
        expect(m).toHaveProperty("acceptedAt");
        expect(m).not.toHaveProperty("removedAt");
      }
    }
    await write(rig, 0, F, "from-0.txt");
    await write(rig, 1, F, "from-1.txt");
    expect(names(rig, 1, F)).toEqual(names(rig, 0, F));
    expect(names(rig, 0, F)).toEqual(expect.arrayContaining(["from-0.txt", "from-1.txt"]));
    const quiet = rig.frames.length;
    await rig.elapse(5000);
    expect(rig.frames).toHaveLength(quiet);
  }

  it.each([0, 30_000])("after each has removed the other, with clocks %i ms apart", async (apart) => {
    const { rig, F } = await shared(2);
    rig.devices[1].clockAhead = apart;
    rig.disconnect(0, 1);
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    await rig.run(rig.devices[1].engine.removeMember(F, rig.devices[0].id));
    rig.connect(0, 1);
    await rig.settle();
    await meet(rig, F);
  });

  it("when one had never heard of the other", async () => {
    const { rig, F } = await alone(3);
    // Device 2 invites device 0, and device 1 knows nothing of that.
    await rig.share(F, 1, 2);
    const strip = (f: FolderRecord | null) => ({ ...f!, members: f!.members.filter((m) => m.deviceId !== rig.devices[0].id) });
    await rig.run(rig.devices[1].db.updateFolder(F, strip));
    await rig.run(rig.devices[1].engine.reloadFolders());
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    rig.connect(0, 1);
    await rig.settle();
    await meet(rig, F);
  });
});

describe("news between members", () => {
  it("renames on both sides converge, and the news dies out", async () => {
    const { rig, F } = await shared(3);
    rig.disconnect(0, 1);
    await rig.run(rig.devices[0].engine.renameFolder(F, "  From 0 "));
    await rig.elapse(50);
    await rig.run(rig.devices[2].engine.renameFolder(F, "From 2"));
    rig.connect(0, 1);
    rig.connect(0, 2);
    await rig.settle();
    for (const i of [0, 1, 2]) expect(status(rig, i, F)!.name).toBe("From 2");
    const sent = rig.frames.length;
    await rig.run(rig.devices[1].engine.renameFolder(F, "From 1"));
    await rig.settle();
    for (const i of [0, 1, 2]) expect(status(rig, i, F)!.name).toBe("From 1");
    // One from the author to each, and at most one between the others in each direction.
    expect(rig.frames.slice(sent).filter((f) => f.frame.t === "FOLDER_META").length).toBeLessThanOrEqual(4);
    await expect(rig.run(rig.devices[0].engine.renameFolder(F, " "))).rejects.toThrow("name");
  });

  it("A and C both share with B but don't trust each other: both converge through B", async () => {
    const { rig, F } = await alone(3);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    await accept(rig, 1, F);
    rig.connect(1, 2);
    await rig.settle();
    await offer(rig, 1, F, 2);
    await rig.settle();
    await accept(rig, 2, F);
    await rig.settle();
    await write(rig, 2, F, "c.txt");
    await write(rig, 0, F, "a2.txt");
    rig.expectConverged(F);
    expect(names(rig, 0, F)).toEqual(["a.txt", "a2.txt", "c.txt"]);
    expect(await memberIn(rig, 0, F, 2)).toHaveProperty("acceptedAt");
  });

  it("what a device leaves behind reaches the others: whom it had invited, and that it left", async () => {
    const { rig, F } = await alone(3);
    rig.connect(0, 1);
    await offer(rig, 0, F, 1);
    await rig.settle();
    await accept(rig, 1, F);
    await rig.settle();
    rig.disconnect(0, 1);
    rig.connect(0, 2);
    await offer(rig, 0, F, 2);
    await rig.settle();
    await rig.run(rig.devices[0].engine.leaveFolder(F));
    await accept(rig, 2, F);
    await rig.settle();
    rig.connect(0, 1);
    await rig.settle();
    rig.connect(1, 2);
    await rig.settle();
    rig.expectConverged(F);
    for (const i of [1, 2]) expect(status(rig, i, F)!.peers.map((p) => p.state)).toEqual(["up-to-date"]);
  });

  it("a device that removed another and then left still tells it", async () => {
    const { rig, F } = await shared(2);
    rig.disconnect(0, 1);
    await rig.run(rig.devices[0].engine.removeMember(F, rig.devices[1].id));
    await rig.run(rig.devices[0].engine.leaveFolder(F));
    rig.connect(0, 1);
    await rig.settle();
    expect((await record(rig, 1, F))!.status).toBe("left");
  });

  it("news from a device that wasn't known as a member yet is not lost", async () => {
    const { rig, F } = await alone(3);
    rig.connect(0, 1);
    for (const j of [1, 2]) await offer(rig, 0, F, j);
    await rig.settle();
    await accept(rig, 1, F);
    rig.connect(0, 2);
    await rig.settle();
    rig.disconnect(0, 1);
    await accept(rig, 2, F);
    await rig.settle();
    // Device 1 takes only the acceptance from this, and not the name.
    await rig.run(rig.devices[2].engine.renameFolder(F, "New"));
    rig.connect(1, 2);
    await rig.settle();
    expect(status(rig, 1, F)!.name).toBe("New");
    const quiet = rig.frames.length;
    await rig.elapse(5000);
    expect(rig.frames).toHaveLength(quiet);
  });

  it("an acknowledgement of a change whose commit has not returned yet is not lost", async () => {
    const rig = await makeRig(2);
    const { db, engine } = rig.devices[0];
    const commit = db.commit;
    let hold = Promise.resolve();
    let release = () => {};
    db.commit = async (...args) => {
      const head = await commit(...args);
      await hold;
      return head;
    };
    const F = await rig.run(engine.createFolder("Photos"));
    await rig.share(F, 1);
    await rig.settle();
    hold = new Promise((resolve) => (release = resolve));
    rig.devices[0].store(F).userWrite("a.txt", "a");
    void engine.scan(F);
    // The scan first waits until the file has stopped changing.
    await rig.elapse(5000);
    rig.connect(0, 1);
    await rig.until(() => sentTo(rig, 0).some((f) => f.t === "SYNCED" && f.withSeq > 0));
    await rig.elapse(100);
    release();
    await rig.settle();
    expect(status(rig, 0, F)!.state).toBe("up-to-date");
  });
});
