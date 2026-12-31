import type { Channel } from "../core/channel";

export interface FakeChannelPairOptions {
  /** Drain rate of each sender's buffer; unlimited (one timer tick per message) when omitted. */
  bytesPerMs?: number;
  /** One-way delivery delay after a message leaves the sender's buffer. */
  latencyMs?: number;
  /** Open both ends on the next timer tick (default). `false` waits for `open()`. */
  autoOpen?: boolean;
}

export type FakeChannelPair = [Channel, Channel] & {
  /** May be changed while the link is up. */
  options: FakeChannelPairOptions;
  /** Abrupt failure: both ends close now, everything in flight is lost, `send` throws. */
  breakLink(): void;
  /** Open both ends (used by the fake RTCPeerConnection once "connected"). */
  open(): void;
};

type Fn = (e?: { data: ArrayBuffer }) => void;

/**
 * Zero delays run as microtasks: fake-timer clocks bump a 0 ms timer scheduled during a tick to
 * 1 ms, which would make every hop of a zero-latency link cost fake time.
 */
export function later(fn: () => void, ms: number): void {
  if (ms > 0) setTimeout(fn, ms);
  else queueMicrotask(fn);
}

/** nextTick callbacks run once the microtask queue is empty, and before any timer. Fake timers leave both alone. */
const afterMicrotasks = (fn: () => void) => queueMicrotask(() => process.nextTick(fn));

class Link {
  broken = false;
  closing = false;
  finishing = false;
  readonly ends: FakeChannel[] = [];
  readonly opts: FakeChannelPairOptions;
  constructor(opts: FakeChannelPairOptions) {
    this.opts = opts;
  }

  open(): void {
    if (this.ends[0].readyState !== "connecting") return;
    for (const e of this.ends) e.readyState = "open";
    for (const e of this.ends) e.emit("open");
  }

  requestClose(): void {
    if (this.closing || this.broken) return;
    const wasOpen = this.ends[0].readyState === "open";
    this.closing = true;
    for (const e of this.ends) e.readyState = "closing";
    if (!wasOpen) this.finish(0);
    else this.maybeFinish();
  }

  /** Graceful close completes once both send buffers are drained, after in-flight deliveries. */
  maybeFinish(): void {
    if (!this.closing || this.finishing) return;
    if (this.ends.some((e) => e.queue.length > 0)) return;
    this.finish(this.opts.latencyMs ?? 0);
  }

  private finish(delay: number): void {
    this.finishing = true;
    later(() => this.closeNow(), delay);
  }

  break(): void {
    if (this.broken) return;
    this.broken = true;
    const already = this.ends.every((e) => e.readyState === "closed");
    for (const e of this.ends) {
      e.queue.length = 0;
      e.bufferedAmount = 0;
      e.readyState = "closed";
    }
    if (!already) later(() => this.ends.forEach((e) => e.emit("close")), 0);
  }

  private closeNow(): void {
    if (this.broken) return;
    this.broken = true; // no more deliveries
    for (const e of this.ends) e.readyState = "closed";
    for (const e of this.ends) e.emit("close");
  }
}

class FakeChannel implements Channel {
  readyState: Channel["readyState"] = "connecting";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly queue: ArrayBuffer[] = [];
  private pumping = false;
  private readonly events: { t: string; e?: { data: ArrayBuffer } }[] = [];
  private dispatching = false;
  private readonly listeners = new Map<string, Set<Fn>>();
  private readonly link: Link;
  private readonly index: number;

  constructor(link: Link, index: number) {
    this.link = link;
    this.index = index;
  }

  private get peer(): FakeChannel {
    return this.link.ends[1 - this.index];
  }

  send(d: ArrayBuffer): void {
    if (this.readyState !== "open") {
      throw new Error(`InvalidStateError: send on a ${this.readyState} channel`);
    }
    this.queue.push(d.slice(0));
    this.bufferedAmount += d.byteLength;
    this.pump();
  }

  close(): void {
    this.link.requestClose();
  }

  addEventListener(t: string, fn: Fn): void {
    let set = this.listeners.get(t);
    if (!set) this.listeners.set(t, (set = new Set()));
    set.add(fn);
  }

  removeEventListener(t: string, fn: (...a: never[]) => void): void {
    this.listeners.get(t)?.delete(fn as unknown as Fn);
  }

  /**
   * As in a browser, all microtasks run between two listeners of one event, so what the first one wakes acts
   * before the second one hears of it. The next event waits until every listener has run.
   */
  emit(t: string, e?: { data: ArrayBuffer }): void {
    this.events.push({ t, e });
    if (!this.dispatching) this.dispatch();
  }

  private dispatch(): void {
    const next = this.events.shift();
    this.dispatching = next !== undefined;
    if (!next) return;
    const { t, e } = next;
    const fns = [...(this.listeners.get(t) ?? [])];
    const step = (): void => {
      let fn = fns.shift();
      while (fn && !this.listeners.get(t)!.has(fn)) fn = fns.shift();
      try {
        fn?.(e);
      } finally {
        if (fns.length > 0) afterMicrotasks(step);
        else this.dispatch();
      }
    };
    step();
  }

  private pump(): void {
    if (this.pumping || this.queue.length === 0) return;
    this.pumping = true;
    const rate = this.link.opts.bytesPerMs;
    const delay = rate ? this.queue[0].byteLength / rate : 0;
    later(() => {
      this.pumping = false;
      if (this.link.broken) return;
      const msg = this.queue.shift()!;
      const before = this.bufferedAmount;
      this.bufferedAmount -= msg.byteLength;
      const peer = this.peer;
      later(() => {
        if (!this.link.broken) peer.emit("message", { data: msg });
      }, this.link.opts.latencyMs ?? 0);
      if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
        this.emit("bufferedamountlow");
      }
      this.pump();
      this.link.maybeFinish();
    }, delay);
  }
}

/** Two connected in-memory channels with a byte-rate-limited send buffer per direction. */
export function createFakeChannelPair(opts: FakeChannelPairOptions = {}): FakeChannelPair {
  const link = new Link(opts);
  const a = new FakeChannel(link, 0);
  const b = new FakeChannel(link, 1);
  link.ends.push(a, b);
  if (opts.autoOpen !== false) later(() => link.open(), 0);
  return Object.assign([a, b] as [Channel, Channel], {
    options: link.opts,
    breakLink: () => link.break(),
    open: () => link.open(),
  });
}
