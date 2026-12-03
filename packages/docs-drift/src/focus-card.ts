import { diffImages, type DiffRegion, type PixelBox } from "./image-diff.ts";
import { LabelLayout, refineDiffRegions } from "./overlay.ts";
import { Canvas, decodePng, encodePng, measureText, type RgbaImage } from "./png.ts";

/**
 * A focus card is a deterministic zoom on what changed in one screenshot. It crops the docs image
 * and the fresh capture to the union of the pixel-diff regions, magnifies the crop, puts the two
 * side by side, and boxes and numbers each region on the fresh side. Plain code draws all of it,
 * so the same pair always gives the same bytes.
 */

export interface FocusCardOptions {
  /** Drawn at the top in the built-in bitmap font. */
  readonly title: string;
  /** Regions to box. Defaults to a fresh pixel diff of the pair. */
  readonly regions?: readonly DiffRegion[];
  /** Changed-pixel share for the caption. Defaults to the fresh diff's, and is left out when regions are given without it. */
  readonly changedRatio?: number;
  /** Widest a magnified panel may be. */
  readonly panelWidth?: number;
  /** Tallest a magnified panel may be. */
  readonly panelHeight?: number;
}

export interface FocusCard {
  readonly png: Uint8Array;
  readonly image: RgbaImage;
  readonly width: number;
  readonly height: number;
  readonly crop: PixelBox;
  readonly scale: number;
  readonly regions: number;
  readonly sameDimensions: boolean;
}

const PAD = 24;
const MAX_ZOOM = 2.5;
const MIN_ZOOM = 0.25;
const GUTTER = 24;
const HEADER = 44;
const LABEL = 28;
const FOOTER = 30;
const BOX = "#cf222e";
const INK = "#1f2328";
const MUTED = "#59636e";
const FRAME = "#d1d9e0";

function unionCrop(regions: readonly DiffRegion[], width: number, height: number): PixelBox {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of regions) {
    x0 = Math.min(x0, r.pixelBox.x);
    y0 = Math.min(y0, r.pixelBox.y);
    x1 = Math.max(x1, r.pixelBox.x + r.pixelBox.width);
    y1 = Math.max(y1, r.pixelBox.y + r.pixelBox.height);
  }
  x0 = Math.max(0, x0 - PAD);
  y0 = Math.max(0, y0 - PAD);
  x1 = Math.min(width, x1 + PAD);
  y1 = Math.min(height, y1 + PAD);
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

function zoomFor(crop: PixelBox, panelWidth: number, panelHeight: number): number {
  const fit = Math.min(panelWidth / crop.width, panelHeight / crop.height);
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, fit));
}

/** Nearest-neighbor copy of `crop` from `src`, scaled by `scale`, onto the canvas at (dx, dy). */
function blit(canvas: Canvas, src: RgbaImage, crop: PixelBox, scale: number, dx: number, dy: number): { w: number; h: number } {
  const w = Math.max(1, Math.round(crop.width * scale));
  const h = Math.max(1, Math.round(crop.height * scale));
  for (let y = 0; y < h; y++) {
    const sy = Math.min(src.height - 1, crop.y + Math.min(crop.height - 1, Math.floor(y / scale)));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(src.width - 1, crop.x + Math.min(crop.width - 1, Math.floor(x / scale)));
      const i = (sy * src.width + sx) * 4;
      canvas.setPixel(dx + x, dy + y, [src.data[i]!, src.data[i + 1]!, src.data[i + 2]!, 255]);
    }
  }
  return { w, h };
}

/**
 * Builds a focus card for a decoded pair. Returns null when nothing changed. When the two images
 * differ in size, each side shows its whole image, because no crop lines up across them.
 */
export function renderFocusCard(stored: RgbaImage, fresh: RgbaImage, options: FocusCardOptions): FocusCard | null {
  const diff = options.regions === undefined ? diffImages(stored, fresh) : null;
  const rawRegions = options.regions ?? diff!.regions;
  if (rawRegions.length === 0) return null;
  const sameDimensions = stored.width === fresh.width && stored.height === fresh.height;
  const regions = sameDimensions ? refineDiffRegions(rawRegions, fresh) : rawRegions;
  const panelWidth = options.panelWidth ?? 640;
  const panelHeight = options.panelHeight ?? 720;

  const freshCrop = sameDimensions ? unionCrop(regions, fresh.width, fresh.height) : { x: 0, y: 0, width: fresh.width, height: fresh.height };
  const storedCrop = sameDimensions ? freshCrop : { x: 0, y: 0, width: stored.width, height: stored.height };
  const freshScale = zoomFor(freshCrop, panelWidth, panelHeight);
  const storedScale = sameDimensions ? freshScale : zoomFor(storedCrop, panelWidth, panelHeight);
  const lw = Math.round(storedCrop.width * storedScale);
  const lh = Math.round(storedCrop.height * storedScale);
  const rw = Math.round(freshCrop.width * freshScale);
  const rh = Math.round(freshCrop.height * freshScale);
  const ratio = options.changedRatio ?? diff?.changedRatio;
  const caption = sameDimensions
    ? `${regions.length} changed region${regions.length === 1 ? "" : "s"}  ${ratio === undefined ? "" : `${(ratio * 100).toFixed(2)}% of pixels  `}${freshScale.toFixed(1)}x zoom  crop ${freshCrop.x},${freshCrop.y} ${freshCrop.width}x${freshCrop.height}`
    : `size changed  ${stored.width}x${stored.height} to ${fresh.width}x${fresh.height}`;

  const width = Math.max(GUTTER * 3 + Math.max(1, lw) + Math.max(1, rw), GUTTER * 2 + measureText(caption, 2));
  const height = HEADER + LABEL + Math.max(lh, rh) + FOOTER + GUTTER;
  const canvas = new Canvas(width, height, "#ffffff");
  const top = HEADER + LABEL;
  const lx = GUTTER;
  const rx = GUTTER * 2 + lw;
  canvas.drawText(GUTTER, 16, options.title, INK, 2, { right: width - GUTTER });
  canvas.drawText(lx, HEADER + 6, "Docs today", MUTED, 2);
  canvas.drawText(rx, HEADER + 6, "This pull request", MUTED, 2);
  blit(canvas, stored, storedCrop, storedScale, lx, top);
  blit(canvas, fresh, freshCrop, freshScale, rx, top);
  canvas.strokeRect(lx - 1, top - 1, lw + 2, lh + 2, FRAME, 1);
  canvas.strokeRect(rx - 1, top - 1, rw + 2, rh + 2, FRAME, 1);
  if (sameDimensions) {
    const drawnBoxes = regions.map((r) => {
      const bx = Math.round((r.pixelBox.x - freshCrop.x) * freshScale);
      const by = Math.round((r.pixelBox.y - freshCrop.y) * freshScale);
      const bw = Math.round(r.pixelBox.width * freshScale);
      const bh = Math.round(r.pixelBox.height * freshScale);
      return { x: Math.max(0, bx - 3), y: Math.max(0, by - 3), width: bw + 6, height: bh + 6 };
    });
    const panelImg = new Canvas(Math.max(1, rw), Math.max(1, rh), "#ffffff");
    blit(panelImg, fresh, freshCrop, freshScale, 0, 0);
    const layout = new LabelLayout(panelImg.width, panelImg.height, panelImg, drawnBoxes);
    drawnBoxes.forEach((box, n) => {
      canvas.strokeRect(rx + box.x, top + box.y, box.width, box.height, BOX, 3);
      const label = String(n + 1);
      const tagW = measureText(label, 2) + 10;
      const pos = layout.place(box, tagW, 18);
      canvas.fillRect(rx + pos.x, top + pos.y, tagW, 18, BOX);
      canvas.drawText(rx + pos.x + 5, top + pos.y + 4, label, "#ffffff", 2);
    });
  }
  canvas.drawText(GUTTER, height - GUTTER - 8, caption, MUTED, 2);
  return { png: encodePng(canvas), image: canvas, width, height, crop: freshCrop, scale: freshScale, regions: regions.length, sameDimensions };
}

/** `renderFocusCard` on PNG bytes. Returns null for anything that isn't a decodable PNG pair. */
export function renderFocusCardPng(stored: Uint8Array, fresh: Uint8Array, options: FocusCardOptions): FocusCard | null {
  let a: RgbaImage;
  let b: RgbaImage;
  try {
    a = decodePng(stored);
    b = decodePng(fresh);
  } catch {
    return null;
  }
  return renderFocusCard(a, b, options);
}

/** Most pixels a focus sheet may hold, so stacking many cards can't build a huge image. */
export const MAX_SHEET_PIXELS = 24_000_000;

/**
 * Stacks focus cards into one PNG, top to bottom, for the private-repository fallback. That
 * fallback uploads one unzipped file, so every card has to fit in it. Cards past the pixel budget
 * are left out, and the count says how many made it.
 */
export function renderFocusSheet(cards: readonly RgbaImage[]): { png: Uint8Array; cards: number } | null {
  const kept: RgbaImage[] = [];
  let width = 0;
  let height = 0;
  for (const card of cards) {
    const w = Math.max(width, card.width);
    const h = height + card.height + (kept.length > 0 ? 2 : 0);
    if (w * h > MAX_SHEET_PIXELS) break;
    kept.push(card);
    width = w;
    height = h;
  }
  if (kept.length === 0) return null;
  const sheet = new Canvas(width, height, "#ffffff");
  let y = 0;
  for (const [i, card] of kept.entries()) {
    if (i > 0) {
      sheet.fillRect(0, y, width, 2, FRAME);
      y += 2;
    }
    for (let row = 0; row < card.height; row++) {
      sheet.data.set(card.data.subarray(row * card.width * 4, (row + 1) * card.width * 4), ((y + row) * width) * 4);
    }
    y += card.height;
  }
  return { png: encodePng(sheet), cards: kept.length };
}
