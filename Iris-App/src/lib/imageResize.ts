// imageResize.ts — Client-side vision image safety helpers (Step 4.0a-2).
// Caps the longest side at VISION_MAX_DIMENSION so 8 GB VRAM GPUs (e.g. RTX 4060)
// never see a vision OOM spike from oversized attachments.

/** Hard cap on the longest side of any image handed to a vision model. */
export const VISION_MAX_DIMENSION = 1568;

/** JPEG quality used when re-encoding downscaled images offscreen. */
export const VISION_JPEG_QUALITY = 0.88;

export interface ResizeDimensions {
  width: number;
  height: number;
  /** True when the source exceeded the cap and was scaled down. */
  resized: boolean;
}

/**
 * Pure dimension calculator: caps the longest side at `maxDimension` while
 * preserving aspect ratio. Never upscales — images smaller than the cap are
 * returned unchanged (resized=false).
 */
export function computeResizeDimensions(
  width: number,
  height: number,
  maxDimension = VISION_MAX_DIMENSION,
): ResizeDimensions {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: Math.max(1, Math.round(width) || 1), height: Math.max(1, Math.round(height) || 1), resized: false };
  }
  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height), resized: false };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

/**
 * Downscale a data URL offscreen (canvas) and re-encode as JPEG at
 * VISION_JPEG_QUALITY before base64 encoding. Falls back to the original
 * data URL when decoding fails or no downscale is needed.
 */
export function resizeImageDataUrl(
  dataUrl: string,
  maxDimension = VISION_MAX_DIMENSION,
): Promise<string> {
  return new Promise((resolve) => {
    if (typeof document === "undefined" || typeof Image === "undefined") {
      resolve(dataUrl);
      return;
    }
    const img = new Image();
    img.onload = () => {
      const dims = computeResizeDimensions(img.naturalWidth || img.width, img.naturalHeight || img.height, maxDimension);
      if (!dims.resized) {
        resolve(dataUrl);
        return;
      }
      try {
        const canvas = document.createElement("canvas");
        canvas.width = dims.width;
        canvas.height = dims.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, dims.width, dims.height);
        resolve(canvas.toDataURL("image/jpeg", VISION_JPEG_QUALITY));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/**
 * Resume-banner dismiss helper: returns the set of tab ids whose paused-task
 * prompt should remain visible after dismissing `dismissedTabId`. Pure so it
 * is unit-testable without React.
 */
export function dismissResumeBanner(
  visibleTabs: number[],
  dismissedTabId: number,
): number[] {
  return visibleTabs.filter((id) => id !== dismissedTabId);
}