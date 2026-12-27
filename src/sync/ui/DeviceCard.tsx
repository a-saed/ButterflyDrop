import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import type { DeviceView } from "../core/client";
import { deviceStatus, platformDetail, statusTone } from "./copy";
import { CrossFade, PlatformIcon, StatusDot } from "./parts";

const CARD =
  "relative flex h-[84px] w-full items-center gap-3 rounded-2xl border px-3.5 text-left " +
  "transition-[transform,box-shadow,border-color,background-color] duration-200 ease-out " +
  "focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";

export function DeviceCard({
  device,
  now,
  onOpen,
  leaving = false,
  highlight = false,
}: {
  device: DeviceView;
  now: number;
  onOpen: () => void;
  leaving?: boolean;
  highlight?: boolean;
}) {
  const tone = statusTone(device);
  const status = deviceStatus(device, now);
  return (
    <li className={cn("list-none", leaving ? "sync-card-out" : "sync-rise-in")}>
      <button
        type="button"
        onClick={onOpen}
        disabled={leaving}
        aria-label={`${device.name}, ${status}. Show details`}
        className={cn(
          CARD,
          "border-border/50 bg-background/80 shadow-sm backdrop-blur-xl",
          "hover:border-border hover:shadow-md motion-safe:hover:-translate-y-0.5 motion-safe:active:scale-[0.99]",
          highlight && "sync-card-highlight",
        )}
      >
        <PlatformIcon platform={device.platform} muted={tone === "offline"}>
          <StatusDot tone={tone} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-background rounded-full" />
        </PlatformIcon>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-sm font-semibold text-foreground">{device.name}</span>
          </span>
          <span className="flex h-4 min-w-0 items-center text-xs text-muted-foreground" aria-hidden>
            <CrossFade text={status} className={cn(tone === "connected" && "text-emerald-700 dark:text-emerald-400")} />
          </span>
          {platformDetail(device.name, device.platform) && (
            <span className="truncate text-[11px] text-muted-foreground/70" aria-hidden>
              {platformDetail(device.name, device.platform)}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

export function AddDeviceCard({ onClick }: { onClick: () => void }) {
  return (
    <li className="list-none">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          CARD,
          "justify-center border-2 border-dashed border-primary/25 bg-primary/[0.03] text-primary/80",
          "hover:border-primary/50 hover:bg-primary/[0.06] hover:text-primary motion-safe:active:scale-[0.99]",
        )}
      >
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10" aria-hidden>
          <Plus className="h-4 w-4" />
        </span>
        <span className="text-sm font-semibold">Add device</span>
      </button>
    </li>
  );
}
