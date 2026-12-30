import { signJson, type Identity } from "./identity";
import { nextBackoffMs } from "./peerLogic";

export type ServerState = "connecting" | "online" | "offline";

export interface SignalEvents {
  state: ServerState;
  presence: string[];
  signal: { from: string; payload: unknown };
  /** A mutually-trusted device just (re-)registered with the server. */
  "peer-up": { deviceId: string };
  "invite-created": { inviteId: string; expiresAt: number };
  "invite-joined": { inviteId: string; role: "inviter" | "joiner" };
  "invite-signal": { inviteId: string; payload: unknown };
  "invite-error": { inviteId: string; code: string };
  "invite-closed": { inviteId: string };
  /** A `sync-error` while registered ("rate-limited", "bad-message", …). It names no request. */
  "server-error": { code: string };
}

export interface SocketLike {
  readyState: number;
  send(s: string): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
}

export interface SyncSignalOptions {
  url: string;
  identity: Identity;
  getTrusted: () => string[];
  createSocket?: (url: string) => SocketLike;
  backoff?: (attempt: number) => number;
  /** Max time from socket creation to `sync-registered` (default 10 s). */
  registerTimeoutMs?: number;
}

/** How often an online socket is checked, and how long it may take to answer. */
export const HEARTBEAT_MS = 25_000;
export const HEARTBEAT_TIMEOUT_MS = 15_000;
/** The same check when the app comes back to the foreground: someone is waiting. */
export const WAKE_TIMEOUT_MS = 5_000;

type Listener = (v: never) => void;
type Msg = { type: string } & Record<string, unknown>;

export class SyncSignal {
  private readonly listeners = new Map<keyof SignalEvents, Set<Listener>>();
  private readonly createSocket: (url: string) => SocketLike;
  private readonly backoff: (attempt: number) => number;
  private sock: SocketLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private regTimer: ReturnType<typeof setTimeout> | null = null;
  private beatTimer: ReturnType<typeof setInterval> | null = null;
  /** Running while a `sync-ping` is unanswered. Any message from the server clears it. */
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private attempt = 0;
  private current: ServerState = "offline";
  private announced = false;

  private readonly opts: SyncSignalOptions;

  constructor(opts: SyncSignalOptions) {
    this.opts = opts;
    this.createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.backoff = opts.backoff ?? nextBackoffMs;
  }

  on<K extends keyof SignalEvents>(k: K, fn: (v: SignalEvents[K]) => void): () => void {
    let set = this.listeners.get(k);
    if (!set) this.listeners.set(k, (set = new Set()));
    set.add(fn as Listener);
    return () => void set.delete(fn as Listener);
  }

  get state(): ServerState {
    return this.current;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    this.connect();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clearRegTimer();
    this.stopHeartbeat();
    const s = this.sock;
    this.sock = null;
    if (s) {
      s.onopen = s.onclose = s.onmessage = null;
      s.close();
    }
    this.setState("offline");
  }

  /**
   * The app is in front again, or the network came back. A phone's socket may have died without
   * a close event, and timers were frozen: check it now, or reconnect without the backoff.
   */
  wake(): void {
    if (!this.running) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.attempt = 0;
      this.connect();
    } else if (this.sock && this.current === "online") {
      this.check(this.sock, WAKE_TIMEOUT_MS);
    }
  }

  /** Drop the socket and register again now. The server then tells our devices we're back. */
  reconnect(): void {
    if (!this.running) return;
    if (this.sock) this.fail(this.sock);
    this.wake();
  }

  updateTrust(): void {
    this.sendOnline({ type: "sync-trust", trusted: this.opts.getTrusted() });
  }
  sendSignal(to: string, payload: unknown): void {
    this.sendOnline({ type: "sync-signal", to, payload });
  }
  createInvite(inviteId: string): void {
    this.sendOnline({ type: "sync-invite-create", inviteId });
  }
  joinInvite(inviteId: string): void {
    this.sendOnline({ type: "sync-invite-join", inviteId });
  }
  sendInviteSignal(inviteId: string, payload: unknown): void {
    this.sendOnline({ type: "sync-invite-signal", inviteId, payload });
  }
  closeInvite(inviteId: string): void {
    this.sendOnline({ type: "sync-invite-close", inviteId });
  }

  // ── internals ──────────────────────────────────────────────────────────

  private emit<K extends keyof SignalEvents>(k: K, v: SignalEvents[K]): void {
    for (const fn of [...(this.listeners.get(k) ?? [])]) {
      try {
        (fn as (v: SignalEvents[K]) => void)(v);
      } catch (err) {
        console.error(`SyncSignal listener for "${k}" threw`, err);
      }
    }
  }

  private setState(s: ServerState): void {
    if (this.announced && this.current === s) return;
    this.announced = true;
    this.current = s;
    this.emit("state", s);
  }

  /** Only hello/register may go out before `sync-registered`; everything else is dropped. */
  private sendOnline(msg: object): void {
    if (this.current !== "online" || !this.sock) return;
    this.sock.send(JSON.stringify(msg));
  }

  private startHeartbeat(s: SocketLike): void {
    this.stopHeartbeat();
    this.beatTimer = setInterval(() => {
      if (!this.pongTimer) this.check(s, HEARTBEAT_TIMEOUT_MS);
    }, HEARTBEAT_MS);
  }

  /** Ask the server for a sign of life; without one in `timeoutMs` the socket is dead. */
  private check(s: SocketLike, timeoutMs: number): void {
    this.clearPongTimer();
    this.pongTimer = setTimeout(() => this.fail(s), timeoutMs);
    this.sendOnline({ type: "sync-ping" });
  }

  private clearPongTimer(): void {
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = null;
  }

  private stopHeartbeat(): void {
    this.clearPongTimer();
    if (this.beatTimer) clearInterval(this.beatTimer);
    this.beatTimer = null;
  }

  private clearRegTimer(): void {
    if (this.regTimer) clearTimeout(this.regTimer);
    this.regTimer = null;
  }

  private connect(): void {
    this.timer = null;
    this.setState("connecting");
    const s = this.createSocket(this.opts.url);
    this.sock = s;
    this.regTimer = setTimeout(() => {
      if (this.sock === s) this.fail(s);
    }, this.opts.registerTimeoutMs ?? 10_000);
    s.onopen = () => {
      if (this.sock === s) s.send(JSON.stringify({ type: "sync-hello" }));
    };
    s.onmessage = (e) => {
      if (this.sock !== s) return;
      this.clearPongTimer();
      let msg: Msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      void this.onMessage(s, msg);
    };
    s.onclose = () => {
      if (this.sock !== s) return;
      this.clearRegTimer();
      this.stopHeartbeat();
      this.sock = null;
      this.setState("offline");
      if (!this.running) return;
      this.timer = setTimeout(() => {
        if (this.running) this.connect();
      }, this.backoff(this.attempt++));
    };
  }

  /** A failed attempt: drop the socket and go through the normal offline/backoff path. */
  private fail(s: SocketLike): void {
    if (this.sock !== s) return;
    const onclose = s.onclose;
    s.onopen = s.onmessage = null;
    s.close();
    if (this.sock === s) onclose?.call(s); // sockets that don't fire onclose for local close
  }

  private async onMessage(s: SocketLike, msg: Msg): Promise<void> {
    switch (msg.type) {
      case "sync-challenge": {
        const { identity } = this.opts;
        const nonce = msg.nonce as string;
        let sig: string;
        try {
          sig = await signJson(identity, {
            t: "sync-register",
            deviceId: identity.deviceId,
            publicKey: identity.publicKeySpki,
            nonce,
          });
        } catch {
          if (this.sock === s) s.close();
          return;
        }
        if (this.sock !== s) return;
        s.send(
          JSON.stringify({
            type: "sync-register",
            deviceId: identity.deviceId,
            publicKey: identity.publicKeySpki,
            name: identity.name,
            platform: identity.platform,
            trusted: this.opts.getTrusted(),
            nonce,
            sig,
          }),
        );
        return;
      }
      case "sync-registered":
        this.clearRegTimer();
        this.attempt = 0;
        this.startHeartbeat(s);
        this.setState("online");
        return;
      case "sync-error":
        if (this.current !== "online") {
          if (msg.code === "bad-signature") this.fail(s);
        } else if (typeof msg.code === "string") {
          this.emit("server-error", { code: msg.code });
        }
        return;
      case "sync-presence":
        this.emit("presence", msg.online as string[]);
        return;
      case "sync-peer-up":
        if (typeof msg.deviceId === "string" && /^[A-Za-z0-9_-]{22}$/.test(msg.deviceId)) {
          this.emit("peer-up", { deviceId: msg.deviceId });
        }
        return;
      case "sync-signal":
        this.emit("signal", { from: msg.from as string, payload: msg.payload });
        return;
      case "sync-invite-created":
        this.emit("invite-created", { inviteId: msg.inviteId as string, expiresAt: msg.expiresAt as number });
        return;
      case "sync-invite-joined":
        this.emit("invite-joined", { inviteId: msg.inviteId as string, role: msg.role as "inviter" | "joiner" });
        return;
      case "sync-invite-signal":
        this.emit("invite-signal", { inviteId: msg.inviteId as string, payload: msg.payload });
        return;
      case "sync-invite-error":
        this.emit("invite-error", { inviteId: msg.inviteId as string, code: msg.code as string });
        return;
      case "sync-invite-closed":
        this.emit("invite-closed", { inviteId: msg.inviteId as string });
        return;
    }
  }
}
