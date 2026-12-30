import { useId, useRef, useState } from "react";
import { Check, Pencil, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { MAX_NAME_LENGTH, type SyncClient, type SyncSnapshot } from "../core/client";
import { securityCode } from "./copy";
import { PlatformIcon } from "./parts";

type Self = NonNullable<SyncSnapshot["self"]>;

/**
 * "This device: iPhone · Safari ✎". Click the name to rename in place (Enter saves, Esc
 * cancels, blur saves). The shield opens the security code — a tap target rather than a hover,
 * so it works the same with touch, mouse and keyboard.
 */
export function ThisDeviceChip({
  self,
  client,
  className,
}: {
  self: Self;
  client: SyncClient;
  className?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(self.name);
  const hintId = useId();
  const cancelled = useRef(false);

  const begin = () => {
    cancelled.current = false;
    setDraft(self.name);
    setEditing(true);
  };

  const commit = async () => {
    if (cancelled.current) return;
    setEditing(false);
    const name = draft.trim();
    if (!name || name === self.name) return;
    try {
      await client.renameSelf(name);
    } catch (err) {
      console.error("[sync] rename failed", err);
      toast.error("Couldn't rename this device", { description: "Try again in a moment." });
    }
  };

  return (
    <div
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/50 bg-background/70 py-1 pr-1 pl-1 text-xs backdrop-blur-md",
        className,
      )}
    >
      <PlatformIcon platform={self.platform} size="xs" />
      <span className="shrink-0 text-muted-foreground">This device:</span>
      {editing ? (
        <form
          className="flex min-w-0 items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            void commit();
          }}
        >
          <input
            autoFocus
            value={draft}
            maxLength={MAX_NAME_LENGTH}
            aria-label="Name for this device"
            aria-describedby={hintId}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => void commit()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                cancelled.current = true;
                setEditing(false);
              }
            }}
            className="h-6 w-40 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:w-52"
          />
          <span id={hintId} className="sr-only">
            Devices you pair from now on will see this name. Press Enter to save or Escape to cancel.
          </span>
          <button
            type="submit"
            aria-label="Save name"
            onMouseDown={(e) => e.preventDefault()}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground relative after:absolute after:-inset-2.5 after:content-[''] pointer-fine:after:hidden"
          >
            <Check className="h-3.5 w-3.5" />
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={begin}
          aria-label={`This device is called ${self.name}. Rename`}
          className="group relative flex min-w-0 items-center gap-1 rounded-full px-1 py-0.5 after:absolute after:inset-x-0 after:-inset-y-2.5 after:content-[''] pointer-fine:after:hidden font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <span className="truncate">{self.name}</span>
          <Pencil className="h-3 w-3 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden />
        </button>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="Show this device's security code"
            title={securityCode(self.fingerprint)}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none relative after:absolute after:-inset-2.5 after:content-[''] pointer-fine:after:hidden"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 text-sm" align="end">
          <p className="font-medium">Security code</p>
          <p className="mt-1 font-mono text-base tracking-wider tabular-nums">{self.fingerprint}</p>
          <p className="mt-2 text-xs text-muted-foreground">
            Unique to this browser on this device. It stays the same until this browser's data is cleared.
          </p>
        </PopoverContent>
      </Popover>
    </div>
  );
}
