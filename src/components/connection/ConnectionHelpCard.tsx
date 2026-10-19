import { useState } from "react";
import { Camera, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import type { PeerDiagnostics } from "@/types/webrtc";
import type { RevealResult } from "@/lib/webrtc/revealLocalAddress";

const UNAVAILABLE_MESSAGE =
  "No camera or microphone available here. Try on the other device.";

interface ConnectionHelpCardProps {
  peerName: string;
  diagnostics: PeerDiagnostics | null;
  onReveal: () => Promise<RevealResult>;
  onRetry: () => void;
}

export function ConnectionHelpCard({
  peerName,
  diagnostics,
  onReveal,
  onRetry,
}: ConnectionHelpCardProps) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const handleReveal = async () => {
    setPending(true);
    setMessage(null);
    try {
      const result = await onReveal();
      if (!result.granted) {
        setMessage(
          result.reason === "denied"
            ? "Camera not allowed. Try on the other device, or join a Wi‑Fi router instead."
            : UNAVAILABLE_MESSAGE,
        );
      }
    } catch (error) {
      console.error("Address reveal failed:", error);
      setMessage(UNAVAILABLE_MESSAGE);
    } finally {
      setPending(false);
    }
  };

  const handleRetry = () => {
    setMessage(null);
    onRetry();
  };

  const rows: Array<[string, string]> = [
    ["ICE", diagnostics ? String(diagnostics.iceState) : "—"],
    [
      "Hidden peer addresses",
      diagnostics ? String(diagnostics.hiddenRemoteHost) : "—",
    ],
    ["Guesses tried", diagnostics ? String(diagnostics.guessesAdded) : "—"],
    ["Restarts", diagnostics ? String(diagnostics.restarts) : "—"],
    [
      "Local address revealed",
      diagnostics ? (diagnostics.localRevealed ? "yes" : "no") : "—",
    ],
  ];

  return (
    <Card className="mt-4 p-4 space-y-3 border-primary/50">
      <div className="space-y-1">
        <p className="text-sm font-semibold">
          Can't reach {peerName} directly.
        </p>
        <p className="text-xs text-muted-foreground">
          This happens on phone hotspots, which hide device addresses. Allow
          camera access on either device so the browser can share its local
          address. The camera turns off immediately and nothing is recorded.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={handleReveal} disabled={pending}>
          <Camera className="h-4 w-4" />
          Allow camera and retry
        </Button>
        <Button size="sm" variant="outline" onClick={handleRetry}>
          <RefreshCw className="h-4 w-4" />
          Try again
        </Button>
      </div>

      {message && <p className="text-destructive text-xs">{message}</p>}

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">Details</summary>
        <ul className="mt-1 space-y-0.5">
          {rows.map(([label, value]) => (
            <li key={label}>
              {label}: {value}
            </li>
          ))}
        </ul>
      </details>
    </Card>
  );
}
