import { expect, it, vi } from "vitest";
import { makeRig, setupRigs } from "../testing/engineRig";
import type { FolderDb } from "./folderDb";
import { isActiveMember } from "./membership";
import { EMPTIED_MIN_FILES } from "./scanner";
import type { FolderRecord } from "./types";

setupRigs();

/** `SYNC_SEEDS=1000 SYNC_SEED=1` runs seeds 1 to 1000. Devices also remove each other if the seed is even. */
const FIRST = Number(process.env.SYNC_SEED ?? 1);
const COUNT = Number(process.env.SYNC_SEEDS ?? 40);
const SEEDS = Array.from({ length: COUNT }, (_, i) => FIRST + i);
const STEPS = 60;
const MAX_SKEW_MS = 10 * 60_000;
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

function noise(length: number, r: (below: number) => number): Uint8Array {
  const words = Uint32Array.from({ length: Math.ceil(length / 4) }, () => r(2 ** 32));
  return new Uint8Array(words.buffer, 0, length);
}

/** What the seeds have covered. */
const seen = { restartsMidTransfer: 0, pauses: 0, conflicts: 0, restored: 0, confirmed: 0, rejoined: 0 };

it.each(SEEDS)("random edits, drops and restarts always converge, lose nothing and leak nothing (seed %i)", { timeout: 60_000 }, async (seed) => {
  // The names of conflict copies hold the time.
  vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
  const r = random(seed);
  const removals = seed % 2 === 0;
  const rig = await makeRig(3, { bytesPerMs: 200, latencyMs: r(30) });
  const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));

  // Per device: its folder record as last written, and as it was one event loop turn ago.
  const written: (FolderRecord | undefined)[] = [];
  const effective: (FolderRecord | undefined)[] = [];
  // Now and then the database is slow, so that other things happen while a frame is handled.
  let jitter = true;
  const lag = async () => {
    if (jitter && !r(3)) await new Promise((resolve) => setTimeout(resolve, r(100)));
  };
  const watchDb = (db: FolderDb, i: number) => {
    const { getCursor, receive, updateFolder } = db;
    db.getCursor = async (...args) => {
      const cursor = await getCursor(...args);
      await lag();
      return cursor;
    };
    db.receive = async (...args) => {
      await lag();
      return receive(...args);
    };
    db.updateFolder = async (...args) => {
      const record = await updateFolder(...args);
      if (args[0] === F) {
        written[i] = record;
        setImmediate(() => (effective[i] = record));
      }
      return record;
    };
  };
  rig.devices.forEach((d, i) => {
    watchDb(d.db, i);
    d.onDbOpen = (db) => watchDb(db, i);
    d.clockAhead = r(3) ? 0 : r(60_000);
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

  /**
   * Contents that must still be in some file at the end: all that were ever written, except those replaced or
   * deleted by a user who had them in front of them. Stricter than need be, as the trash does not count.
   * The user who edits a conflict copy counts too: the engine then need not keep that content elsewhere.
   */
  const alive = new Map<string, string>();
  const has = (i: number, hash: string) => [...rig.devices[i].store(F).files().values()].includes(hash);
  const seenBy = (i: number, path: string) =>
    [...rig.devices[i].store(F).files()]
      .filter(([p, hash]) => hash !== "dir" && (p === path || p.startsWith(`${path}/`)))
      .map(([, hash]) => hash);
  let step = 0;
  /**
   * Files each device had when it lost them all and joined again, if nobody else had ever changed them. Its new
   * index knows nothing of them, but its new versions count as later than all it made before, so whatever it now
   * puts at such a path replaces its own old file.
   */
  const lost: [path: string, hash: string][][] = [[], [], []];
  const touches = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  /** A user's change of `path`, if it is possible with what is there now. With `to`, a move. */
  const change = (i: number, path: string, fn: () => void, to?: string) => {
    const before = seenBy(i, path);
    try {
      fn();
    } catch {
      return;
    }
    // If another device has deleted a file, moving it away and back does not save it.
    const wanted = new Set(before.filter((hash) => alive.has(hash)));
    const old = lost[i].filter(([p]) => touches(p, path) || (to !== undefined && touches(p, to)));
    for (const hash of [...before, ...old.map(([, hash]) => hash)]) alive.delete(hash);
    for (const hash of seenBy(i, to ?? path)) {
      if (wanted.has(hash) || !before.includes(hash)) alive.set(hash, `step ${step}: device ${i}, ${to ?? path}`);
    }
  };

  /** Folders whose files are gone, until the user does something about it. */
  const wiped = new Map<number, { epoch: string; files: [string, string][]; own: [string, string][]; restore: () => void }>();
  const folderOf = (i: number) => rig.run(rig.devices[i].db.getFolder(F));

  async function wipe(i: number): Promise<void> {
    const { engine, db } = rig.devices[i];
    if ((await status(i)) !== "active") return;
    await rig.run(engine.scan(F)).catch(() => {});
    const store = rig.devices[i].store(F);
    const { epoch, status: is } = (await folderOf(i))!;
    const rows = await rig.run(db.allRows(F));
    // Nothing may be awaited from here to the wipe.
    const files = [...store.files()].filter(([, hash]) => hash !== "dir");
    const known = files.filter(([p]) => rows.get(p)?.entry.deleted === false);
    if (known.length < EMPTIED_MIN_FILES || is !== "active") return;
    const own = files.filter(([p]) => Object.keys(rows.get(p)?.entry.vv ?? {}).every((id) => id === rig.devices[i].id));
    wiped.set(i, { epoch, files, own, restore: store.wipe() });
    if (r(2)) await rig.elapse(r(1500));
    await rig.run(engine.scan(F)).catch(() => {});
    const now = (await folderOf(i))!;
    if (now.status !== "active" || now.epoch !== epoch) return;
    expect(now.emptied, `device ${i} is paused`).toBe(true);
    seen.pauses++;
  }

  /** The user of a wiped folder brings the files back, says that they are meant to be gone, or joins again. */
  async function endWipe(i: number): Promise<void> {
    const { epoch, files, own, restore } = wiped.get(i)!;
    wiped.delete(i);
    const { engine } = rig.devices[i];
    const now = (await folderOf(i))!;
    const goesOn = now.status === "active" && now.epoch === epoch;
    const what = goesOn ? r(3) : 2;
    if (what === 0) {
      restore();
      seen.restored++;
      return;
    }
    if (what === 1) {
      for (const [, hash] of files) alive.delete(hash);
      await rig.run(engine.confirmEmptied(F)).catch(() => {});
      seen.confirmed++;
      return;
    }
    // Only what no other device has yet went with the disk.
    for (const [, hash] of files) if (![0, 1, 2].some((j) => has(j, hash))) alive.delete(hash);
    lost[i].push(...own);
    if (goesOn) await attempt(engine.leaveFolder(F));
    seen.rejoined++;
  }

  for (; step < STEPS; step++) {
    const i = r(3);
    const { engine } = rig.devices[i];
    const store = rig.devices[i].store(F);
    const path = PATHS[r(PATHS.length)];
    const op = r(20);
    if (op < 9) {
      const present = [...store.files()].filter(([, hash]) => hash !== "dir").map(([p]) => p);
      const old = present[r(present.length || 1)];
      if (wiped.has(i)) await endWipe(i);
      else if (op < 4) change(i, path, () => store.userWrite(path, r(4) ? `${seed}.${step}` : noise(300_000, r)));
      else if (op === 4 && old) {
        change(i, old, () => {
          const data = store.userRead(old).slice();
          data.set(new TextEncoder().encode(`${seed}.${step}`), Math.max(0, r(data.length) - 10));
          store.userWrite(old, data);
        });
      } else if (op === 5) change(i, path, () => store.userDelete(path));
      else if (op < 8 && old) {
        const from = r(3) ? old : old.split("/")[0];
        change(i, from, () => store.userMove(from, path), path);
      } else if (op === 8) {
        await store.mkdir(path).then(() => change(i, path, () => {}), () => {});
      }
    } else if (op === 9) rig.disconnect(...PAIRS[r(3)]);
    else if (op < 13) rig.connect(...PAIRS[r(3)]);
    else if (op === 13) await rig.run<unknown>(r(2) ? engine.createFolder(`Other ${step}`) : engine.reloadFolders());
    else if (op === 14) {
      if (engine.pendingWork().some((w) => w.includes("chunks requested"))) seen.restartsMidTransfer++;
      await rig.devices[i].restart();
    } else if (op === 15) rig.devices[i].clockAhead = r(2 * MAX_SKEW_MS) - MAX_SKEW_MS;
    else if (op === 16) {
      if (!wiped.has(i)) await wipe(i);
    } else if ((await status(i)) === "active") {
      const j = (i + 1 + r(2)) % 3;
      if (op < 19) await attempt(engine.offerFolder(F, invitee(j)));
      else if (!r(3)) await attempt(engine.renameFolder(F, `Name ${step}`));
      else if (r(2)) await attempt(engine.leaveFolder(F));
      else if (removals) await attempt(engine.removeMember(F, rig.devices[j].id));
    }
    for (const { engine: e } of rig.devices) {
      if (e.listOffers().length && !r(3)) await attempt(r(4) ? e.acceptFolder(F) : e.declineFolder(F));
    }
    if (r(2)) rig.devices[i].engine.scan(F).catch(() => {});
    if (r(3)) await rig.elapse(r(1000));
  }
  for (const i of [...wiped.keys()]) await endWipe(i);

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
  // A user who has deleted everything is asked too.
  for (const i of members) {
    if (folder(i).attention === "emptied") await rig.run(rig.devices[i].engine.confirmEmptied(F));
  }
  await rig.settle();
  // What a device could not supply just then, such as from a wiped folder, is asked for again after a minute.
  if (members.length > 1 && members.some((i) => folder(i).state !== "up-to-date")) {
    await rig.elapse(65_000);
    await rig.settle();
  }
  if (members.length > 1) rig.expectConverged(F);
  expect(leaks).toEqual([]);
  const left = new Set(rig.devices.flatMap((d) => [...d.store(F).files().values()]));
  expect([...alive].filter(([hash]) => !left.has(hash))).toEqual([]);
  if ([...rig.devices[host].store(F).files().keys()].some((p) => p.includes("(conflict "))) seen.conflicts++;
  for (const i of members) {
    const alone = members.length === 1;
    expect(folder(i), `device ${i}`).toMatchObject({ state: alone ? "offline" : "up-to-date", filesRemaining: 0 });
  }
});

it.runIf(COUNT >= 40)("the seeds cover what they are meant to", () => {
  for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(4);
});
