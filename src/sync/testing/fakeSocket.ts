import type { HubConn, SyncHub } from "../../../server/src/sync/hub";
import type { SocketLike } from "../core/signal";

/** A client socket wired straight into a real SyncHub, emulating the hub's view of a socket. */
export class FakeSocket implements SocketLike {
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  private closed = false;
  private readonly conn: HubConn;
  private readonly hub: SyncHub;

  constructor(hub: SyncHub) {
    this.hub = hub;
    this.conn = {
      send: (msg) => {
        const data = JSON.stringify(msg);
        queueMicrotask(() => {
          if (!this.closed) this.onmessage?.({ data });
        });
      },
      close: () => this.finish(),
    };
    hub.attach(this.conn);
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.onopen?.();
    });
  }

  send(s: string): void {
    if (this.closed) return;
    void this.hub.handle(this.conn, JSON.parse(s));
  }

  /** Client-initiated close. */
  close(): void {
    this.finish();
  }

  /** Simulate a network drop / server-side close. */
  drop(): void {
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.hub.detach(this.conn);
    this.onclose?.();
  }
}

export function connectFakeSocket(hub: SyncHub): FakeSocket {
  return new FakeSocket(hub);
}

export function hubSocketFactory(hub: SyncHub): {
  (url: string): SocketLike;
  sockets: FakeSocket[];
  drop(): void;
} {
  const sockets: FakeSocket[] = [];
  const create = () => {
    const s = connectFakeSocket(hub);
    sockets.push(s);
    return s;
  };
  return Object.assign(create, { sockets, drop: () => sockets[sockets.length - 1]?.drop() });
}
