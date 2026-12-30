import { AppWindow, MonitorX, RotateCw, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

const SCREENS = {
  "other-tab": {
    Icon: AppWindow,
    title: "Sync is open in another tab",
    body: "Close the other tab to use it here — this tab takes over automatically.",
  },
  unsupported: {
    Icon: MonitorX,
    title: "This browser can't sync",
    body: "Try a recent version of Chrome, Edge, Firefox or Safari.",
  },
  error: {
    Icon: TriangleAlert,
    title: "Sync couldn't start",
    body: "Something went wrong while starting up. Reloading the page usually fixes it.",
  },
} as const;

/** Opened from a pairing link while another tab holds the engine: the link waits in memory. */
const PAIRING_OTHER_TAB = {
  Icon: AppWindow,
  title: "Finish pairing in this tab",
  body: "Close the other Butterfly Drop tab — this one carries on and pairs automatically.",
} as const;

export function StatusScreen({
  status,
  pairingPending = false,
}: {
  status: "other-tab" | "unsupported" | "error";
  pairingPending?: boolean;
}) {
  const { Icon, title, body } = status === "other-tab" && pairingPending ? PAIRING_OTHER_TAB : SCREENS[status];
  return (
    <section
      className="sync-rise-in mx-auto mt-[12vh] flex max-w-sm flex-col items-center rounded-3xl border border-border/50 bg-background/80 px-6 py-10 text-center shadow-sm backdrop-blur-xl"
      role={status === "error" ? "alert" : "status"}
    >
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground" aria-hidden>
        <Icon className="h-6 w-6" />
      </div>
      <h1 className="mt-5 text-lg font-semibold">{title}</h1>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{body}</p>
      {status === "other-tab" && (
        <p className="mt-5 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/60 motion-safe:animate-pulse" aria-hidden />
          Waiting for the other tab…
        </p>
      )}
      {status === "error" && (
        <Button className="mt-6 h-10 rounded-xl px-5" onClick={() => window.location.reload()}>
          <RotateCw aria-hidden />
          Reload
        </Button>
      )}
    </section>
  );
}

/** The devices layout in outline, shown while the engine starts (after a short delay). */
export function HomeSkeleton() {
  const block = "rounded-lg bg-muted/70 motion-safe:animate-pulse";
  return (
    <div className="sync-fade-in space-y-8" aria-busy="true" aria-label="Loading your devices">
      <div className="mb-4 flex items-center gap-3">
        <div className={`${block} h-6 w-36`} />
        <div className={`${block} ml-auto hidden h-7 w-48 rounded-full sm:block`} />
      </div>
      <div className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 md:grid-cols-3">
        {[0, 1].map((i) => (
          <div key={i} className="flex h-[84px] items-center gap-3 rounded-2xl border border-border/40 bg-background/60 px-3.5">
            <div className={`${block} h-11 w-11 rounded-xl`} />
            <div className="flex-1 space-y-2">
              <div className={`${block} h-3.5 w-3/5`} />
              <div className={`${block} h-3 w-2/5`} />
            </div>
          </div>
        ))}
      </div>
      <div className={`${block} h-24 rounded-2xl`} />
    </div>
  );
}

/** The Sync tab's page frame (shared by the lazy home and its loading fallback). */
export function SyncShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-6 pb-[max(2rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-8">
      {children}
    </div>
  );
}
