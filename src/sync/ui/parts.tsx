import { useId, useState } from "react";
import { Laptop, Monitor, Smartphone, Tablet } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Platform } from "../core/identity";
import { platformGlyph, type PlatformGlyph, type StatusTone } from "./copy";
import { useReducedMotion } from "./hooks";

const GLYPHS: Record<PlatformGlyph, typeof Smartphone> = {
  phone: Smartphone,
  tablet: Tablet,
  laptop: Laptop,
  monitor: Monitor,
};

// The same per-form gradients Drop uses for its peer avatars.
const TINTS: Record<PlatformGlyph, string> = {
  phone: "from-purple-500 to-pink-500",
  tablet: "from-green-500 to-emerald-500",
  laptop: "from-orange-500 to-amber-500",
  monitor: "from-blue-500 to-cyan-500",
};

const SIZES = {
  xs: { box: "h-6 w-6 rounded-full", icon: "h-3.5 w-3.5" },
  sm: { box: "h-11 w-11 rounded-xl", icon: "h-5 w-5" },
  lg: { box: "h-16 w-16 rounded-2xl", icon: "h-8 w-8" },
  xl: { box: "h-20 w-20 rounded-3xl", icon: "h-10 w-10" },
} as const;

export function PlatformIcon({
  platform,
  size = "sm",
  muted = false,
  className,
  children,
}: {
  platform: Platform;
  size?: keyof typeof SIZES;
  /** Desaturate (offline devices). */
  muted?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  const glyph = platformGlyph(platform);
  const Icon = GLYPHS[glyph];
  const s = SIZES[size];
  return (
    <div className={cn("relative shrink-0", className)}>
      <div
        className={cn(
          "flex items-center justify-center bg-gradient-to-br shadow-sm transition-[filter,opacity] duration-200",
          TINTS[glyph],
          s.box,
          muted && "opacity-70 grayscale-[0.6]",
        )}
        aria-hidden
      >
        <Icon className={cn("text-white", s.icon)} strokeWidth={1.75} />
      </div>
      {children}
    </div>
  );
}

const DOT: Record<StatusTone, string> = {
  connected: "bg-emerald-500",
  connecting: "bg-amber-500",
  offline: "bg-muted-foreground/45",
};

/** Decorative: the status text next to it always says the same thing. */
export function StatusDot({ tone, className }: { tone: StatusTone; className?: string }) {
  return (
    <span className={cn("relative inline-flex h-2.5 w-2.5 shrink-0", className)} aria-hidden>
      {tone === "connecting" && (
        <span className="absolute inset-0 rounded-full bg-amber-500/60 motion-safe:animate-ping" />
      )}
      <span className={cn("relative inline-flex h-full w-full rounded-full transition-colors duration-150", DOT[tone])} />
    </span>
  );
}

/**
 * One line of text that cross-fades (150 ms) when it changes. Old and new share one grid cell,
 * so the line never changes height or pushes anything around.
 */
export function CrossFade({ text, className }: { text: string; className?: string }) {
  const reduced = useReducedMotion();
  const [current, setCurrent] = useState(text);
  const [previous, setPrevious] = useState<string | null>(null);
  if (text !== current) {
    // Under reduced motion there is no fade (and no animationend to clean up), so just swap.
    setPrevious(reduced ? null : current);
    setCurrent(text);
  }
  return (
    <span className={cn("grid min-w-0", className)}>
      {previous !== null && previous !== current && (
        <span
          key={`out:${previous}`}
          className="sync-fade-out truncate [grid-area:1/1]"
          aria-hidden
          onAnimationEnd={() => setPrevious(null)}
        >
          {previous}
        </span>
      )}
      <span key={`in:${current}`} className={cn("truncate [grid-area:1/1]", previous !== null && "sync-fade-in")}>
        {current}
      </span>
    </span>
  );
}

/**
 * The butterfly, drawn like the warm-up screen's: two gradient wings that flap gently.
 * Wings hold still under reduced motion (sync.css).
 */
export function SyncMark({
  size = 64,
  flap = true,
  wingMs = 1400,
  className,
}: {
  size?: number;
  flap?: boolean;
  wingMs?: number;
  className?: string;
}) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const style = { "--sync-wing": `${wingMs}ms` } as React.CSSProperties;
  return (
    <svg
      width={size}
      height={Math.round(size * 0.85)}
      viewBox="0 0 60 51"
      fill="none"
      className={className}
      style={style}
      aria-hidden
    >
      <defs>
        <linearGradient id={`${uid}-l`} x1="100%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#a78bfa" stopOpacity="0.7" />
        </linearGradient>
        <linearGradient id={`${uid}-r`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#a78bfa" stopOpacity="0.7" />
        </linearGradient>
      </defs>
      <g className={flap ? "sync-wing-l" : undefined}>
        <ellipse cx="13" cy="17" rx="13" ry="10" fill={`url(#${uid}-l)`} />
        <ellipse cx="10" cy="31" rx="10" ry="7" fill={`url(#${uid}-l)`} opacity="0.82" />
        <circle cx="11" cy="18" r="2.5" fill="white" fillOpacity="0.38" />
        <circle cx="8" cy="30" r="1.5" fill="white" fillOpacity="0.25" />
      </g>
      <g className={flap ? "sync-wing-r" : undefined}>
        <ellipse cx="47" cy="17" rx="13" ry="10" fill={`url(#${uid}-r)`} />
        <ellipse cx="50" cy="31" rx="10" ry="7" fill={`url(#${uid}-r)`} opacity="0.82" />
        <circle cx="49" cy="18" r="2.5" fill="white" fillOpacity="0.38" />
        <circle cx="52" cy="30" r="1.5" fill="white" fillOpacity="0.25" />
      </g>
      <ellipse cx="30" cy="26" rx="2.5" ry="12" fill="#1e3a8a" className="dark:fill-blue-200" opacity="0.9" />
      <circle cx="30" cy="13" r="3" fill="#1e3a8a" className="dark:fill-blue-200" opacity="0.9" />
      <path d="M29 11 Q27 7 24 4" stroke="currentColor" className="text-blue-900 dark:text-blue-200" strokeWidth="1.2" strokeLinecap="round" opacity="0.8" />
      <path d="M31 11 Q33 7 36 4" stroke="currentColor" className="text-blue-900 dark:text-blue-200" strokeWidth="1.2" strokeLinecap="round" opacity="0.8" />
      <circle cx="24" cy="4" r="1.6" fill="#1e3a8a" className="dark:fill-blue-200" />
      <circle cx="36" cy="4" r="1.6" fill="#1e3a8a" className="dark:fill-blue-200" />
    </svg>
  );
}
