import { expect, it } from "vitest";
import { makeRig, setupRigs } from "../testing/engineRig";
import { isActiveMember } from "./membership";
import type { FolderRecord } from "./types";

setupRigs();

/** Devices also remove each other if the seed is even. */
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 64, 75, 200, 319];
const STEPS = 50;
const PATHS = ["a", "b", "d/a", "d/b", "d", "e/f/g", "e", "e/f"];
const PAIRS: [number, number][] = [[0, 1], [1, 2], [0, 2]];

function random(seed: number): (below: number) => number {
  let x = seed * 7919 + 1;
  return (below) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % below;
  };
}

it.each(SEEDS)("edits, drops and changes of the members in any order converge, and nothing leaks (seed %i)", { timeout: 60_000 }, async (seed) => {
  const r = random(seed);
  const removals = seed % 2 === 0;
  const rig = await makeRig(3, { bytesPerMs: 200, latencyMs: r(30) });
  const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));

  // Now and then the database is slow, so that other things happen while a frame is handled.
  let jitter = true;
  for (const { db } of rig.devices) {
    const { getCursor, receive } = db;
    const lag = async () => {
      if (jitter && !r(3)) await new Promise((resolve) => setTimeout(resolve, r(100)));
    };
    db.getCursor = async (...args) => {
      const cursor = await getCursor(...args);
      await lag();
      return cursor;
    };
    db.receive = async (...args) => {
      await lag();
      return receive(...args);
    };
  }
  for (const d of rig.devices) d.clockAhead = r(3) ? 0 : r(60_000);

  // Per device: its folder record as last written, and as it was one event loop turn ago.
  const written: (FolderRecord | undefined)[] = [];
  const effective: (FolderRecord | undefined)[] = [];
  rig.devices.forEach(({ db }, i) => {
    const { updateFolder } = db;
    db.updateFolder = async (...args) => {
      const record = await updateFolder(...args);
      if (args[0] === F) {
        written[i] = record;
        setImmediate(() => (effective[i] = record));
      }
      return record;
    };
  });
  const leaks: string[] = [];
  rig.onSend = (from, to, what) => {
    const isContent = what === "chunk" || what.t === "INDEX" || (what.t === "HELLO" && what.folders.some((f) => f.folderId === F));
    if (!isContent) return;
    const me = rig.devices[from].id;
    const peer = rig.devices[to].id;
    const allows = (record?: FolderRecord) => !!record && isActiveMember(record, me) && isActiveMember(record, peer);
    if (!allows(written[from]) && !allows(effective[from])) leaks.push(`${from} > ${to}: ${what === "chunk" ? what : what.t}`);
  };
  await rig.share(F, 1, 2);

  const status = async (i: number) => (await rig.run(rig.devices[i].db.getFolder(F)))?.status;
  const invitee = (j: number) => {
    const { id, publicKey } = rig.devices[j];
    return { deviceId: id, name: `Device ${j}`, publicKey };
  };

  /** The device may have been removed, or the offer withdrawn, just before. */
  const attempt = (p: Promise<void>) =>
    rig.run(p).catch((error: Error) => expect(error.message).toMatch(/not a member|no offer/));

  for (let step = 0; step < STEPS; step++) {
    const i = r(3);
    const { engine } = rig.devices[i];
    const store = rig.devices[i].store(F);
    const path = PATHS[r(PATHS.length)];
    const op = r(14);
    if (op < 6) {
      try {
        if (op < 4) store.userWrite(path, r(4) ? `${seed}.${step}` : new Uint8Array(300_000).fill(step));
        else if (op === 4) store.userDelete(path);
        else await store.mkdir(path);
      } catch {
        // Not possible with what is there now.
      }
    } else if (op === 6) rig.disconnect(...PAIRS[r(3)]);
    else if (op < 10) rig.connect(...PAIRS[r(3)]);
    else if (op === 13) await rig.run<unknown>(r(2) ? engine.createFolder(`Other ${step}`) : engine.reloadFolders());
    else if ((await status(i)) === "active") {
      const j = (i + 1 + r(2)) % 3;
      if (op < 12) await attempt(engine.offerFolder(F, invitee(j)));
      else if (!r(3)) await attempt(engine.renameFolder(F, `Name ${step}`));
      else if (r(2)) await attempt(engine.leaveFolder(F));
      else if (removals) await attempt(engine.removeMember(F, rig.devices[j].id));
    }
    for (const { engine: e } of rig.devices) {
      if (e.listOffers().length && !r(3)) await attempt(r(4) ? e.acceptFolder(F) : e.declineFolder(F));
    }
    if (r(2)) engine.scan(F).catch(() => {});
    if (r(3)) await rig.elapse(r(1500));
  }

  // Links that are up stay as they are: a new one would hide what went wrong on them.
  for (const pair of PAIRS) if (!rig.link(...pair)) rig.connect(...pair);
  await rig.settle();

  const records = await rig.run(Promise.all(rig.devices.map(({ db }) => db.getFolder(F))));
  const isIn = (i: number, j: number) => records[i]?.status === "active" && isActiveMember(records[i], rig.devices[j].id);
  const inside = [0, 1, 2].filter((i) => isIn(i, i));
  for (const i of inside) {
    for (let j = 0; j < 3; j++) {
      // Two that removed each other, or whom only a removed one has invited, agree only once they are invited again.
      if (!removals) expect(isIn(i, j), `${j} in ${i}`).toBe(inside.includes(j));
      if (!isIn(i, j) || !isIn(j, i)) continue;
      expect(records[i]!.members).toEqual(records[j]!.members);
      expect(records[i]!.name).toBe(records[j]!.name);
    }
  }
  expect(leaks).toEqual([]);
  if (!inside.length) return;

  const accepts = async (i: number, j: number) => {
    const record = await rig.run(rig.devices[i].db.getFolder(F));
    return record?.status === "active" && isActiveMember(record, rig.devices[j].id);
  };
  const invite = async (i: number, j: number) => {
    await rig.run(rig.devices[i].engine.offerFolder(F, invitee(j)));
    await rig.settle();
    if (rig.devices[j].engine.listOffers().length) await rig.run(rig.devices[j].engine.acceptFolder(F));
    await rig.settle();
  };
  const [host] = inside;
  for (let j = 0; j < 3; j++) {
    if (j === host || ((await accepts(host, j)) && (await accepts(j, host)))) continue;
    if (r(2) && (await status(j)) === "active") await rig.run(rig.devices[j].engine.leaveFolder(F));
    await invite(host, j);
    // Both are active, but each may know the other as removed.
    if ((await status(j)) === "active" && !(await accepts(j, host))) await invite(j, host);
  }
  jitter = false;
  const folder = (i: number) => rig.devices[i].engine.getSnapshot().find((f) => f.folderId === F)!;
  const members = [0, 1, 2].filter((i) => folder(i));
  for (const i of members) for (const j of members) expect(await accepts(i, j), `${j} in ${i}`).toBe(true);
  for (const i of members) await rig.run(rig.devices[i].engine.scan(F));
  await rig.settle();
  for (const i of members) {
    if (folder(i).attention === "emptied") await rig.run(rig.devices[i].engine.confirmEmptied(F));
  }
  await rig.settle();
  if (members.length > 1) rig.expectConverged(F);
  expect(leaks).toEqual([]);
  for (const i of members) {
    const alone = members.length === 1;
    expect(folder(i), `device ${i}`).toMatchObject({ state: alone ? "offline" : "up-to-date", filesRemaining: 0 });
  }
});
