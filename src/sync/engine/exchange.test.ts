import { expect, it } from "vitest";
import type { Channel } from "../core/channel";
import { Exchange } from "./exchange";
import type { FolderDb } from "./folderDb";
import type { FolderRunner } from "./folderRunner";
import type { Downloader } from "./transfer";

it("the pump never misses a commit, whichever of its steps the commit falls in", async () => {
  const lost: number[] = [];
  for (let k = 0; k <= 40; k++) {
    let headSeq = 1;
    const sent: number[] = [];
    const db = { getFolder: async () => ({ headSeq, epoch: "mine" }), journal: async () => [] };
    const x = new Exchange({
      link: {
        peerId: "peer",
        channel: { readyState: "open", bufferedAmount: 0 } as Channel,
        send: (f) => void (f.t === "INDEX" && sent.push(f.toSeq)),
      },
      db: db as unknown as FolderDb,
      runner: { folderId: "folder", sharesWith: () => true } as unknown as FolderRunner,
      downloader: {} as Downloader,
      epoch: "theirs",
      head: 0,
      since: 0,
      onBroken: (error) => {
        throw error;
      },
      onComplete: () => {},
      onEnd: () => {},
    });
    x.serveAfter(0);
    for (let i = 0; i < k; i++) await Promise.resolve();
    headSeq = 2;
    x.wake();
    await new Promise((resolve) => setImmediate(resolve));
    if (sent.at(-1) !== 2) lost.push(k);
  }
  expect(lost).toEqual([]);
});
