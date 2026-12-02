import type { BoxCoordinates, DecisionBand } from "@jev-oss/core";
import { toPixelBox, type PixelBox } from "./image-diff.ts";
import { Canvas, decodePng, encodePng, measureText, type Rgba } from "./png.ts";
import { readImageSize, VISUAL_CHECK_LABELS, type VisualDriftResult } from "./visual-drift.ts";

export type OverlayKind = DecisionBand | "pixel-diff";

export interface OverlayBox {
  readonly box: BoxCoordinates;
  readonly label: string;
  readonly kind: OverlayKind;
}

export interface OverlayOptions {
  /** Draw the deterministic pixel-diff regions as thin amber boxes. Default true. */
  readonly includePixelDiff?: boolean;
  /** Draw located boxes for checks that routed to `clear`. Default false. */
  readonly includeClear?: boolean;
  readonly caption?: string;
}

const RED = "#e5132b";
const REVIEW_AMBER = "#d97706";
const AMBER = "#f59e0b";

export function overlayBoxes(result: VisualDriftResult, options: OverlayOptions = {}): OverlayBox[] {
  const out: OverlayBox[] = [];
  if (options.includePixelDiff !== false) {
    for (const region of result.deterministic.pixelDiff?.regions ?? []) {
      out.push({ box: region.box, label: `pixel diff ${region.changedPixels}px`, kind: "pixel-diff" });
    }
  }
  const located = (result.checks ?? [])
    .filter((c) => c.box !== null && (options.includeClear === true || c.decision.band !== "clear"))
    .sort((a, b) => a.probability - b.probability);
  for (const check of located) {
    const confidence = check.boxConfidence === null ? "" : ` box ${check.boxConfidence.toFixed(2)}`;
    out.push({
      box: check.box!,
      label: `${VISUAL_CHECK_LABELS[check.key]} p ${check.probability.toFixed(2)}${confidence}`,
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

export class LabelLayout {
  private readonly placed: Rect[] = [];
  constructor(private readonly width: number, private readonly height: number) {}

  place(px: PixelBox, labelWidth: number, labelHeight: number): { x: number; y: number } {
    const x = Math.max(0, Math.min(px.x, Math.max(0, this.width - labelWidth)));
    const preferred = px.y - labelHeight - 3 >= 0 ? px.y - labelHeight - 3 : px.y + 3;
    const maxY = Math.max(0, this.height - labelHeight);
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
    return { x, y };
  }
}

function padBox(px: PixelBox, pad: number, width: number, height: number): PixelBox {
  const x = Math.max(0, px.x - pad);
  const y = Math.max(0, px.y - pad);
  return {
    x,
    y,
    width: Math.min(width, px.x + px.width + pad) - x,
    height: Math.min(height, px.y + px.height + pad) - y,
  };
}

const DRAW_PAD = 3;

export function renderSvgOverlay(fresh: Uint8Array, result: VisualDriftResult, options: OverlayOptions = {}): string {
  const size = readImageSize(fresh);
  if (size === null) throw new Error("Overlay needs a PNG or JPEG fresh capture");
  const { width, height } = size;
  const footer = 30;
  const mime = size.format === "png" ? "image/png" : "image/jpeg";
  const dataUri = `data:${mime};base64,${Buffer.from(fresh).toString("base64")}`;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height + footer}" viewBox="0 0 ${width} ${height + footer}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">`,
    `<title>${escapeXml(`docs-drift overlay for ${result.imagePath}`)}</title>`,
    `<image href="${dataUri}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none"/>`,
  ];
  const layout = new LabelLayout(width, height);
  for (const item of overlayBoxes(result, options)) {
    const px = padBox(toPixelBox(item.box, width, height), item.kind === "pixel-diff" ? 1 : DRAW_PAD, width, height);
    const color = item.kind === "pixel-diff" ? AMBER : item.kind === "uncertain" ? REVIEW_AMBER : RED;
    const stroke = item.kind === "pixel-diff" ? 1.5 : 3;
    const dash = item.kind === "pixel-diff" ? ` stroke-dasharray="3 3"` : item.kind === "uncertain" ? ` stroke-dasharray="8 4"` : "";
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
    result.probability === null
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
  const canvas = Canvas.from(decodePng(fresh));
  const red: Rgba = [0xe5, 0x13, 0x2b, 255];
  const reviewAmber: Rgba = [0xd9, 0x77, 0x06, 255];
  const amber: Rgba = [0xf5, 0x9e, 0x0b, 255];
  const white: Rgba = [255, 255, 255, 255];
  const layout = new LabelLayout(canvas.width, canvas.height);
  for (const item of overlayBoxes(result, options)) {
    const px = padBox(
      toPixelBox(item.box, canvas.width, canvas.height),
      item.kind === "pixel-diff" ? 1 : DRAW_PAD,
      canvas.width,
      canvas.height,
    );
    if (item.kind === "pixel-diff") {
      dashedRect(canvas, px, amber, 1, 3, 3);
      continue;
    }
    const color = item.kind === "uncertain" ? reviewAmber : red;
    if (item.kind === "uncertain") dashedRect(canvas, px, color, 3, 8, 4);
    else canvas.strokeRect(px.x, px.y, px.width, px.height, color, 3);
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
