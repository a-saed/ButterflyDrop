import { describe, expect, it } from "vitest";
import { isActiveMember, mergeFolder } from "./membership";
import type { SharedFolder } from "./protocol";
import type { Member } from "./types";

const id = (c: string) => c.repeat(22);
const [A, B, C, D] = ["a", "b", "c", "d"].map(id);
const PEOPLE = [A, B, C, D];

const member = (deviceId: string, over: Partial<Member> = {}): Member => ({
  deviceId,
  name: "n",
  publicKey: "k",
  addedBy: A,
  addedAt: 1,
  updatedAt: 1,
  updatedBy: A,
  ...over,
});
const base = (over: Partial<SharedFolder> = {}): SharedFolder => ({
  folderId: id("f"),
  name: "Photos",
  nameUpdatedAt: 1,
  nameUpdatedBy: A,
  createdBy: A,
  createdAt: 1,
  members: [member(A, { acceptedAt: 1 })],
  ...over,
});

function seeded(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

/** Times and authors come from tiny ranges so that ties, including contradictory ones, are common. */
function edit(f: SharedFolder, rand: (n: number) => number): SharedFolder {
  const at = 1 + rand(4);
  const by = PEOPLE[rand(2)];
  if (rand(6) === 0) return { ...f, name: `name${rand(3)}`, nameUpdatedAt: at, nameUpdatedBy: by };
  if (rand(12) === 0) return { ...f, createdAt: at, createdBy: by };
  const who = PEOPLE[rand(PEOPLE.length)];
  const next = member(who, { updatedAt: at, updatedBy: by, name: `m${rand(2)}` });
  if (rand(2)) next.acceptedAt = at;
  if (rand(3) === 0) next.removedAt = at;
  return { ...f, members: [...f.members.filter((m) => m.deviceId !== who), next] };
}

describe("mergeFolder", () => {
  it("mergeFolder converges in every order", () => {
    for (let seed = 0; seed < 200; seed++) {
      const rand = seeded(seed);
      const replicas = [base(), base(), base()];
      for (let step = 0; step < 12; step++) {
        const i = rand(3);
        replicas[i] = rand(4) === 0 ? mergeFolder(replicas[i], replicas[rand(3)]) : edit(replicas[i], rand);
      }
      const [x, y, z] = replicas.map((r) => mergeFolder(r, r));
      const expected = mergeFolder(mergeFolder(x, y), z);
      for (const [p, q, r] of [[x, y, z], [x, z, y], [y, x, z], [y, z, x], [z, x, y], [z, y, x]]) {
        expect(mergeFolder(mergeFolder(p, q), r)).toStrictEqual(expected);
        expect(mergeFolder(p, mergeFolder(q, r))).toStrictEqual(expected);
      }
      expect(mergeFolder(expected, expected)).toStrictEqual(expected);
      expect(mergeFolder(expected, x)).toStrictEqual(expected);
    }
  });

  it("two devices inviting different people at once keeps both", () => {
    const left = base({ members: [member(A), member(B, { updatedAt: 2 })] });
    const right = base({ members: [member(C, { updatedAt: 2 }), member(A)] });
    expect(mergeFolder(left, right).members.map((m) => m.deviceId)).toEqual([A, B, C]);
  });

  it("remove then re-invite: the later one wins", () => {
    const removed = base({ members: [member(B, { acceptedAt: 1, removedAt: 5, updatedAt: 5 })] });
    const invited = base({ members: [member(B, { updatedAt: 6 })] });
    for (const merged of [mergeFolder(removed, invited), mergeFolder(invited, removed)]) {
      expect(merged.members).toStrictEqual([member(B, { updatedAt: 6 })]);
    }
  });

  it("takes the latest name, breaking ties by author and then by the name itself", () => {
    const named = (name: string, nameUpdatedAt: number, nameUpdatedBy: string) =>
      base({ name, nameUpdatedAt, nameUpdatedBy });
    expect(mergeFolder(named("z", 1, B), named("a", 2, A)).name).toBe("a");
    expect(mergeFolder(named("z", 2, A), named("a", 2, B)).name).toBe("a");
    expect(mergeFolder(named("a", 2, A), named("z", 2, A)).name).toBe("z");
  });

  it("returns only shared fields, sharing nothing with its inputs, and keeps more than 64 members", () => {
    const crowd = (from: number) =>
      Array.from({ length: 40 }, (_, i) => member(String(from + i).padStart(22, "0")));
    const mine = { ...base({ members: crowd(0) }), epoch: "secret", headSeq: 3 };
    const merged = mergeFolder(mine, base({ members: crowd(40) }));
    expect(merged.members).toHaveLength(80);
    expect(Object.keys(merged).sort()).toEqual(Object.keys(base()).sort());
    expect(merged.members[0]).not.toBe(mine.members[0]);
  });

  it("copes with an optional field that is present but undefined", () => {
    const left = base({ members: [member(B, { removedAt: undefined })] });
    const right = base({ members: [member(B)] });
    expect(mergeFolder(left, right).members).toStrictEqual(mergeFolder(right, left).members);
  });
});

describe("isActiveMember", () => {
  it("needs a member who accepted and was not removed", () => {
    const f = base({
      members: [member(A, { acceptedAt: 0 }), member(B), member(C, { acceptedAt: 1, removedAt: 2 })],
    });
    expect([A, B, C, D].map((d) => isActiveMember(f, d))).toEqual([true, false, false, false]);
  });
});
