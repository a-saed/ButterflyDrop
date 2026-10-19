// ─── Reveal local address ───
// Browsers hide local IP addresses in WebRTC candidates unless the page holds
// camera or microphone permission. This module asks for that permission through
// an injected getUserMedia, stops every track at once and reports a typed result.
// It never touches navigator itself.

export type RevealResult =
  | { granted: true; kind: "video" | "audio" }
  | { granted: false; reason: "denied" | "unavailable" | "unsupported" };

export type GetUserMedia = (
  c: MediaStreamConstraints,
) => Promise<{ getTracks(): Array<{ stop(): void }> }>;

// ─── Classification ───

const DENIED_ERRORS = new Set(["NotAllowedError", "SecurityError"]);
const VIDEO_FALLBACK_ERRORS = new Set(["NotFoundError", "OverconstrainedError", "NotReadableError"]);

function errorName(e: unknown): string {
  return typeof e === "object" && e !== null && "name" in e ? String((e as { name: unknown }).name) : "";
}

// ─── Release ───

function releaseStream(stream: { getTracks(): Array<{ stop(): void }> }): void {
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // A throwing stop() must not change the outcome.
      }
    }
  } catch {
    // Nothing else to release.
  }
}

// ─── Probe ───

export async function revealLocalAddress(getUserMedia: GetUserMedia | undefined): Promise<RevealResult> {
  if (!getUserMedia) return { granted: false, reason: "unsupported" };

  try {
    releaseStream(await getUserMedia({ video: true }));
    return { granted: true, kind: "video" };
  } catch (e) {
    const name = errorName(e);
    if (DENIED_ERRORS.has(name)) return { granted: false, reason: "denied" };
    if (!VIDEO_FALLBACK_ERRORS.has(name)) return { granted: false, reason: "unavailable" };
  }

  try {
    releaseStream(await getUserMedia({ audio: true }));
    return { granted: true, kind: "audio" };
  } catch (e) {
    const denied = DENIED_ERRORS.has(errorName(e));
    return { granted: false, reason: denied ? "denied" : "unavailable" };
  }
}
