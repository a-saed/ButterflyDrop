/**
 * The slice of RTCDataChannel the sync engine relies on. A real RTCDataChannel (with
 * `binaryType = "arraybuffer"`) satisfies it; tests use `createFakeChannelPair`.
 */
export interface Channel {
  readonly readyState: "connecting" | "open" | "closing" | "closed";
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(d: ArrayBuffer): void;
  close(): void;
  addEventListener(
    t: "open" | "close" | "message" | "bufferedamountlow" | "error",
    fn: (e?: { data: ArrayBuffer }) => void,
  ): void;
  removeEventListener(t: string, fn: (...a: never[]) => void): void;
}
