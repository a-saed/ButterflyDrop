import { expect, it } from "vitest";
import { makeRig, setupRigs } from "../testing/engineRig";

setupRigs();

// The last four once found exchanges that lost a request or started from an old cursor.
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 18, 25, 76, 173];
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

it.each(SEEDS)("edits, drops, reloads and membership changes in any order converge (seed %i)", { timeout: 60_000 }, async (seed) => {
  const r = random(seed);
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
  await rig.share(F, 1, 2);

  /** Removes or adds back device j in device i's records. */
  async function setMember(i: number, j: number, active: boolean): Promise<void> {
    const { db, engine } = rig.devices[i];
    const { id } = rig.devices[j];
    await rig.run(
      db.updateFolder(F, (f) => ({
        ...f!,
        members: f!.members.map((m) => (m.deviceId === id ? { ...m, removedAt: active ? undefined : 1 } : m)),
      })),
    );
    await rig.run(engine.reloadFolders());
  }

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
    else if (op === 10) await setMember(i, (i + 1 + r(2)) % 3, false);
    else if (op === 11) await setMember(i, (i + 1 + r(2)) % 3, true);
    else if (op === 12) await rig.run(engine.createFolder(`Other ${step}`));
    else await rig.run(engine.reloadFolders());
    if (r(2)) void engine.scan(F);
    if (r(3)) await rig.elapse(r(1500));
  }

  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (i !== j) await setMember(i, j, true);
  // Links that are up stay as they are: a new one would hide what went wrong on them.
  for (const pair of PAIRS) if (!rig.link(...pair)) rig.connect(...pair);
  for (const { engine } of rig.devices) await rig.run(engine.reloadFolders());
  await rig.settle();
  jitter = false;
  for (const { engine } of rig.devices) await rig.run(engine.scan(F));
  await rig.settle();
  const folder = (i: number) => rig.devices[i].engine.getSnapshot().find((f) => f.folderId === F)!;
  for (let i = 0; i < 3; i++) {
    if (folder(i).attention === "emptied") await rig.run(rig.devices[i].engine.confirmEmptied(F));
  }
  await rig.settle();
  rig.expectConverged(F);
  for (let i = 0; i < 3; i++) expect(folder(i), `device ${i}`).toMatchObject({ state: "up-to-date", filesRemaining: 0 });
});
