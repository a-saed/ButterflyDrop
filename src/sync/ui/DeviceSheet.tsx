import { useState } from "react";
import { Gauge, RotateCw, Square, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import type { DeviceView } from "../core/client";
import {
  deviceStatus,
  formatLatency,
  formatSpeed,
  pairedOn,
  platformDetail,
  speedMBps,
  speedTestPlan,
  stalledHelp,
  statusTone,
} from "./copy";
import { CrossFade, PlatformIcon, StatusDot } from "./parts";
import type { SpeedState } from "./speedTests";

/** Bottom sheet on phones, centred card from `sm` up. */
export const SHEET_CLASSES =
  "top-auto bottom-0 left-0 translate-x-0 translate-y-0 max-w-none w-full gap-0 rounded-t-3xl rounded-b-none border-x-0 border-b-0 p-0 " +
  "pb-[max(1rem,env(safe-area-inset-bottom))] " +
  "sm:top-[50%] sm:bottom-auto sm:left-[50%] sm:translate-x-[-50%] sm:translate-y-[-50%] sm:max-w-[420px] sm:rounded-2xl sm:border sm:pb-0";

export function DeviceSheet({
  device,
  open,
  onOpenChange,
  now,
  speed,
  onTestSpeed,
  onCancelSpeed,
  onRetry,
  onRemove,
}: {
  device: DeviceView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  now: number;
  speed: SpeedState;
  onTestSpeed: (bytes: number) => void;
  onCancelSpeed: () => void;
  onRetry: () => void;
  onRemove: () => void;
}) {
  return (
    <Dialog open={open && device !== null} onOpenChange={onOpenChange}>
      <DialogContent className={SHEET_CLASSES}>
        {device && (
          <SheetBody
            key={device.deviceId}
            device={device}
            now={now}
            speed={speed}
            onTestSpeed={onTestSpeed}
            onCancelSpeed={onCancelSpeed}
            onRetry={onRetry}
            onRemove={onRemove}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SheetBody({
  device,
  now,
  speed,
  onTestSpeed,
  onCancelSpeed,
  onRetry,
  onRemove,
}: {
  device: DeviceView;
  now: number;
  speed: SpeedState;
  onTestSpeed: (bytes: number) => void;
  onCancelSpeed: () => void;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const tone = statusTone(device);
  const connected = tone === "connected";
  const plan = speedTestPlan(device.path);
  const help = stalledHelp(device.name);
  const running = speed.kind === "running";

  return (
    <>
      <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-muted-foreground/25 sm:hidden" aria-hidden />
      <div className="flex flex-col items-center px-6 pt-5 pb-5 text-center sm:pt-7">
        <PlatformIcon platform={device.platform} size="xl" muted={tone === "offline"}>
          <StatusDot tone={tone} className="absolute -right-1 -bottom-1 h-4 w-4 rounded-full ring-[3px] ring-background" />
        </PlatformIcon>
        <DialogTitle className="mt-4 max-w-full text-xl leading-tight font-semibold break-words">
          {device.name}
        </DialogTitle>
        <DialogDescription className="mt-1 text-xs">
          {[platformDetail(device.name, device.platform), pairedOn(device.trustedAt, now)].filter(Boolean).join(" · ")}
        </DialogDescription>
        <div className="mt-3 flex h-6 max-w-full items-center gap-2 rounded-full bg-muted/60 px-3 text-xs">
          <StatusDot tone={tone} className="h-2 w-2" />
          <CrossFade text={deviceStatus(device, now)} className="font-medium" />
          {connected && device.rttMs !== null && (
            <span className="shrink-0 text-muted-foreground tabular-nums" title="Response time">
              <span aria-hidden>· </span>
              {formatLatency(device.rttMs)}
            </span>
          )}
        </div>
      </div>

      {tone === "connecting" && device.stalled && (
        <div className="sync-fade-in mx-4 mb-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 sm:mx-5">
          <p className="text-sm font-semibold">{help.title}</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{help.body}</p>
          <Button size="sm" className="mt-3" onClick={onRetry}>
            <RotateCw aria-hidden />
            Try now
          </Button>
        </div>
      )}

      <div className="mx-4 rounded-2xl border border-border/60 bg-muted/30 p-4 sm:mx-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold">Connection speed</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {!connected
                ? `Available while ${device.name} is connected.`
                : plan.relay
                  ? `This connection goes through a relay, so the test sends only ${plan.mb} MB.`
                  : `Sends ${plan.mb} MB of test data to ${device.name} and times it.`}
            </p>
          </div>
          {running ? (
            <Button size="sm" variant="outline" onClick={onCancelSpeed} className="shrink-0">
              <Square aria-hidden className="fill-current" />
              Cancel
            </Button>
          ) : (
            <Button
              size="sm"
              variant={speed.kind === "idle" ? "default" : "outline"}
              disabled={!connected}
              onClick={() => onTestSpeed(plan.bytes)}
              className="shrink-0"
            >
              <Gauge aria-hidden />
              {speed.kind === "idle" ? "Test speed" : "Test again"}
            </Button>
          )}
        </div>
        {/* Visible progress is not a live region; the sr-only line below speaks once per change. */}
        <div className="mt-3 flex h-8 items-center">
          {speed.kind === "running" && (
            <div className="sync-fade-in w-full" aria-hidden>
              <Progress value={Math.round(speed.fraction * 100)} className="h-1.5" />
              <p className="mt-1.5 text-[11px] text-muted-foreground tabular-nums">
                {speed.fraction < 1 ? `Testing… ${Math.round(speed.fraction * 100)}%` : "Finishing…"}
              </p>
            </div>
          )}
          {speed.kind === "done" && (
            <p className="sync-pop flex items-baseline gap-2">
              <span className="text-2xl font-bold tracking-tight tabular-nums">{formatSpeed(speedMBps(speed.result))}</span>
              <span className="text-xs text-muted-foreground">to {device.name}</span>
            </p>
          )}
          {speed.kind === "error" && (
            <p className="sync-fade-in text-xs text-muted-foreground">The test didn't finish. Try again.</p>
          )}
          {speed.kind === "cancelled" && <p className="sync-fade-in text-xs text-muted-foreground">Test cancelled.</p>}
        </div>
        <p className="sr-only" aria-live="polite" aria-atomic>
          {speedAnnouncement(speed, device.name)}
        </p>
      </div>

      <div className="mx-4 mt-3 mb-4 sm:mx-5 sm:mb-5">
        {confirming ? (
          <div
            role="group"
            aria-label={`Remove ${device.name}`}
            className="sync-fade-in rounded-2xl border border-destructive/30 bg-destructive/5 p-4"
          >
            <p className="text-sm font-semibold">Remove {device.name}?</p>
            <p className="mt-1 text-xs text-muted-foreground">
              It will stop syncing with this device. You can pair again later.
            </p>
            <div className="mt-3 flex gap-2">
              <Button variant="outline" size="sm" className="flex-1" autoFocus onClick={() => setConfirming(false)}>
                Keep
              </Button>
              <Button variant="destructive" size="sm" className="flex-1" onClick={onRemove}>
                Remove
              </Button>
            </div>
          </div>
        ) : (
          <Button
            variant="ghost"
            className={cn("h-11 w-full rounded-2xl text-destructive hover:bg-destructive/10 hover:text-destructive")}
            onClick={() => setConfirming(true)}
          >
            <Trash2 aria-hidden />
            Remove device
          </Button>
        )}
      </div>
    </>
  );
}

/** Changes once per state, never per progress frame. */
function speedAnnouncement(speed: SpeedState, name: string): string {
  switch (speed.kind) {
    case "running":
      return "Testing speed…";
    case "done":
      return `Speed to ${name}: ${formatSpeed(speedMBps(speed.result))}`;
    case "error":
      return "The speed test didn't finish.";
    case "cancelled":
      return "Speed test cancelled.";
    case "idle":
      return "";
  }
}
