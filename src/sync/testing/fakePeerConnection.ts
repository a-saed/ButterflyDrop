import { createFakeChannelPair, later, type FakeChannelPair, type FakeChannelPairOptions } from "./fakeChannelPair";
import type { Channel } from "../core/channel";

export type FakeStat = { id: string; type: string; [k: string]: unknown };

/** A Chrome-shaped stats report whose selected pair uses the given candidate types. */
export function statsFor(local: string, remote: string, rttSec = 0.004): FakeStat[] {
  return [
    { id: "T", type: "transport", selectedCandidatePairId: "CP" },
    {
      id: "CP",
      type: "candidate-pair",
      localCandidateId: "L",
      remoteCandidateId: "R",
      nominated: true,
      state: "succeeded",
      currentRoundTripTime: rttSec,
    },
    { id: "L", type: "local-candidate", candidateType: local },
    { id: "R", type: "remote-candidate", candidateType: remote },
  ];
}

export interface FakeRtcNetwork {
  /** Pass as `createPc` to every SyncPeer that should be able to reach the others. */
  createPc: () => RTCPeerConnection;
  /** Every PC created, in order. */
  readonly pcs: FakePeerConnection[];
  /** New negotiations end in `failed` instead of `connected`. */
  failConnections: boolean;
  /** Initial stats for new PCs (each PC's `stats` can be changed later). */
  stats: FakeStat[];
  channelOptions: FakeChannelPairOptions;
  onCreate: ((pc: FakePeerConnection) => void) | null;
}

const SDP_RE = /^fake:(\d+):(offer|answer)$/;

/**
 * In-process RTCPeerConnection stand-in. SDP is an opaque `fake:<pcId>:<type>` string, so two PCs
 * on the same network find each other through setRemoteDescription; once both sides have both
 * descriptions they go `connected`, the offerer's DataChannel opens and the answerer gets
 * `ondatachannel`. Not a protocol simulation: ICE candidates are recorded but not needed.
 */
export class FakePeerConnection {
  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((e: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((e: { channel: Channel }) => void) | null = null;
  stats: FakeStat[];
  /** The DataChannel pair (created by the offerer side; shared by its answerer). */
  channelPair: FakeChannelPair | null = null;
  readonly dataChannelLabels: string[] = [];
  readonly addedCandidates: RTCIceCandidateInit[] = [];
  private remotePeer: FakePeerConnection | null = null;
  private ownChannel: Channel | null = null;
  private linked = false;

  readonly id: number;
  private readonly net: FakeRtcNetwork & { byId(id: number): FakePeerConnection | undefined };

  constructor(id: number, net: FakeRtcNetwork & { byId(id: number): FakePeerConnection | undefined }) {
    this.id = id;
    this.net = net;
    this.stats = [...net.stats];
  }

  createDataChannel(label: string): Channel {
    this.assertOpen();
    this.dataChannelLabels.push(label);
    const pair = createFakeChannelPair({ ...this.net.channelOptions, autoOpen: false });
    for (const ch of pair) Object.assign(ch, { label, binaryType: "blob" });
    this.channelPair = pair;
    this.ownChannel = pair[0];
    return pair[0];
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.assertOpen();
    return { type: "offer", sdp: `fake:${this.id}:offer` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    this.assertOpen();
    if (!this.remoteDescription) throw new Error("InvalidStateError: no remote description");
    return { type: "answer", sdp: `fake:${this.id}:answer` };
  }

  async setLocalDescription(d: RTCSessionDescriptionInit): Promise<void> {
    this.assertOpen();
    this.localDescription = d;
    later(() => {
      if (this.connectionState === "closed") return;
      this.onicecandidate?.({ candidate: { candidate: `candidate:fake ${this.id}`, sdpMid: "0", sdpMLineIndex: 0 } });
      this.onicecandidate?.({ candidate: null });
    }, 0);
    this.maybeConnect();
  }

  async setRemoteDescription(d: RTCSessionDescriptionInit): Promise<void> {
    this.assertOpen();
    this.remoteDescription = d;
    const m = SDP_RE.exec(d.sdp ?? "");
    this.remotePeer = (m && this.net.byId(Number(m[1]))) || null;
    this.maybeConnect();
  }

  async addIceCandidate(c?: RTCIceCandidateInit): Promise<void> {
    this.assertOpen();
    if (!this.remoteDescription) throw new Error("InvalidStateError: no remote description");
    if (c) this.addedCandidates.push(c);
  }

  async getStats(): Promise<Map<string, FakeStat>> {
    return new Map(this.stats.map((s) => [s.id, s]));
  }

  close(): void {
    if (this.connectionState === "closed") return;
    this.connectionState = "closed"; // like the real thing: no connectionstatechange on local close
    this.ownChannel?.close();
  }

  /** Force ICE failure on this side only. */
  fail(): void {
    if (this.connectionState === "closed") return;
    this.setState("failed");
  }

  private setState(s: RTCPeerConnectionState): void {
    if (this.connectionState === "closed" || this.connectionState === s) return;
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }

  private assertOpen(): void {
    if (this.connectionState === "closed") throw new Error("InvalidStateError: closed");
  }

  private ready(): boolean {
    return !!(this.localDescription && this.remoteDescription && this.remotePeer);
  }

  private maybeConnect(): void {
    const other = this.remotePeer;
    if (!other || this.linked || !this.ready() || !other.ready() || other.remotePeer !== this) return;
    const offerer = this.channelPair ? this : other;
    const answerer = offerer === this ? other : this;
    const pair = offerer.channelPair;
    this.linked = other.linked = true;
    later(() => {
      if (offerer.connectionState === "closed" || answerer.connectionState === "closed") return;
      if (this.net.failConnections) {
        offerer.setState("failed");
        answerer.setState("failed");
        return;
      }
      offerer.setState("connected");
      answerer.setState("connected");
      if (pair) {
        answerer.ownChannel = pair[1];
        answerer.ondatachannel?.({ channel: pair[1] });
        pair.open();
      }
    }, 0);
  }
}

export function createFakeRtcNetwork(init: { stats?: FakeStat[]; channelOptions?: FakeChannelPairOptions } = {}): FakeRtcNetwork {
  const pcs: FakePeerConnection[] = [];
  const net: FakeRtcNetwork & { byId(id: number): FakePeerConnection | undefined } = {
    pcs,
    failConnections: false,
    stats: init.stats ?? statsFor("host", "host"),
    channelOptions: init.channelOptions ?? {},
    onCreate: null,
    byId: (id) => pcs[id],
    createPc: () => {
      const pc = new FakePeerConnection(pcs.length, net);
      pcs.push(pc);
      net.onCreate?.(pc);
      return pc as unknown as RTCPeerConnection;
    },
  };
  return net;
}
