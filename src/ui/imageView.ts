// Zoom/pan math for the preview image viewer. A Viewport maps image pixels to stage CSS
// pixels: screen = image × zoom + (x, y). Pure, no DOM.
import { zoomTo, type Viewport } from "./wheelZoom";

export interface Size {
  width: number;
  height: number;
}

export const VIEW_LIMITS = { min: 0.02, max: 32 } as const;
/** Zoom per wheel notch in the viewer, in percent. */
export const VIEW_WHEEL_STEP = 20;
/** Empty space around a fitted image, in CSS pixels. */
const FIT_PAD = 16;
/** How much of the image stays on the stage when panning, in CSS pixels. */
const KEEP_VISIBLE = 32;

const clampZoom = (z: number) => Math.max(VIEW_LIMITS.min, Math.min(VIEW_LIMITS.max, z));

/** The whole image, centred. */
export function fitView(img: Size, box: Size): Viewport {
  const zoom = clampZoom(Math.min((box.width - 2 * FIT_PAD) / img.width, (box.height - 2 * FIT_PAD) / img.height));
  return centred(img, box, zoom);
}

export function centred(img: Size, box: Size, zoom: number): Viewport {
  return { x: (box.width - img.width * zoom) / 2, y: (box.height - img.height * zoom) / 2, zoom };
}

/** CSS zoom for `scale` image pixels per device pixel (1 = 1:1 on screen). */
export const cssZoom = (scale: number, dpr: number) => scale / (dpr || 1);
/** The other way round, for the zoom readout. */
export const screenScale = (v: Viewport, dpr: number) => v.zoom * (dpr || 1);

/**
 * A preset scale (image pixels per device pixel) around the middle of the stage. An image
 * that fits at that scale is centred; a larger one keeps the part in the middle in view.
 */
export function presetView(v: Viewport, scale: number, img: Size, box: Size, dpr: number): Viewport {
  const zoom = clampZoom(cssZoom(scale, dpr));
  if (img.width * zoom <= box.width && img.height * zoom <= box.height) return centred(img, box, zoom);
  return clampPan(zoomTo(v, zoom, box.width / 2, box.height / 2), img, box);
}

/** Keeps at least a strip of the image on the stage. */
export function clampPan(v: Viewport, img: Size, box: Size): Viewport {
  const w = img.width * v.zoom;
  const h = img.height * v.zoom;
  const kx = Math.min(KEEP_VISIBLE, w);
  const ky = Math.min(KEEP_VISIBLE, h);
  return {
    zoom: v.zoom,
    x: Math.max(kx - w, Math.min(box.width - kx, v.x)),
    y: Math.max(ky - h, Math.min(box.height - ky, v.y)),
  };
}

/** Image pixel under a stage point, or undefined outside the image. */
export function pixelAt(v: Viewport, img: Size, px: number, py: number): { x: number; y: number } | undefined {
  const x = Math.floor((px - v.x) / v.zoom);
  const y = Math.floor((py - v.y) / v.zoom);
  return x >= 0 && y >= 0 && x < img.width && y < img.height ? { x, y } : undefined;
}

/** Smallest side of a thumbnail, so very wide or tall frames stay visible. */
const THUMB_MIN = 8;

/** Thumbnail size with the image's aspect ratio, fitted into `max` (small images are scaled up). */
export function thumbSize(img: Size, max: Size): Size {
  const k = Math.min(max.width / img.width, max.height / img.height);
  return {
    width: Math.max(THUMB_MIN, Math.round(img.width * k)),
    height: Math.max(THUMB_MIN, Math.round(img.height * k)),
  };
}
