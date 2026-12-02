import { createHash } from "node:crypto";
import type { BoxCoordinates } from "@typesafe-ai/sdk";
import type { RgbaImage } from "./png.ts";

export interface PixelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DiffRegion {
  /** Edges as fractions of the fresh image, matching the `box` answer format. */
  readonly box: BoxCoordinates;
  readonly pixelBox: PixelBox;
  readonly changedPixels: number;
}

export interface PixelDiff {
  readonly sameDimensions: boolean;
  readonly changedPixels: number;
  readonly changedRatio: number;
  readonly regions: readonly DiffRegion[];
}

export interface PixelDiffOptions {
  /** Per-channel difference a pixel must exceed to count as changed. Absorbs antialiasing noise. */
  readonly tolerance?: number;
  readonly cellSize?: number;
  /** Cells within this many cells of each other join one region. */
  readonly mergeDistance?: number;
  readonly maxRegions?: number;
}

export function toFractionBox(box: PixelBox, width: number, height: number): BoxCoordinates {
  return {
    top: box.y / height,
    bottom: (box.y + box.height) / height,
    left: box.x / width,
    right: (box.x + box.width) / width,
  };
}

export function toPixelBox(box: BoxCoordinates, width: number, height: number): PixelBox {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const left = clamp(Math.min(box.left, box.right));
  const right = clamp(Math.max(box.left, box.right));
  const top = clamp(Math.min(box.top, box.bottom));
  const bottom = clamp(Math.max(box.top, box.bottom));
  const x = Math.round(left * width);
  const y = Math.round(top * height);
  return {
    x,
    y,
    width: Math.max(1, Math.round(right * width) - x),
    height: Math.max(1, Math.round(bottom * height) - y),
  };
}

export function diffImages(stored: RgbaImage, fresh: RgbaImage, options: PixelDiffOptions = {}): PixelDiff {
  const tolerance = options.tolerance ?? 24;
  const cell = options.cellSize ?? 8;
  const mergeDistance = options.mergeDistance ?? 1;
  const maxRegions = options.maxRegions ?? 8;

  if (stored.width !== fresh.width || stored.height !== fresh.height) {
    const pixelBox = { x: 0, y: 0, width: fresh.width, height: fresh.height };
    return {
      sameDimensions: false,
      changedPixels: fresh.width * fresh.height,
      changedRatio: 1,
      regions: [
        {
          box: toFractionBox(pixelBox, fresh.width, fresh.height),
          pixelBox,
          changedPixels: fresh.width * fresh.height,
        },
      ],
    };
  }

  const { width, height } = fresh;
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const cellCount = new Uint32Array(cols * rows);
  const cellMinX = new Int32Array(cols * rows).fill(width);
  const cellMinY = new Int32Array(cols * rows).fill(height);
  const cellMaxX = new Int32Array(cols * rows).fill(-1);
  const cellMaxY = new Int32Array(cols * rows).fill(-1);
  let changedPixels = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let delta = 0;
      for (let c = 0; c < 4; c++) {
        delta = Math.max(delta, Math.abs(stored.data[i + c]! - fresh.data[i + c]!));
      }
      if (delta <= tolerance) continue;
      changedPixels += 1;
      const ci = Math.floor(y / cell) * cols + Math.floor(x / cell);
      cellCount[ci] = cellCount[ci]! + 1;
      cellMinX[ci] = Math.min(cellMinX[ci]!, x);
      cellMinY[ci] = Math.min(cellMinY[ci]!, y);
      cellMaxX[ci] = Math.max(cellMaxX[ci]!, x);
      cellMaxY[ci] = Math.max(cellMaxY[ci]!, y);
    }
  }

  const visited = new Uint8Array(cols * rows);
  const regions: DiffRegion[] = [];
  for (let start = 0; start < cols * rows; start++) {
    if (cellCount[start] === 0 || visited[start]) continue;
    const stack = [start];
    visited[start] = 1;
    let count = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    while (stack.length > 0) {
      const ci = stack.pop()!;
      count += cellCount[ci]!;
      minX = Math.min(minX, cellMinX[ci]!);
      minY = Math.min(minY, cellMinY[ci]!);
      maxX = Math.max(maxX, cellMaxX[ci]!);
      maxY = Math.max(maxY, cellMaxY[ci]!);
      const cx = ci % cols;
      const cy = Math.floor(ci / cols);
      for (let dy = -mergeDistance; dy <= mergeDistance; dy++) {
        for (let dx = -mergeDistance; dx <= mergeDistance; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const ni = ny * cols + nx;
          if (visited[ni] || cellCount[ni] === 0) continue;
          visited[ni] = 1;
          stack.push(ni);
        }
      }
    }
    const pixelBox = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
    regions.push({ box: toFractionBox(pixelBox, width, height), pixelBox, changedPixels: count });
  }

  regions.sort((a, b) => b.changedPixels - a.changedPixels || a.pixelBox.y - b.pixelBox.y || a.pixelBox.x - b.pixelBox.x);
  return {
    sameDimensions: true,
    changedPixels,
    changedRatio: changedPixels / (width * height),
    regions: regions.slice(0, maxRegions),
  };
}

export interface RegionStats {
  /** Pixels whose luminance differs from the region's median by more than the ink threshold. */
  readonly inkPixels: number;
  readonly lumLow: number;
  readonly lumHigh: number;
  readonly lumRange: number;
}

function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function regionStats(img: RgbaImage, box: PixelBox, inkThreshold = 40): RegionStats {
  const values: number[] = [];
  const x1 = Math.min(img.width, box.x + box.width);
  const y1 = Math.min(img.height, box.y + box.height);
  for (let y = Math.max(0, box.y); y < y1; y++) {
    for (let x = Math.max(0, box.x); x < x1; x++) {
      const i = (y * img.width + x) * 4;
      values.push(luminance(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!));
    }
  }
  if (values.length === 0) {
    return { inkPixels: 0, lumLow: 0, lumHigh: 0, lumRange: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const lumLow = sorted[Math.floor(sorted.length * 0.02)]!;
  const lumHigh = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))]!;
  let inkPixels = 0;
  for (const v of values) {
    if (Math.abs(v - median) > inkThreshold) inkPixels += 1;
  }
  return { inkPixels, lumLow, lumHigh, lumRange: lumHigh - lumLow };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
