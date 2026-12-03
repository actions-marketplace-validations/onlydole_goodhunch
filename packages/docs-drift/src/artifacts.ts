import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { renderFocusCardPng, renderFocusSheet } from "./focus-card.ts";
import { isPng } from "./png.ts";
import { annotatePng, renderSvgOverlay, type OverlayOptions } from "./overlay.ts";
import type { FreshCaptureSource } from "./pipeline.ts";
import type { RgbaImage } from "./png.ts";
import type { VisualDriftResult } from "./visual-drift.ts";

export interface WrittenOverlay {
  readonly imagePath: string;
  readonly svg: string;
  readonly png: string | null;
  /** A copy of the image the docs embed, written with `png` when it is a PNG. */
  readonly before?: string | null;
  /** The deterministic focus card, written with `png` when both images are PNGs. */
  readonly focus?: string | null;
}

/** One screenshot's files in an overlays directory, by bare file name. `manifest.json` lists them. */
export interface ImageManifestEntry {
  readonly imagePath: string;
  readonly doc: string;
  readonly line: number;
  readonly band: VisualDriftResult["decision"]["band"];
  readonly status: VisualDriftResult["status"];
  readonly before: string | null;
  readonly after: string | null;
  readonly focus: string | null;
}

export interface ImageManifest {
  readonly schemaVersion: 1;
  readonly entries: readonly ImageManifestEntry[];
  /** All focus cards stacked in one PNG, for the private-repository fallback. */
  readonly sheet: string | null;
}

export const MANIFEST_FILE = "manifest.json";
export const FOCUS_SHEET_FILE = "docs-drift-focus-cards.png";

export function overlayBaseName(imagePath: string): string {
  return imagePath.replace(/\.[^./]+$/, "").replace(/[^\w.-]+/g, "__");
}

export function writeVisualArtifacts(
  results: readonly VisualDriftResult[],
  fresh: FreshCaptureSource,
  dir: string,
  options: OverlayOptions & {
    readonly png?: boolean;
    readonly prefix?: string;
    readonly log?: (message: string) => void;
    /** The images the docs embed. With `png`, adds a before copy, a focus card, and `manifest.json`. */
    readonly stored?: FreshCaptureSource;
  } = {},
): WrittenOverlay[] {
  const written: WrittenOverlay[] = [];
  const entries: ImageManifestEntry[] = [];
  const cards: RgbaImage[] = [];
  for (const result of results) {
    if (result.status === "unchanged" || result.status === "invalid-image") continue;
    const bytes = fresh(result.imagePath);
    if (bytes === undefined) continue;
    mkdirSync(dir, { recursive: true });
    const base = `${options.prefix ?? ""}${overlayBaseName(result.imagePath)}`;
    const svg = join(dir, `${base}.overlay.svg`);
    try {
      writeFileSync(svg, renderSvgOverlay(bytes, result, options));
    } catch (err) {
      options.log?.(`overlay for ${result.imagePath} skipped (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    let png: string | null = null;
    if (options.png === true && result.deterministic.fresh?.format === "png") {
      try {
        const target = join(dir, `${base}.annotated.png`);
        writeFileSync(target, annotatePng(bytes, result, options));
        png = target;
      } catch (err) {
        options.log?.(`annotated PNG skipped for ${result.imagePath} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    let before: string | null = null;
    let focus: string | null = null;
    const stored = options.png === true ? options.stored?.(result.imagePath) : undefined;
    if (stored !== undefined && isPng(stored)) {
      before = join(dir, `${base}.before.png`);
      writeFileSync(before, stored);
      if (isPng(bytes)) {
        const diff = result.deterministic.pixelDiff;
        const card = renderFocusCardPng(stored, bytes, {
          title: result.imagePath,
          ...(diff !== null && diff.sameDimensions ? { regions: diff.regions, changedRatio: diff.changedRatio } : {}),
        });
        if (card !== null) {
          focus = join(dir, `${base}.focus.png`);
          writeFileSync(focus, card.png);
          cards.push(card.image);
        }
      }
    }
    written.push({ imagePath: result.imagePath, svg, png, ...(options.stored !== undefined ? { before, focus } : {}) });
    entries.push({
      imagePath: result.imagePath,
      doc: result.doc,
      line: result.line,
      band: result.decision.band,
      status: result.status,
      before: before === null ? null : basename(before),
      after: png === null ? null : basename(png),
      focus: focus === null ? null : basename(focus),
    });
  }
  if (options.png === true && options.stored !== undefined && entries.length > 0) {
    const sheet = renderFocusSheet(cards);
    if (sheet !== null) writeFileSync(join(dir, FOCUS_SHEET_FILE), sheet.png);
    const manifest: ImageManifest = { schemaVersion: 1, entries, sheet: sheet === null ? null : FOCUS_SHEET_FILE };
    writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return written;
}
