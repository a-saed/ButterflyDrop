import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import QRCode from "react-qr-code";
import { toast } from "sonner";
import { AlertTriangle, Check, Copy, QrCode, ScanLine, Share2, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { QRScanner } from "@/components/connection/QRScanner";
import { cn } from "@/lib/utils";
import type { SyncClient } from "../core/client";
import type { PairingState, PeerIntro } from "../core/pairing";
import { parsePairLink } from "../core/pairLink";
import { formatCountdown, pairingError, platformDetail, selfOfflineError } from "./copy";
import { useNow } from "./hooks";
import { PlatformIcon, SyncMark } from "./parts";

export type AddTab = "show" | "scan";

/** Invites last 10 minutes (constraints); the ring drains over this. */
const INVITE_TTL_MS = 10 * 60_000;
const DONE_CLOSE_MS = 1600;

/** Full screen on phones, a 440 px card from `sm` up. Fixed min height so views don't jump. */
const CONTENT =
  "inset-0 top-0 left-0 translate-x-0 translate-y-0 h-[100dvh] w-full max-w-none flex flex-col gap-0 rounded-none border-0 p-0 " +
  "pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] overflow-y-auto " +
  "sm:inset-auto sm:top-[50%] sm:left-[50%] sm:translate-x-[-50%] sm:translate-y-[-50%] sm:h-auto sm:max-h-[calc(100dvh-2rem)] " +
  "sm:min-h-[600px] sm:max-w-[440px] sm:rounded-2xl sm:border sm:pt-0 sm:pb-0";

export interface AddDeviceRequest {
  /** Bumped per open so each open starts fresh. */
  key: number;
  tab: AddTab;
  /** A pairing link to join straight away (from a `#pair=` URL). */
  link?: string;
}

export function AddDeviceDialog({
  request,
  open,
  pairing,
  client,
  onClose,
  onPaired,
  onLinkJoined,
}: {
  request: AddDeviceRequest;
  open: boolean;
  pairing: PairingState;
  client: SyncClient;
  onClose: () => void;
  onPaired: (deviceId: string) => void;
  /** `request.link` has been handed to the engine (its pairing is now in progress). */
  onLinkJoined?: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className={CONTENT} showCloseButton={false}>
        <AddDeviceBody
          key={request.key}
          active={open}
          request={request}
          pairing={pairing}
          client={client}
          onClose={onClose}
          onPaired={onPaired}
          onLinkJoined={onLinkJoined}
        />
      </DialogContent>
    </Dialog>
  );
}

function AddDeviceBody({
  active,
  request,
  pairing,
  client,
  onClose,
  onPaired,
  onLinkJoined,
}: {
  /** False while the dialog animates closed: start nothing new then. */
  active: boolean;
  request: AddDeviceRequest;
  pairing: PairingState;
  client: SyncClient;
  onClose: () => void;
  onPaired: (deviceId: string) => void;
  /** `request.link` has been handed to the engine (its pairing is now in progress). */
  onLinkJoined?: () => void;
}) {
  const [tab, setTab] = useState<AddTab>(request.tab);
  const phase = pairing.phase;
  // The last phase before an error: a "network" failure while we were still making or showing
  // our code means *this* device lost the server, not the other device.
  const [lastPhase, setLastPhase] = useState(phase);
  if (phase !== "error" && phase !== lastPhase) setLastPhase(phase);
  const selfOffline =
    pairing.phase === "error" && pairing.code === "network" && (lastPhase === "creating" || lastPhase === "showing");

  // Show code: make a code whenever we're on that tab with nothing in progress.
  useEffect(() => {
    if (active && tab === "show" && phase === "idle") client.startInvite();
  }, [active, tab, phase, client]);

  // A link from the address bar: join it exactly once per open. Joining twice would burn the
  // invite (the server treats a second join as "used"), hence the guard against StrictMode.
  const joined = useRef(false);
  useEffect(() => {
    if (!active || !request.link || joined.current) return;
    joined.current = true;
    if (client.getSnapshot().pairing.phase !== "idle") client.resetPairing();
    client.joinLink(request.link);
    onLinkJoined?.();
  }, [active, request.link, client, onLinkJoined]);

  // Done: let the success moment land, then close.
  const donePeer = pairing.phase === "done" ? pairing.peer.deviceId : null;
  useEffect(() => {
    if (!donePeer) return;
    const t = setTimeout(() => onPaired(donePeer), DONE_CLOSE_MS);
    return () => clearTimeout(t);
  }, [donePeer, onPaired]);

  const switchTab = (t: AddTab) => {
    if (t === tab) return;
    client.resetPairing(); // drops the current code, so a scan never races our own invite
    setTab(t);
  };

  const retry = () => {
    client.resetPairing();
    setTab(request.tab);
  };

  const view: "tabs" | "verifying" | "confirm" | "done" | "error" =
    phase === "joining" || phase === "verifying"
      ? "verifying"
      : phase === "confirm" || phase === "done" || phase === "error"
        ? phase
        : "tabs";

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between pr-2 pl-5">
        {view === "tabs" ? (
          <DialogTitle className="text-base font-semibold">Add a device</DialogTitle>
        ) : (
          <span aria-hidden />
        )}
        <Button variant="ghost" size="icon" className="rounded-full" onClick={onClose} aria-label="Close">
          <X />
        </Button>
      </div>

      <Announcer pairing={pairing} selfOffline={selfOffline} />

      {view === "tabs" && (
        <div className="flex flex-1 flex-col px-5 pb-6">
          <DialogDescription className="-mt-2 mb-4 text-xs">
            Pair once. After that, your devices find each other on their own.
          </DialogDescription>
          <Segmented value={tab} onChange={switchTab} />
          <div className="mt-5 flex flex-1 flex-col" role="tabpanel" id={`add-panel-${tab}`} aria-labelledby={`add-tab-${tab}`}>
            {tab === "show" ? <ShowCode pairing={pairing} /> : <ScanCode client={client} />}
          </div>
        </div>
      )}
      {view === "verifying" && <Verifying joining={phase === "joining"} onCancel={onClose} />}
      {pairing.phase === "confirm" && (
        <Confirm peer={pairing.peer} selfConfirmed={pairing.selfConfirmed} client={client} onCancel={onClose} />
      )}
      {pairing.phase === "done" && <Done peer={pairing.peer} />}
      {pairing.phase === "error" && (
        <ErrorView
          text={selfOffline ? selfOfflineError : pairingError(pairing.code, pairing.peerName)}
          alarming={pairing.code === "mismatch"}
          onRetry={retry}
          onClose={onClose}
        />
      )}
    </div>
  );
}

// ── pieces ─────────────────────────────────────────────────────────────────

/** Says each phase change once to screen readers. */
function Announcer({ pairing, selfOffline }: { pairing: PairingState; selfOffline: boolean }) {
  let text = "";
  switch (pairing.phase) {
    case "showing":
      text = "Your code is ready.";
      break;
    case "joining":
    case "verifying":
      text = "Checking the other device.";
      break;
    case "confirm":
      text = pairing.selfConfirmed ? `Waiting for ${pairing.peer.name}.` : `Trust ${pairing.peer.name}?`;
      break;
    case "done":
      text = `Paired with ${pairing.peer.name}.`;
      break;
    case "error":
      text = (selfOffline ? selfOfflineError : pairingError(pairing.code, pairing.peerName)).title;
      break;
  }
  return (
    <p className="sr-only" aria-live="polite" aria-atomic>
      {text}
    </p>
  );
}

function Segmented({ value, onChange }: { value: AddTab; onChange: (t: AddTab) => void }) {
  const tabs: Array<{ id: AddTab; label: string; Icon: typeof QrCode }> = [
    { id: "show", label: "Show code", Icon: QrCode },
    { id: "scan", label: "Scan code", Icon: ScanLine },
  ];
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = value === "show" ? "scan" : "show";
    onChange(next);
    document.getElementById(`add-tab-${next}`)?.focus();
  };
  return (
    <div role="tablist" aria-label="How to pair" className="relative flex rounded-2xl bg-muted/60 p-1" onKeyDown={onKeyDown}>
      <span
        aria-hidden
        className={cn(
          "absolute top-1 bottom-1 w-[calc(50%-4px)] rounded-xl border border-border/30 bg-background shadow-sm",
          "transition-transform duration-200 ease-out motion-reduce:transition-none",
          value === "show" ? "translate-x-0" : "translate-x-[calc(100%+0px)]",
        )}
      />
      {tabs.map(({ id, label, Icon }) => (
        <button
          key={id}
          id={`add-tab-${id}`}
          type="button"
          role="tab"
          aria-selected={value === id}
          aria-controls={`add-panel-${id}`}
          tabIndex={value === id ? 0 : -1}
          onClick={() => onChange(id)}
          className={cn(
            "relative z-10 flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold transition-colors duration-150",
            "focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
            value === id ? "text-foreground" : "text-muted-foreground hover:text-foreground/80",
          )}
        >
          <Icon className="h-4 w-4" aria-hidden />
          {label}
        </button>
      ))}
    </div>
  );
}

function ShowCode({ pairing }: { pairing: PairingState }) {
  const link = pairing.phase === "showing" ? pairing.link : null;
  return (
    <div className="flex flex-col items-center">
      <div className="rounded-3xl bg-white p-4 shadow-lg ring-1 ring-black/5">
        {link ? (
          <QRCode
            value={link}
            size={224}
            level="M"
            bgColor="#ffffff"
            fgColor="#0a0a0a"
            className="sync-fade-in block"
            title="Pairing code"
          />
        ) : (
          <div
            className="h-[224px] w-[224px] rounded-xl bg-neutral-200/80 motion-safe:animate-pulse"
            role="img"
            aria-label="Making a code"
          />
        )}
      </div>
      <div className="mt-4 flex h-5 items-center justify-center text-sm text-muted-foreground">
        {pairing.phase === "showing" ? <Countdown expiresAt={pairing.expiresAt} /> : <span>Making a code…</span>}
      </div>
      <LinkField link={link} />
      <p className="mt-3 text-center text-xs leading-relaxed text-muted-foreground">
        Scan this with the camera on your other device, or open the link there.
      </p>
    </div>
  );
}

function Countdown({ expiresAt }: { expiresAt: number }) {
  const now = useNow(1000);
  const left = Math.max(0, expiresAt - now);
  const frac = Math.min(1, left / INVITE_TTL_MS);
  const r = 7;
  const c = 2 * Math.PI * r;
  const low = left < 60_000;
  return (
    <span className={cn("flex items-center gap-2 tabular-nums", low && "text-amber-600 dark:text-amber-400")}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden className="-rotate-90">
        <circle cx="9" cy="9" r={r} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="2" />
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - frac)}
          className="transition-[stroke-dashoffset] duration-1000 ease-linear motion-reduce:transition-none"
        />
      </svg>
      Expires in {formatCountdown(left)}
    </span>
  );
}

function LinkField({ link }: { link: string | null }) {
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      toast.success("Link copied", { description: "Open it on the other device within 10 minutes." });
    } catch {
      inputRef.current?.select();
      toast.error("Couldn't copy the link", { description: "It's selected — copy it from the box instead." });
    }
  };

  const share = async () => {
    if (!link) return;
    try {
      await navigator.share({ title: "Pair with Butterfly Drop", url: link });
    } catch {
      // Dismissed, or the share target failed; nothing to undo.
    }
  };

  return (
    <div className="mt-4 flex w-full items-center gap-2">
      <input
        ref={inputRef}
        readOnly
        value={link ?? ""}
        placeholder="Making a link…"
        aria-label="Pairing link"
        disabled={!link}
        onFocus={(e) => e.currentTarget.select()}
        className="h-10 min-w-0 flex-1 rounded-xl border border-input bg-muted/40 px-3 font-mono text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
      />
      <Button onClick={copy} disabled={!link} className="h-10 w-[92px] rounded-xl">
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copied ? "Copied" : "Copy"}
      </Button>
      {canShare && (
        <Button variant="outline" size="icon" className="h-10 w-10 rounded-xl" onClick={share} disabled={!link} aria-label="Share link">
          <Share2 />
        </Button>
      )}
    </div>
  );
}

function ScanCode({ client }: { client: SyncClient }) {
  const [text, setText] = useState("");
  const inputId = useId();
  const hintId = useId();
  const trimmed = text.trim();
  const valid = trimmed !== "" && parsePairLink(trimmed) !== null;
  const invalid = trimmed !== "" && !valid;

  const join = (link: string) => client.joinLink(link);

  return (
    <div className="flex flex-col">
      <div className="mx-auto w-full max-w-[300px]">
        <QRScanner
          inline
          parse={(t) => (parsePairLink(t) ? t : null)}
          onScanSuccess={join}
          invalidMessage="Scan the pairing code shown in Butterfly Drop's Sync tab."
        />
      </div>
      <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground" aria-hidden>
        <span className="h-px flex-1 bg-border" />
        or
        <span className="h-px flex-1 bg-border" />
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) join(trimmed);
        }}
      >
        <label htmlFor={inputId} className="mb-1.5 block text-sm font-medium">
          Or paste a link
        </label>
        <div className="flex gap-2">
          <input
            id={inputId}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData("text").trim();
              if (parsePairLink(pasted)) {
                e.preventDefault();
                setText(pasted);
                join(pasted);
              }
            }}
            placeholder="https://…#pair=…"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            inputMode="url"
            aria-invalid={invalid}
            aria-describedby={hintId}
            className={cn(
              "h-10 min-w-0 flex-1 rounded-xl border bg-background px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
              invalid ? "border-amber-500/70" : valid ? "border-emerald-500/70" : "border-input",
            )}
          />
          <Button type="submit" disabled={!valid} className="h-10 rounded-xl px-4">
            Pair
          </Button>
        </div>
        <p id={hintId} className="mt-1.5 h-4 text-xs" aria-live="polite">
          {invalid && <span className="text-amber-700 dark:text-amber-400">That doesn't look like a pairing link yet.</span>}
          {valid && <span className="text-emerald-700 dark:text-emerald-400">Looks right. Press Pair.</span>}
        </p>
      </form>
    </div>
  );
}

/** Centred content with actions pinned to the bottom (thumb reach on phones). */
function Stage({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="flex flex-1 flex-col px-6 pb-6">
      <div className="sync-fade-in flex flex-1 flex-col items-center justify-center text-center">{children}</div>
      {actions && <div className="mt-6 flex flex-col gap-2">{actions}</div>}
    </div>
  );
}

function Verifying({ joining, onCancel }: { joining: boolean; onCancel: () => void }) {
  return (
    <Stage
      actions={
        <Button variant="ghost" className="h-11" onClick={onCancel}>
          Cancel
        </Button>
      }
    >
      <SyncMark size={76} wingMs={700} className="sync-float" />
      <div className="relative mt-6 h-1 w-40 overflow-hidden rounded-full bg-muted" aria-hidden>
        <span className="sync-shimmer absolute inset-y-0 left-0 w-2/5 rounded-full bg-gradient-to-r from-transparent via-blue-500/70 to-transparent" />
      </div>
      <DialogTitle className="mt-6 text-lg font-semibold">
        {joining ? "Reaching the other device…" : "Checking it's really your other device…"}
      </DialogTitle>
      <DialogDescription className="mt-2 text-sm">This usually takes a second.</DialogDescription>
    </Stage>
  );
}

function Confirm({
  peer,
  selfConfirmed,
  client,
  onCancel,
}: {
  peer: PeerIntro;
  selfConfirmed: boolean;
  client: SyncClient;
  onCancel: () => void;
}) {
  return (
    <Stage
      actions={
        <>
          {/* aria-disabled, not disabled: the button keeps focus while we wait for the other side. */}
          <Button
            className={cn("h-11 text-sm font-semibold", selfConfirmed && "cursor-default opacity-60 hover:bg-primary")}
            autoFocus
            aria-disabled={selfConfirmed}
            onClick={() => {
              if (!selfConfirmed) client.confirmPairing();
            }}
          >
            {selfConfirmed ? (
              <>
                <span className="h-2 w-2 rounded-full bg-current motion-safe:animate-pulse" aria-hidden />
                <span className="truncate">Waiting for {peer.name}…</span>
              </>
            ) : (
              <>
                <ShieldCheck aria-hidden />
                Trust this device
              </>
            )}
          </Button>
          <Button variant="ghost" className="h-11" onClick={onCancel}>
            Cancel
          </Button>
        </>
      }
    >
      <PlatformIcon platform={peer.platform} size="xl" className="sync-pop" />
      <p className="mt-4 max-w-full text-xl font-semibold break-words">{peer.name}</p>
      {platformDetail(peer.name, peer.platform) && (
        <p className="text-xs text-muted-foreground">{platformDetail(peer.name, peer.platform)}</p>
      )}
      <DialogTitle className="mt-6 text-lg font-semibold">Trust {peer.name}?</DialogTitle>
      <DialogDescription className="mt-2 max-w-[320px] text-sm leading-relaxed">
        Make sure this is the device you just paired with. It will be able to sync folders you share with it.
      </DialogDescription>
    </Stage>
  );
}

function Done({ peer }: { peer: PeerIntro }) {
  return (
    <Stage>
      <div className="relative">
        <svg width="88" height="88" viewBox="0 0 88 88" aria-hidden className="text-emerald-500">
          <circle cx="44" cy="44" r="40" fill="currentColor" fillOpacity="0.12" />
          <circle
            cx="44"
            cy="44"
            r="40"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            pathLength={1}
            className="sync-draw-circle origin-center -rotate-90"
          />
          <path
            d="M28 45 L39 56 L61 33"
            fill="none"
            stroke="currentColor"
            strokeWidth="5"
            strokeLinecap="round"
            strokeLinejoin="round"
            pathLength={1}
            className="sync-draw"
          />
        </svg>
        <SyncMark size={34} wingMs={360} className="sync-flutter-away absolute -top-2 -right-4" />
      </div>
      <DialogTitle className="mt-6 text-lg font-semibold">Paired with {peer.name}</DialogTitle>
      <DialogDescription className="mt-2 text-sm">They'll connect whenever both are online.</DialogDescription>
    </Stage>
  );
}

function ErrorView({
  text,
  alarming,
  onRetry,
  onClose,
}: {
  text: { title: string; body: string };
  alarming: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { title, body } = text;
  const Icon = alarming ? ShieldAlert : AlertTriangle;
  return (
    <Stage
      actions={
        <>
          <Button className="h-11 text-sm font-semibold" autoFocus onClick={onRetry}>
            Try again
          </Button>
          <Button variant="outline" className="h-11" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div
        className={cn(
          "sync-pop flex h-16 w-16 items-center justify-center rounded-full",
          alarming ? "bg-destructive/10 text-destructive" : "bg-amber-500/10 text-amber-600 dark:text-amber-400",
        )}
        aria-hidden
      >
        <Icon className="h-7 w-7" />
      </div>
      <DialogTitle className="mt-6 text-lg font-semibold">{title}</DialogTitle>
      <DialogDescription className="mt-2 max-w-[320px] text-sm leading-relaxed">{body}</DialogDescription>
    </Stage>
  );
}
