import { useEffect, useId, useRef, useState } from "react";
import { Html5Qrcode } from "html5-qrcode";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScanLine, AlertCircle, Camera } from "lucide-react";
import { toast } from "sonner";
import { isValidSessionId } from "@/lib/sessionUtils";

interface QRScannerProps {
  /** Called with the parsed value: a Drop session id by default, or whatever `parse` returns. */
  onScanSuccess: (value: string) => void;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * Turns decoded QR text into the value passed to `onScanSuccess`, or null if the code isn't
   * one we accept. Defaults to Drop's session-id extraction. With a custom parser the scanner
   * shows no "joining session" toast, since the caller shows its own progress.
   */
  parse?: (text: string) => string | null;
  /**
   * Render just the camera view in place (no trigger button, no dialog). The camera runs while
   * `isOpen` is true (default true) and stops when it turns false or the component unmounts.
   */
  inline?: boolean;
  /** Shown in the "not a valid code" toast when `parse` rejects a code. */
  invalidMessage?: string;
}

/** Drop's original parsing: a session URL (`#session=…`), a bare id, or `session=…` anywhere. */
function parseSessionId(decodedText: string): string | null {
  let sessionId: string | null = null;
  try {
    const url = new URL(decodedText);
    const hash = url.hash.slice(1);
    const params = new URLSearchParams(hash);
    sessionId = params.get("session");
  } catch {
    if (isValidSessionId(decodedText)) {
      sessionId = decodedText;
    } else {
      const match = decodedText.match(/session[=:]([A-Za-z0-9_-]{8,16})/i);
      if (match) sessionId = match[1];
    }
  }
  return sessionId && isValidSessionId(sessionId) ? sessionId : null;
}

export function QRScanner({
  onScanSuccess,
  isOpen: controlledOpen,
  onOpenChange,
  parse,
  inline = false,
  invalidMessage = "This isn't a code from Butterfly Drop",
}: QRScannerProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen =
    controlledOpen !== undefined ? controlledOpen : inline ? true : internalOpen;
  const setIsOpen = onOpenChange || setInternalOpen;
  const [isScanning, setIsScanning] = useState(false);
  /** The camera picture is showing (start() resolved). */
  const [isLive, setIsLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  // Unique per instance so the header scanner and an inline one never share an element id.
  const scannerId = `qr-scanner-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const handledScanRef = useRef(false);
  // Bumped whenever the camera should stop; a start still in flight checks it and backs out.
  const runRef = useRef(0);
  const customParse = parse !== undefined;

  /** Handle one decoded frame; true once a valid code was accepted. */
  const handleDecoded = (decodedText: string, toastInvalid: boolean) => {
    if (handledScanRef.current) return;
    const value = (parse ?? parseSessionId)(decodedText);
    if (value) {
      handledScanRef.current = true;
      if (!customParse) {
        toast.success("QR code scanned!", {
          description: `Joining session...`,
          icon: "🦋",
        });
      }
      stopScanner();
      if (!inline) setIsOpen(false);
      onScanSuccess(value);
    } else if (toastInvalid) {
      if (customParse) {
        // One toast at a time: the camera reports the same bad code ~10 times a second.
        toast.error("That code can't be used here", {
          id: "qr-invalid",
          description: invalidMessage,
        });
      } else {
        toast.error("Invalid QR code", {
          description:
            "This doesn't appear to be a Butterfly Drop session QR code",
        });
      }
    }
  };

  const stopScanner = async () => {
    runRef.current++;
    if (scannerRef.current && isScanning) {
      try {
        await scannerRef.current.stop();
        await scannerRef.current.clear();
      } catch (err) {
        console.error("Error stopping scanner:", err);
      }
      scannerRef.current = null;
      setIsScanning(false);
      setIsLive(false);
    }
  };

  const startScanner = async () => {
    if (scannerRef.current) {
      return; // Already started
    }

    handledScanRef.current = false;
    const run = ++runRef.current;
    try {
      setError(null);
      setIsScanning(true);

      // Check if element exists
      const element = document.getElementById(scannerId);
      if (!element) {
        throw new Error("Scanner element not found. Please try again.");
      }

      // Check camera availability first
      const devices = await Html5Qrcode.getCameras();
      if (!devices || devices.length === 0) {
        throw new Error("No camera found. Please use a device with a camera.");
      }

      console.log(`📷 Found ${devices.length} camera(s)`);

      const html5QrCode = new Html5Qrcode(scannerId);
      scannerRef.current = html5QrCode;

      // Try back camera first, fallback to any camera
      let cameraId: string | null = null;
      try {
        // Find back camera (environment facing)
        const backCamera = devices.find(
          (d) =>
            d.label.toLowerCase().includes("back") ||
            d.label.toLowerCase().includes("rear"),
        );
        if (backCamera) {
          cameraId = backCamera.id;
          console.log("📷 Using back camera:", backCamera.label);
        } else {
          // Use first available camera
          cameraId = devices[0].id;
          console.log("📷 Using camera:", devices[0].label);
        }
      } catch {
        // Fallback to facingMode
        cameraId = null;
      }

      await html5QrCode.start(
        cameraId || { facingMode: "environment" },
        {
          fps: 10,
          qrbox: inline
            ? (w: number, h: number) => {
                const side = Math.floor(Math.min(w, h) * 0.72);
                return { width: side, height: side };
              }
            : { width: 300, height: 300 },
          aspectRatio: 1.0,
          disableFlip: false,
          videoConstraints: {
            facingMode: "environment",
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        },
        (decodedText) => {
          // Guard: library can fire callback repeatedly before stop() completes
          handleDecoded(decodedText, true);
        },
        (errorMessage) => {
          // Scanning error (not a fatal error, just no QR code detected yet)
          // Don't show errors for normal scanning - this is expected
          console.log("Scanning...", errorMessage);
        },
      );

      if (run !== runRef.current) {
        // Closed while the camera was starting: release it instead of leaving it on.
        if (scannerRef.current === html5QrCode) scannerRef.current = null;
        await html5QrCode.stop().catch(() => {});
        return;
      }
      setIsLive(true);
      console.log("✅ Camera started successfully");
    } catch (err) {
      console.error("❌ Error starting scanner:", err);

      let errorMessage = "Unknown error";
      if (err instanceof Error) {
        errorMessage = err.message;
      } else if (typeof err === "string") {
        errorMessage = err;
      }

      // Better error messages
      if (
        errorMessage.includes("Permission denied") ||
        errorMessage.includes("NotAllowedError") ||
        errorMessage.includes("NotAllowed")
      ) {
        setError(
          "Camera permission denied. Please allow camera access in your browser settings and try again.",
        );
      } else if (
        errorMessage.includes("NotFoundError") ||
        errorMessage.includes("no camera") ||
        errorMessage.includes("No camera")
      ) {
        setError("No camera found. Please use a device with a camera.");
      } else if (
        errorMessage.includes("NotReadableError") ||
        errorMessage.includes("TrackStartError")
      ) {
        setError(
          "Camera is already in use by another application. Please close other apps using the camera.",
        );
      } else if (errorMessage.includes("OverconstrainedError")) {
        setError(
          "Camera doesn't support required settings. Trying with default settings...",
        );
        // Retry with simpler config
        setTimeout(() => {
          startScannerWithFallback();
        }, 1000);
        return;
      } else {
        // Check if HTTPS is required
        const isSecureContext =
          window.isSecureContext ||
          location.protocol === "https:" ||
          location.hostname === "localhost";
        const httpsMessage = !isSecureContext
          ? " Camera access requires HTTPS. Please use https:// or localhost."
          : "";

        setError(
          `Failed to start camera: ${errorMessage}.${httpsMessage} Please check browser permissions and try again.`,
        );
      }

      setIsScanning(false);
      scannerRef.current = null;
    }
  };

  // Fallback scanner with simpler config
  const startScannerWithFallback = async () => {
    if (scannerRef.current) return;

    handledScanRef.current = false;
    try {
      setError(null);
      setIsScanning(true);

      const html5QrCode = new Html5Qrcode(scannerId);
      scannerRef.current = html5QrCode;

      await html5QrCode.start(
        { facingMode: "user" }, // Try front camera as fallback
        {
          fps: 5,
          qrbox: { width: 300, height: 300 },
        },
        (decodedText) => handleDecoded(decodedText, false),
        () => {},
      );
    } catch (err) {
      console.error("Fallback scanner also failed:", err);
      setError(
        "Unable to access camera. Please check browser permissions and ensure you're using HTTPS (required for camera access).",
      );
      setIsScanning(false);
      scannerRef.current = null;
    }
  };

  useEffect(() => {
    if (isOpen && !isScanning && !scannerRef.current) {
      // Longer delay to ensure dialog is fully rendered and DOM is ready
      const timer = setTimeout(() => {
        const element = document.getElementById(scannerId);
        if (element) {
          startScanner();
        } else {
          console.warn("Scanner element not ready, retrying...");
          setTimeout(() => startScanner(), 200);
        }
      }, 300);

      return () => clearTimeout(timer);
    }

    return () => {
      // Cleanup on unmount or close
      if (!isOpen) {
        stopScanner();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Inline: release the camera when switched off or unmounted. Uses refs only, because the
  // state captured by stopScanner's closure may be stale by the time this runs.
  useEffect(() => {
    if (!inline || !isOpen) return;
    const runs = runRef;
    const scanner = scannerRef;
    return () => {
      runs.current++;
      const s = scanner.current;
      scanner.current = null;
      if (s) void s.stop().then(() => s.clear()).catch(() => {});
    };
  }, [inline, isOpen]);

  const handleClose = async () => {
    await stopScanner();
    setIsOpen(false);
    setError(null);
  };

  if (inline) {
    return (
      <div className="w-full">
        {error ? (
          <div
            role="alert"
            className="flex min-h-[176px] w-full flex-col items-center justify-center gap-3 rounded-2xl border border-border/60 bg-muted/40 p-6 text-center"
          >
            <AlertCircle className="h-6 w-6 text-muted-foreground" aria-hidden />
            <p className="text-sm text-muted-foreground">{error}</p>
            <Button variant="outline" size="sm" onClick={startScanner}>
              Try again
            </Button>
          </div>
        ) : (
          <div className="relative aspect-square w-full overflow-hidden rounded-2xl border border-border/60 bg-muted/40">
            <div
              id={scannerId}
              className="absolute inset-0 [&_video]:h-full! [&_video]:w-full! [&_video]:object-cover"
            />
            {!isLive && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-muted-foreground">
                <Camera className="h-6 w-6 motion-safe:animate-pulse" aria-hidden />
                <p className="text-sm">Starting camera…</p>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <Button
        variant="outline"
        size="icon"
        onClick={() => setIsOpen(true)}
        className="shrink-0 h-8 w-8 touch-manipulation transition-all"
        title="Scan QR code - open camera to scan a session QR code"
      >
        <ScanLine className="h-4 w-4" />
      </Button>

      <Dialog open={isOpen} onOpenChange={handleClose}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Scan QR Code</DialogTitle>
            <DialogDescription>
              Point your camera at a Butterfly Drop session QR code
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col items-center gap-4 py-4">
            {error ? (
              <div className="w-full p-4 bg-destructive/10 border border-destructive/20 rounded-lg">
                <div className="flex items-center gap-2 text-destructive">
                  <AlertCircle className="h-5 w-5" />
                  <p className="text-sm font-medium">{error}</p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={startScanner}
                  className="mt-3 w-full"
                >
                  Try Again
                </Button>
              </div>
            ) : (
              <>
                <div
                  id={scannerId}
                  className="w-full max-w-sm rounded-lg overflow-hidden border-2 border-border"
                  style={{ minHeight: "300px" }}
                />
                {!isScanning && (
                  <p className="text-sm text-muted-foreground text-center">
                    Starting camera...
                  </p>
                )}
              </>
            )}

            <div className="text-xs text-muted-foreground text-center space-y-1">
              <p>💡 Make sure the QR code is clearly visible</p>
              <p>📱 Use the back camera on mobile devices</p>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
