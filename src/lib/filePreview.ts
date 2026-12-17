/**
 * MIME-type guards for file-preview routing. Living in a separate file (not
 * co-located with FilePreview.tsx) keeps the component file "only exports
 * components" so React Fast Refresh works without a full reload on every save.
 */

export function isPreviewableImage(type: string): boolean {
  return (
    type.startsWith("image/") &&
    // Exclude formats browsers can't display inline.
    type !== "image/heic" &&
    type !== "image/heif" &&
    type !== "image/raw"
  );
}

export function isPreviewableVideo(type: string): boolean {
  return type.startsWith("video/");
}

export function isPreviewableAudio(type: string): boolean {
  return type.startsWith("audio/");
}

export function isPreviewableText(type: string): boolean {
  return (
    type.startsWith("text/") ||
    type === "application/json" ||
    type === "application/xml"
  );
}

export function isPreviewablePdf(type: string): boolean {
  return type === "application/pdf";
}

export function hasPreview(type: string): boolean {
  return (
    isPreviewableImage(type) ||
    isPreviewableVideo(type) ||
    isPreviewableAudio(type) ||
    isPreviewableText(type) ||
    isPreviewablePdf(type)
  );
}
