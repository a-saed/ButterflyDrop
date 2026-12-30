import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { FolderSync, QrCode, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { DeviceView, SyncClient, SyncSnapshot } from "../core/client";
import { AddDeviceDialog, type AddDeviceRequest, type AddTab } from "./AddDeviceDialog";
import { announceStatus, statusKey } from "./copy";
import { AddDeviceCard, DeviceCard } from "./DeviceCard";
import { DeviceSheet } from "./DeviceSheet";
import { useDelayedFlag, useNow, useReducedMotion } from "./hooks";
import { useSync } from "./useSync";
import { SyncMark } from "./parts";
import { useSpeedTests } from "./speedTests";
import { HomeSkeleton, StatusScreen, SyncShell as Shell } from "./StatusScreens";
import { ThisDeviceChip } from "./ThisDeviceChip";
import "./sync.css";

const CARD_OUT_MS = 180;

/**
 * The Sync tab. `pairLink` is a link taken from the address bar (`#pair=…`); it opens the
 * pairing dialog on the joining flow as soon as the engine is ready, and calls
 * `onPairLinkTaken` once the join has started, so remounting the tab never reuses the link.
 */
export function SyncHome({ pairLink, onPairLinkTaken }: { pairLink?: string | null; onPairLinkTaken?: () => void }) {
  const { snapshot, client } = useSync();
  const showSkeleton = useDelayedFlag(snapshot.status === "starting", 150);

  if (snapshot.status === "ready" && snapshot.self) {
    return <ReadyHome snapshot={snapshot} client={client} pairLink={pairLink ?? null} onPairLinkTaken={onPairLinkTaken} />;
  }
  if (snapshot.status === "starting" || snapshot.status === "ready") {
    return <Shell>{showSkeleton ? <HomeSkeleton /> : null}</Shell>;
  }
  return (
    <Shell>
      {/* A pending pair link waits here; once this tab takes over, ReadyHome joins it. */}
      <StatusScreen status={snapshot.status} pairingPending={!!pairLink} />
    </Shell>
  );
}

function ReadyHome({
  snapshot,
  client,
  pairLink,
  onPairLinkTaken,
}: {
  snapshot: SyncSnapshot;
  client: SyncClient;
  pairLink: string | null;
  onPairLinkTaken?: () => void;
}) {
  const self = snapshot.self!;
  const now = useNow(30_000);
  const reduced = useReducedMotion();
  const speed = useSpeedTests(client);

  // A pairing link from the address bar opens the dialog on the joining flow.
  const [dialog, setDialog] = useState<AddDeviceRequest & { open: boolean }>(() =>
    pairLink ? { key: 1, tab: "scan", link: pairLink, open: true } : { key: 0, tab: "show", open: false },
  );
  const [seenLink, setSeenLink] = useState(pairLink);
  if (pairLink !== seenLink) {
    setSeenLink(pairLink);
    if (pairLink) setDialog((d) => ({ key: d.key + 1, tab: "scan", link: pairLink, open: true }));
  }
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const [highlight, setHighlight] = useState<string | null>(null);

  const openAdd = useCallback(
    (tab: AddTab, link?: string) => {
      client.resetPairing();
      setDialog((d) => ({ key: d.key + 1, tab, link, open: true }));
    },
    [client],
  );

  const closeAdd = useCallback(() => {
    client.resetPairing(); // tells the other device if we stop mid-way
    setDialog((d) => ({ ...d, open: false }));
  }, [client]);

  const onPaired = useCallback(
    (deviceId: string) => {
      closeAdd();
      setHighlight(deviceId);
    },
    [closeAdd],
  );

  useEffect(() => {
    if (!highlight) return;
    const t = setTimeout(() => setHighlight(null), 2000);
    return () => clearTimeout(t);
  }, [highlight]);

  const sheetDevice = snapshot.devices.find((d) => d.deviceId === sheetId) ?? null;

  const remove = (d: DeviceView) => {
    setSheetId(null);
    setLeaving((s) => new Set(s).add(d.deviceId));
    window.setTimeout(
      () => {
        client.removeDevice(d.deviceId).then(
          () => toast.success(`Removed ${d.name}`, { description: "You can pair it again any time." }),
          (err) => {
            console.error("[sync] remove failed", err);
            toast.error(`Couldn't remove ${d.name}`, { description: "Try again in a moment." });
          },
        ).finally(() =>
          setLeaving((s) => {
            const next = new Set(s);
            next.delete(d.deviceId);
            return next;
          }),
        );
      },
      reduced ? 0 : CARD_OUT_MS,
    );
  };

  const hasDevices = snapshot.devices.length > 0;

  return (
    <Shell>
      <LiveStatus devices={snapshot.devices} />
      {hasDevices ? (
        <DevicesHome
          snapshot={snapshot}
          client={client}
          now={now}
          leaving={leaving}
          highlight={highlight}
          onOpenDevice={setSheetId}
          onAdd={() => openAdd("show")}
        />
      ) : (
        <EmptyHome
          chip={<ThisDeviceChip self={self} client={client} />}
          onShow={() => openAdd("show")}
          onScan={() => openAdd("scan")}
        />
      )}

      <AddDeviceDialog
        request={dialog}
        open={dialog.open}
        pairing={snapshot.pairing}
        client={client}
        onClose={closeAdd}
        onPaired={onPaired}
        onLinkJoined={onPairLinkTaken}
      />
      <DeviceSheet
        device={sheetDevice}
        open={sheetId !== null}
        onOpenChange={(o) => !o && setSheetId(null)}
        now={now}
        speed={sheetDevice ? speed.get(sheetDevice.deviceId) : { kind: "idle" }}
        onTestSpeed={(bytes) => sheetDevice && speed.run(sheetDevice.deviceId, bytes)}
        onCancelSpeed={() => sheetDevice && speed.cancel(sheetDevice.deviceId)}
        onRetry={() => sheetDevice && client.retryDevice(sheetDevice.deviceId)}
        onRemove={() => sheetDevice && remove(sheetDevice)}
      />
    </Shell>
  );
}

/** Announces each device's status change once (not RTT or last-seen ticks). */
function LiveStatus({ devices }: { devices: DeviceView[] }) {
  const [seen, setSeen] = useState(() => new Map(devices.map((d) => [d.deviceId, statusKey(d)])));
  const [message, setMessage] = useState("");
  const [lastDevices, setLastDevices] = useState(devices);
  if (devices !== lastDevices) {
    setLastDevices(devices);
    const next = new Map(devices.map((d) => [d.deviceId, statusKey(d)]));
    const changed = devices.filter((d) => seen.has(d.deviceId) && seen.get(d.deviceId) !== next.get(d.deviceId));
    setSeen(next);
    if (changed.length) setMessage(changed.map(announceStatus).join(". "));
  }
  return (
    <p className="sr-only" aria-live="polite" aria-atomic>
      {message}
    </p>
  );
}

function EmptyHome({ chip, onShow, onScan }: { chip: React.ReactNode; onShow: () => void; onScan: () => void }) {
  return (
    <section className="sync-rise-in relative isolate flex min-h-[calc(100dvh-12rem)] flex-col items-center justify-center text-center">
      {/* Soft scrim so the ambient rings never cut through the text. */}
      <div
        aria-hidden
        className="pointer-events-none absolute top-1/2 left-1/2 -z-10 h-[640px] w-[min(720px,170vw)] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[radial-gradient(closest-side,var(--background)_62%,transparent)]"
      />
      <div className="relative">
        <div className="absolute inset-0 -z-10 scale-150 rounded-full bg-blue-500/15 blur-2xl" aria-hidden />
        <SyncMark size={84} className="sync-float" />
      </div>
      <h1 className="mt-6 text-2xl font-bold tracking-tight text-balance sm:text-3xl">Keep your devices in sync</h1>
      <p className="mt-3 max-w-[26rem] text-sm leading-relaxed text-pretty text-muted-foreground sm:text-base">
        Pair a device once. After that, the folders you share stay the same on both — no cloud, no account.
      </p>
      <div className="mt-8 flex w-full max-w-xs flex-col gap-2.5 sm:max-w-none sm:flex-row sm:justify-center">
        <Button size="lg" className="h-11 rounded-xl px-6 text-sm font-semibold shadow-lg" onClick={onShow}>
          <QrCode aria-hidden />
          Show my code
        </Button>
        <Button size="lg" variant="outline" className="h-11 rounded-xl bg-background/70 px-6 text-sm font-semibold backdrop-blur" onClick={onScan}>
          <ScanLine aria-hidden />
          Scan a code
        </Button>
      </div>
      <div className="mt-8 max-w-full">{chip}</div>
    </section>
  );
}

function DevicesHome({
  snapshot,
  client,
  now,
  leaving,
  highlight,
  onOpenDevice,
  onAdd,
}: {
  snapshot: SyncSnapshot;
  client: SyncClient;
  now: number;
  leaving: ReadonlySet<string>;
  highlight: string | null;
  onOpenDevice: (id: string) => void;
  onAdd: () => void;
}) {
  const offline = useDelayedFlag(snapshot.server !== "online", 2000);
  return (
    <div className="space-y-8">
      <section aria-labelledby="sync-devices-title">
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 id="sync-devices-title" className="text-xl font-bold tracking-tight">
            Your devices
          </h1>
          <span
            className={`flex h-6 items-center gap-1.5 rounded-full bg-amber-500/10 px-2.5 text-xs font-medium text-amber-700 transition-opacity duration-200 dark:text-amber-400 ${offline ? "opacity-100" : "pointer-events-none opacity-0"}`}
            role="status"
            aria-hidden={!offline}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500 motion-safe:animate-pulse" aria-hidden />
            {offline ? "Reconnecting…" : ""}
          </span>
          <ThisDeviceChip self={snapshot.self!} client={client} className="sm:ml-auto" />
        </div>
        <ul className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 md:grid-cols-3" aria-label="Paired devices">
          {snapshot.devices.map((d) => (
            <DeviceCard
              key={d.deviceId}
              device={d}
              now={now}
              leaving={leaving.has(d.deviceId)}
              highlight={highlight === d.deviceId}
              onOpen={() => onOpenDevice(d.deviceId)}
            />
          ))}
          <AddDeviceCard onClick={onAdd} />
        </ul>
      </section>

      <section aria-labelledby="sync-folders-title">
        <h2 id="sync-folders-title" className="mb-3 text-sm font-semibold text-muted-foreground">
          Folders
        </h2>
        <div className="flex items-start gap-4 rounded-2xl border border-border/50 bg-background/70 p-5 backdrop-blur-xl">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/5 text-muted-foreground" aria-hidden>
            <FolderSync className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold">Shared folders are on the way</p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Soon you'll pick a folder here and it will stay the same on the devices you choose.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
