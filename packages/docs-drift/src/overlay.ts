import type { BoxCoordinates, DecisionBand } from "@goodhunch/core";
import { toFractionBox, toPixelBox, type DiffRegion, type PixelBox } from "./image-diff.ts";
import { Canvas, decodePng, encodePng, isPng, measureText, type Rgba, type RgbaImage } from "./png.ts";
import { readImageSize, VISUAL_CHECK_LABELS, type VisualDriftResult } from "./visual-drift.ts";

export type OverlayKind = DecisionBand | "pixel-diff";

export interface OverlayBox {
  readonly box: BoxCoordinates;
  readonly label: string;
  readonly kind: OverlayKind;
}

export interface OverlayOptions {
  /** Draw deterministic pixel-diff boxes. Defaults to fallback only when no model check has a box. */
  readonly includePixelDiff?: boolean;
  /** Draw uncertain boxes even when a higher-priority flag box is already present. Default false. */
  readonly includeUncertain?: boolean;
  /** Draw located boxes for checks that routed to `clear`. Default false. */
  readonly includeClear?: boolean;
  readonly caption?: string;
  /** Decoded fresh capture used to snap box edges to UI element boundaries instead of bisecting them. */
  readonly image?: RgbaImage;
}

const RED = "#e5132b";
const REVIEW_AMBER = "#d97706";
const AMBER = "#f59e0b";

interface SimpleRegion {
  readonly box: BoxCoordinates;
  readonly changedPixels: number;
}

function boxArea(box: BoxCoordinates): number {
  return Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
}

function unionBoxes(boxes: readonly BoxCoordinates[]): BoxCoordinates {
  return {
    top: Math.min(...boxes.map((b) => b.top)),
    left: Math.min(...boxes.map((b) => b.left)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
    right: Math.max(...boxes.map((b) => b.right)),
  };
}

function axisGap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.max(a0, b0) - Math.min(a1, b1));
}

function axisOverlapRatio(a0: number, a1: number, b0: number, b1: number): number {
  const overlap = Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  const minSpan = Math.min(a1 - a0, b1 - b0);
  return minSpan > 0 ? overlap / minSpan : 0;
}

/**
 * Merges nearby diff regions that belong to the same control row or stacked text block, such as a
 * button whose unchanged interior splits its shifted left border from its changed label.
 */
export function clusterDiffRegions(regions: readonly SimpleRegion[]): SimpleRegion[] {
  if (regions.length <= 1) return [...regions];
  const clusters: SimpleRegion[] = regions.map((r) => ({ box: r.box, changedPixels: r.changedPixels }));
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length && !merged; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i]!;
        const b = clusters[j]!;
        const gapX = axisGap(a.box.left, a.box.right, b.box.left, b.box.right);
        const gapY = axisGap(a.box.top, a.box.bottom, b.box.top, b.box.bottom);
        const sameRow = axisOverlapRatio(a.box.top, a.box.bottom, b.box.top, b.box.bottom) >= 0.6 && gapX <= 0.025;
        const sameCol = axisOverlapRatio(a.box.left, a.box.right, b.box.left, b.box.right) >= 0.6 && gapY <= 0.02;
        if (sameRow || sameCol) {
          clusters[i] = {
            box: unionBoxes([a.box, b.box]),
            changedPixels: a.changedPixels + b.changedPixels,
          };
          clusters.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return clusters;
}

function clustersStayTogether(a: BoxCoordinates, b: BoxCoordinates): boolean {
  const gapX = axisGap(a.left, a.right, b.left, b.right);
  const gapY = axisGap(a.top, a.bottom, b.top, b.bottom);
  const minW = Math.min(a.right - a.left, b.right - b.left);
  const minH = Math.min(a.bottom - a.top, b.bottom - b.top);
  return gapX <= Math.max(0.05, minW * 1.5) && gapY <= Math.max(0.04, minH * 1.5);
}

function snapBoxToDiffRegions(box: BoxCoordinates, regions: readonly SimpleRegion[]): BoxCoordinates[] {
  if (regions.length === 0) return [box];
  const clustered = clusterDiffRegions(regions);
  const pad = 0.018;
  const intersecting = clustered.filter(
    (r) =>
      r.box.left <= box.right + pad &&
      r.box.right >= box.left - pad &&
      r.box.top <= box.bottom + pad &&
      r.box.bottom >= box.top - pad,
  );
  if (intersecting.length === 0) return [box];
  const maxPx = Math.max(...intersecting.map((r) => r.changedPixels));
  const significant = intersecting.filter((r) => r.changedPixels >= Math.max(120, maxPx * 0.08));
  const chosen = significant.length > 0 ? significant : intersecting;

  // Group regions that belong to one visual block, keeping widely separated elements (such as two
  // faded labels on opposite sides of a card border) as separate tight boxes.
  const visited = new Uint8Array(chosen.length);
  const groups: SimpleRegion[][] = [];
  for (let i = 0; i < chosen.length; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i];
    const group: SimpleRegion[] = [];
    while (queue.length > 0) {
      const idx = queue.pop()!;
      const cur = chosen[idx]!;
      group.push(cur);
      for (let j = 0; j < chosen.length; j++) {
        if (visited[j]) continue;
        if (clustersStayTogether(cur.box, chosen[j]!.box)) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    groups.push(group);
  }

  groups.sort(
    (a, b) =>
      b.reduce((s, r) => s + r.changedPixels, 0) - a.reduce((s, r) => s + r.changedPixels, 0),
  );
  const snapped = groups.slice(0, 4).map((g) => unionBoxes(g.map((r) => r.box)));
  const baseArea = boxArea(box);
  if (snapped.length === 1) {
    const unionArea = boxArea(snapped[0]!);
    if (baseArea > 0 && unionArea > baseArea * 4.0 && unionArea > 0.25) return [box];
  }
  return snapped;
}

const FG_DELTA = 6;
const EXPAND_DELTA = 14;
const INK_DELTA = 16;

function colorDelta(image: RgbaImage, x: number, y: number, bg: readonly [number, number, number]): number {
  const i = (y * image.width + x) * 4;
  return Math.max(
    Math.abs(image.data[i]! - bg[0]),
    Math.abs(image.data[i + 1]! - bg[1]),
    Math.abs(image.data[i + 2]! - bg[2]),
  );
}

/** Finds a uniform local background color around `px`, or null if the surround is textured/varied. */
function localBackground(image: RgbaImage, px: PixelBox): [number, number, number] | null {
  const counts = new Map<number, { count: number; r: number; g: number; b: number }>();
  let total = 0;
  const sample = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const i = (y * image.width + x) * 4;
    const r = image.data[i]!;
    const g = image.data[i + 1]!;
    const b = image.data[i + 2]!;
    const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    const entry = counts.get(key);
    if (entry === undefined) counts.set(key, { count: 1, r, g, b });
    else {
      entry.count += 1;
      entry.r += r;
      entry.g += g;
      entry.b += b;
    }
    total += 1;
  };
  const x0 = Math.max(0, px.x);
  const y0 = Math.max(0, px.y);
  const x1 = Math.min(image.width - 1, px.x + px.width - 1);
  const y1 = Math.min(image.height - 1, px.y + px.height - 1);
  for (const offset of [4, 7, 10]) {
    const stepX = Math.max(1, Math.floor((x1 - x0 + 1) / 32));
    for (let x = x0; x <= x1; x += stepX) {
      sample(x, y0 - offset);
      sample(x, y1 + offset);
    }
    const stepY = Math.max(1, Math.floor((y1 - y0 + 1) / 24));
    for (let y = y0; y <= y1; y += stepY) {
      sample(x0 - offset, y);
      sample(x1 + offset, y);
    }
  }
  if (total === 0) return null;
  let best: { count: number; r: number; g: number; b: number } | null = null;
  for (const entry of counts.values()) {
    if (best === null || entry.count > best.count) best = entry;
  }
  if (best === null || best.count / total < 0.35) return null;
  return [Math.round(best.r / best.count), Math.round(best.g / best.count), Math.round(best.b / best.count)];
}

function rowHasFg(image: RgbaImage, y: number, x0: number, x1: number, bg: readonly [number, number, number], delta = FG_DELTA): boolean {
  if (y < 0 || y >= image.height) return false;
  for (let x = x0; x <= x1; x++) {
    if (colorDelta(image, x, y, bg) > delta) return true;
  }
  return false;
}

function colHasFg(image: RgbaImage, x: number, y0: number, y1: number, bg: readonly [number, number, number], delta = FG_DELTA): boolean {
  if (x < 0 || x >= image.width) return false;
  for (let y = y0; y <= y1; y++) {
    if (colorDelta(image, x, y, bg) > delta) return true;
  }
  return false;
}

/**
 * Refines a pixel box against the decoded fresh capture: trims dead background left behind by a
 * wider/moved old element, and expands any edge that bisects a foreground control or text glyph
 * until it reaches a clean background margin.
 */
export function snapPixelBoxToFresh(px: PixelBox, image: RgbaImage): PixelBox {
  const bg = localBackground(image, px);
  if (bg === null) return px;
  let x0 = Math.max(0, Math.min(image.width - 1, px.x));
  let y0 = Math.max(0, Math.min(image.height - 1, px.y));
  let x1 = Math.max(x0, Math.min(image.width - 1, px.x + px.width - 1));
  let y1 = Math.max(y0, Math.min(image.height - 1, px.y + px.height - 1));

  // Only trim when actual foreground pixels remain inside the box, so a removed element keeps its diff box.
  let fgCount = 0;
  for (let y = y0; y <= y1 && fgCount < 12; y++) {
    for (let x = x0; x <= x1 && fgCount < 12; x++) {
      if (colorDelta(image, x, y, bg) > FG_DELTA) fgCount += 1;
    }
  }
  if (fgCount < 12) return px;

  let tx0 = x0;
  let tx1 = x1;
  let ty0 = y0;
  let ty1 = y1;
  while (tx0 < tx1 && !colHasFg(image, tx0, ty0, ty1, bg)) tx0 += 1;
  while (tx1 > tx0 && !colHasFg(image, tx1, ty0, ty1, bg)) tx1 -= 1;
  while (ty0 < ty1 && !rowHasFg(image, ty0, tx0, tx1, bg)) ty0 += 1;
  while (ty1 > ty0 && !rowHasFg(image, ty1, tx0, tx1, bg)) ty1 -= 1;
  const origW = x1 - x0 + 1;
  const origH = y1 - y0 + 1;
  const trimW = tx1 - tx0 + 1;
  const trimH = ty1 - ty0 + 1;
  if (trimW >= origW * 0.35 && trimH >= origH * 0.35) {
    x0 = tx0;
    x1 = tx1;
    y0 = ty0;
    y1 = ty1;
  }

  const maxExpandX = Math.min(80, Math.round(image.width * 0.12));
  const maxExpandY = Math.min(48, Math.round(image.height * 0.1));

  const expandEdges = () => {
    if (x0 > 0 && colHasFg(image, x0, y0, y1, bg, EXPAND_DELTA) && colHasFg(image, x0 - 1, y0, y1, bg, EXPAND_DELTA)) {
      let cand = x0 - 1;
      let steps = 0;
      while (cand > 0 && steps < maxExpandX && colHasFg(image, cand - 1, y0, y1, bg, EXPAND_DELTA)) {
        cand -= 1;
        steps += 1;
      }
      if (steps < maxExpandX && (cand === 0 || !colHasFg(image, cand - 1, y0, y1, bg, EXPAND_DELTA))) x0 = cand;
    }
    if (x1 < image.width - 1 && colHasFg(image, x1, y0, y1, bg, EXPAND_DELTA) && colHasFg(image, x1 + 1, y0, y1, bg, EXPAND_DELTA)) {
      let cand = x1 + 1;
      let steps = 0;
      while (cand < image.width - 1 && steps < maxExpandX && colHasFg(image, cand + 1, y0, y1, bg, EXPAND_DELTA)) {
        cand += 1;
        steps += 1;
      }
      if (steps < maxExpandX && (cand === image.width - 1 || !colHasFg(image, cand + 1, y0, y1, bg, EXPAND_DELTA))) x1 = cand;
    }
    if (y0 > 0 && rowHasFg(image, y0, x0, x1, bg, EXPAND_DELTA) && rowHasFg(image, y0 - 1, x0, x1, bg, EXPAND_DELTA)) {
      let cand = y0 - 1;
      let steps = 0;
      while (cand > 0 && steps < maxExpandY && rowHasFg(image, cand - 1, x0, x1, bg, EXPAND_DELTA)) {
        cand -= 1;
        steps += 1;
      }
      if (steps < maxExpandY && (cand === 0 || !rowHasFg(image, cand - 1, x0, x1, bg, EXPAND_DELTA))) y0 = cand;
    }
    if (y1 < image.height - 1 && rowHasFg(image, y1, x0, x1, bg, EXPAND_DELTA) && rowHasFg(image, y1 + 1, x0, x1, bg, EXPAND_DELTA)) {
      let cand = y1 + 1;
      let steps = 0;
      while (cand < image.height - 1 && steps < maxExpandY && rowHasFg(image, cand + 1, x0, x1, bg, EXPAND_DELTA)) {
        cand += 1;
        steps += 1;
      }
      if (steps < maxExpandY && (cand === image.height - 1 || !rowHasFg(image, cand + 1, x0, x1, bg, EXPAND_DELTA))) y1 = cand;
    }
  };

  expandEdges();
  expandEdges();

  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** Clusters nearby diff regions and snaps each region to fresh UI element boundaries. */
export function refineDiffRegions(regions: readonly DiffRegion[], fresh: RgbaImage): DiffRegion[] {
  const clustered = clusterDiffRegions(regions);
  return clustered.map((r) => {
    const snapped = snapPixelBoxToFresh(toPixelBox(r.box, fresh.width, fresh.height), fresh);
    return {
      box: toFractionBox(snapped, fresh.width, fresh.height),
      pixelBox: snapped,
      changedPixels: r.changedPixels,
    };
  });
}

function boxesHeavilyOverlap(a: BoxCoordinates, b: BoxCoordinates): boolean {
  const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  const inter = ix * iy;
  if (inter <= 0) return false;
  const areaA = boxArea(a);
  const areaB = boxArea(b);
  const minArea = Math.min(areaA, areaB);
  const union = areaA + areaB - inter;
  return (union > 0 && inter / union >= 0.5) || (minArea > 0 && inter / minArea >= 0.75);
}

export function overlayBoxes(result: VisualDriftResult, options: OverlayOptions = {}): OverlayBox[] {
  const locatedAll = (result.checks ?? [])
    .filter((c) => c.box !== null && (options.includeClear === true || c.decision.band !== "clear"));
  const hasFlags = locatedAll.some((c) => c.decision.band === "flag");
  const filtered =
    hasFlags && options.includeUncertain !== true
      ? locatedAll.filter((c) => c.decision.band !== "uncertain")
      : locatedAll;

  const diffRegions = result.deterministic.pixelDiff?.regions ?? [];
  const snapToImage = (box: BoxCoordinates): BoxCoordinates => {
    if (options.image === undefined) return box;
    const snapped = snapPixelBoxToFresh(toPixelBox(box, options.image.width, options.image.height), options.image);
    return toFractionBox(snapped, options.image.width, options.image.height);
  };

  const expanded = [...filtered]
    .sort((a, b) => b.probability - a.probability)
    .flatMap((check) =>
      snapBoxToDiffRegions(check.box!, diffRegions).map((box) => ({
        check,
        box: snapToImage(box),
      })),
    );
  const kept: typeof expanded = [];
  for (const item of expanded) {
    const duplicate = kept.some((k) => k.check.decision.band === item.check.decision.band && boxesHeavilyOverlap(k.box, item.box));
    if (!duplicate) kept.push(item);
  }
  kept.reverse();

  const out: OverlayBox[] = [];
  const drawPixelDiff = options.includePixelDiff === true || (options.includePixelDiff === undefined && kept.length === 0);
  if (drawPixelDiff) {
    for (const region of diffRegions) {
      out.push({ box: region.box, label: `pixel diff ${region.changedPixels}px`, kind: "pixel-diff" });
    }
  }
  for (const { check, box } of kept) {
    out.push({
      box,
      label: `${VISUAL_CHECK_LABELS[check.key]} p ${check.probability.toFixed(2)}`,
      kind: check.decision.band,
    });
  }
  return out;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Measures the fraction of visually busy foreground pixels inside `rect`, so labels avoid covering text. */
function rectInkRatio(image: RgbaImage, rect: Rect): number {
  const x0 = Math.max(0, Math.floor(rect.x) - 1);
  const y0 = Math.max(0, Math.floor(rect.y) - 1);
  const x1 = Math.min(image.width - 1, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(image.height - 1, Math.ceil(rect.y + rect.height));
  if (x1 <= x0 || y1 <= y0) return 0;
  const counts = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const i = (y * image.width + x) * 4;
      const r = image.data[i]!;
      const g = image.data[i + 1]!;
      const b = image.data[i + 2]!;
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const entry = counts.get(key);
      if (entry === undefined) counts.set(key, { count: 1, r, g, b });
      else {
        entry.count += 1;
        entry.r += r;
        entry.g += g;
        entry.b += b;
      }
    }
  }
  let best: { count: number; r: number; g: number; b: number } | null = null;
  for (const entry of counts.values()) {
    if (best === null || entry.count > best.count) best = entry;
  }
  if (best === null) return 0;
  const bg: [number, number, number] = [
    Math.round(best.r / best.count),
    Math.round(best.g / best.count),
    Math.round(best.b / best.count),
  ];
  let ink = 0;
  let total = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      total += 1;
      if (colorDelta(image, x, y, bg) > INK_DELTA) ink += 1;
    }
  }
  return total > 0 ? ink / total : 0;
}

export type LabelSide = "above-left" | "above-right" | "below-left" | "below-right" | "right" | "left";

export class LabelLayout {
  private readonly placed: Rect[] = [];
  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly image?: RgbaImage,
    private readonly avoidBoxes: readonly Rect[] = [],
  ) {}

  place(px: PixelBox, labelWidth: number, labelHeight: number): { x: number; y: number; side: LabelSide } {
    const edge = this.width >= labelWidth + 8 ? 4 : 0;
    const maxX = Math.max(0, this.width - labelWidth - edge);
    const maxY = Math.max(0, this.height - labelHeight);
    const clampX = (x: number) => Math.max(edge, Math.min(x, maxX));
    const clampY = (y: number) => Math.max(2, Math.min(y, Math.max(2, maxY - 2)));
    const gap = 4;

    if (this.image !== undefined) {
      const rightSide = px.x + px.width / 2 > this.width * 0.55;
      const xLeft = clampX(px.x);
      const xRight = clampX(px.x + px.width - labelWidth);
      const yAbove = px.y - labelHeight - gap;
      const yBelow = px.y + px.height + gap;
      const yMid = clampY(Math.round(px.y + (px.height - labelHeight) / 2));
      const candidates: { x: number; y: number; side: LabelSide; bias: number }[] = [
        { x: rightSide ? xRight : xLeft, y: yAbove, side: rightSide ? "above-right" : "above-left", bias: 0 },
        { x: rightSide ? xLeft : xRight, y: yAbove, side: rightSide ? "above-left" : "above-right", bias: 4 },
        { x: rightSide ? xRight : xLeft, y: yBelow, side: rightSide ? "below-right" : "below-left", bias: 8 },
        { x: rightSide ? xLeft : xRight, y: yBelow, side: rightSide ? "below-left" : "below-right", bias: 12 },
        { x: px.x + px.width + gap + 2, y: yMid, side: "right", bias: 16 },
        { x: px.x - labelWidth - gap - 2, y: yMid, side: "left", bias: 20 },
      ];
      let best: { rect: Rect; side: LabelSide } | null = null;
      let bestScore = Infinity;
      for (const c of candidates) {
        if (c.x < edge || c.x + labelWidth > this.width - edge || c.y < 2 || c.y + labelHeight > this.height - 2) continue;
        const rect: Rect = { x: c.x, y: c.y, width: labelWidth, height: labelHeight };
        let score = c.bias;
        for (const p of this.placed) if (overlaps(p, rect)) score += 10_000;
        for (const b of this.avoidBoxes) if (overlaps(b, rect)) score += 5_000;
        score += Math.round(rectInkRatio(this.image, rect) * 3_000);
        if (score < bestScore) {
          bestScore = score;
          best = { rect, side: c.side };
        }
      }
      if (best !== null && bestScore < 10_000) {
        this.placed.push(best.rect);
        return { x: best.rect.x, y: best.rect.y, side: best.side };
      }
    }

    const x = clampX(px.x);
    const above = px.y - labelHeight - 3;
    const below = px.y + px.height + 3;
    const preferred = above >= 0 ? above : below <= maxY ? below : Math.min(px.y + 3, maxY);
    let y = Math.min(preferred, maxY);
    const fits = (candY: number): boolean =>
      candY >= 0 && candY <= maxY && !this.placed.some((p) => overlaps(p, { x, y: candY, width: labelWidth, height: labelHeight }));
    if (!fits(y)) {
      let found: number | null = null;
      for (let step = 1; step < 32; step++) {
        const up = preferred - step * (labelHeight + 3);
        if (up < 0) break;
        if (fits(up)) {
          found = up;
          break;
        }
      }
      if (found === null) {
        for (let step = 1; step < 64; step++) {
          const down = preferred + step * (labelHeight + 3);
          if (down > maxY) break;
          if (fits(down)) {
            found = down;
            break;
          }
        }
      }
      if (found === null) {
        const candidates = new Set<number>([0, maxY]);
        for (const p of this.placed) {
          candidates.add(p.y + p.height + 3);
          candidates.add(p.y - labelHeight - 3);
          candidates.add(p.y + p.height);
          candidates.add(p.y - labelHeight);
        }
        const nearest = [...candidates].filter(fits).sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || a - b);
        found = nearest[0] ?? null;
      }
      y = found ?? maxY;
    }
    this.placed.push({ x, y, width: labelWidth, height: labelHeight });
    return { x, y, side: y <= px.y ? "above-left" : "below-left" };
  }
}

function padBox(px: PixelBox, pad: number, width: number, height: number, image?: RgbaImage): PixelBox {
  if (image === undefined || pad <= 3) {
    const x = Math.max(0, px.x - pad);
    const y = Math.max(0, px.y - pad);
    return {
      x,
      y,
      width: Math.min(width, px.x + px.width + pad) - x,
      height: Math.min(height, px.y + px.height + pad) - y,
    };
  }
  const bg = localBackground(image, px);
  const x0 = px.x;
  const y0 = px.y;
  const x1 = px.x + px.width - 1;
  const y1 = px.y + px.height - 1;
  const minPad = Math.min(2, pad);
  let padL = minPad;
  let padR = minPad;
  let padT = minPad;
  let padB = minPad;
  if (bg === null) {
    padL = padR = padT = padB = pad;
  } else {
    for (let p = minPad + 1; p <= pad; p++) {
      if (x0 - p - 1 >= 0 && !colHasFg(image, x0 - p - 1, y0, y1, bg)) padL = p;
      else break;
    }
    for (let p = minPad + 1; p <= pad; p++) {
      if (x1 + p + 1 < width && !colHasFg(image, x1 + p + 1, y0, y1, bg)) padR = p;
      else break;
    }
    for (let p = minPad + 1; p <= pad; p++) {
      if (y0 - p - 1 >= 0 && !rowHasFg(image, y0 - p - 1, x0, x1, bg)) padT = p;
      else break;
    }
    for (let p = minPad + 1; p <= pad; p++) {
      if (y1 + p + 1 < height && !rowHasFg(image, y1 + p + 1, x0, x1, bg)) padB = p;
      else break;
    }
  }
  const left = Math.max(0, x0 - padL);
  const top = Math.max(0, y0 - padT);
  const right = Math.min(width - 1, x1 + padR);
  const bottom = Math.min(height - 1, y1 + padB);
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

function drawPadFor(width: number, kind: OverlayKind): number {
  if (kind === "pixel-diff") return 1;
  return width >= 600 ? 5 : 3;
}

function tryDecodePng(bytes: Uint8Array): RgbaImage | undefined {
  if (!isPng(bytes)) return undefined;
  try {
    return decodePng(bytes);
  } catch {
    return undefined;
  }
}

export function renderSvgOverlay(fresh: Uint8Array, result: VisualDriftResult, options: OverlayOptions = {}): string {
  const size = readImageSize(fresh);
  if (size === null) throw new Error("Overlay needs a PNG or JPEG fresh capture");
  const { width, height } = size;
  const decoded = options.image ?? tryDecodePng(fresh);
  const items = overlayBoxes(result, { ...options, ...(decoded !== undefined ? { image: decoded } : {}) });
  const drawnBoxes = items.map((item) => ({
    item,
    px: padBox(toPixelBox(item.box, width, height), drawPadFor(width, item.kind), width, height, decoded),
  }));
  const footer = 30;
  const mime = size.format === "png" ? "image/png" : "image/jpeg";
  const dataUri = `data:${mime};base64,${Buffer.from(fresh).toString("base64")}`;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height + footer}" viewBox="0 0 ${width} ${height + footer}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">`,
    `<title>${escapeXml(`docs-drift overlay for ${result.imagePath}`)}</title>`,
    `<image href="${dataUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none"/>`,
  ];
  const layout = new LabelLayout(
    width,
    height,
    decoded,
    drawnBoxes.map((b) => b.px),
  );
  for (const { item, px } of drawnBoxes) {
    const color = item.kind === "pixel-diff" ? AMBER : item.kind === "uncertain" ? REVIEW_AMBER : RED;
    const stroke = item.kind === "pixel-diff" ? 1.5 : 2;
    const dash = item.kind === "pixel-diff" ? ` stroke-dasharray="3 3"` : item.kind === "uncertain" ? ` stroke-dasharray="6 4"` : "";
    parts.push(
      `<rect x="${px.x}" y="${px.y}" width="${px.width}" height="${px.height}" fill="none" stroke="${color}" stroke-width="${stroke}"${dash} shape-rendering="crispEdges"/>`,
    );
    if (item.kind === "pixel-diff") continue;
    const text = `${item.kind.toUpperCase()} ${item.label}`;
    const labelWidth = Math.ceil(text.length * 7.3) + 10;
    const pos = layout.place(px, labelWidth, 18);
    parts.push(
      `<rect x="${pos.x}" y="${pos.y}" width="${labelWidth}" height="18" fill="${color}" shape-rendering="crispEdges"/>`,
      `<text x="${pos.x + 5}" y="${pos.y + 13}" font-size="12" font-weight="700" fill="#ffffff">${escapeXml(text)}</text>`,
    );
  }
  const summary =
    result.status === "failed"
      ? `${result.imagePath}  FAILED OPEN`
      : result.probability === null
        ? `${result.imagePath}  ${result.decision.band.toUpperCase()}  ${result.status}`
        : `${result.imagePath}  ${result.decision.band.toUpperCase()}  p ${result.probability.toFixed(2)}`;
  const caption = options.caption === undefined ? summary : `${summary}  ${options.caption}`;
  parts.push(
    `<rect x="0" y="${height}" width="${width}" height="${footer}" fill="#111827"/>`,
    `<text x="8" y="${height + 19}" font-size="12" fill="#f9fafb">${escapeXml(caption)}</text>`,
    "</svg>",
  );
  return `${parts.join("\n")}\n`;
}

function dashedRect(canvas: Canvas, px: PixelBox, color: Rgba, thickness: number, dash: number, gap: number): void {
  const step = dash + gap;
  for (let x = px.x; x < px.x + px.width; x += step) {
    const w = Math.min(dash, px.x + px.width - x);
    canvas.fillRect(x, px.y, w, thickness, color);
    canvas.fillRect(x, px.y + px.height - thickness, w, thickness, color);
  }
  for (let y = px.y; y < px.y + px.height; y += step) {
    const h = Math.min(dash, px.y + px.height - y);
    canvas.fillRect(px.x, y, thickness, h, color);
    canvas.fillRect(px.x + px.width - thickness, y, thickness, h, color);
  }
}

export function annotatePng(fresh: Uint8Array, result: VisualDriftResult, options: OverlayOptions = {}): Uint8Array {
  const decoded = decodePng(fresh);
  const canvas = Canvas.from(decoded);
  const red: Rgba = [0xe5, 0x13, 0x2b, 255];
  const reviewAmber: Rgba = [0xd9, 0x77, 0x06, 255];
  const amber: Rgba = [0xf5, 0x9e, 0x0b, 255];
  const white: Rgba = [255, 255, 255, 255];
  const items = overlayBoxes(result, { ...options, image: decoded });
  const drawnBoxes = items.map((item) => ({
    item,
    px: padBox(toPixelBox(item.box, canvas.width, canvas.height), drawPadFor(canvas.width, item.kind), canvas.width, canvas.height, decoded),
  }));
  const layout = new LabelLayout(
    canvas.width,
    canvas.height,
    decoded,
    drawnBoxes.map((b) => b.px),
  );
  for (const { item, px } of drawnBoxes) {
    if (item.kind === "pixel-diff") {
      dashedRect(canvas, px, amber, 1, 3, 3);
      continue;
    }
    const color = item.kind === "uncertain" ? reviewAmber : red;
    if (item.kind === "uncertain") dashedRect(canvas, px, color, 2, 6, 4);
    else canvas.strokeRect(px.x, px.y, px.width, px.height, color, 2);
    const text = `${item.kind} ${item.label}`;
    const scale = 1;
    const labelWidth = measureText(text, scale) + 8;
    const labelHeight = 7 * scale + 6;
    const pos = layout.place(px, labelWidth, labelHeight);
    canvas.fillRect(pos.x, pos.y, labelWidth, labelHeight, color);
    canvas.drawText(pos.x + 4, pos.y + 3, text, white, scale);
  }
  return encodePng(canvas);
}
