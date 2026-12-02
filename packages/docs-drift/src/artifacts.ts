import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { annotatePng, renderSvgOverlay, type OverlayOptions } from "./overlay.ts";
import type { FreshCaptureSource } from "./pipeline.ts";
import type { VisualDriftResult } from "./visual-drift.ts";

export interface WrittenOverlay {
  readonly imagePath: string;
  readonly svg: string;
  readonly png: string | null;
}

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
  } = {},
): WrittenOverlay[] {
  const written: WrittenOverlay[] = [];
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
    written.push({ imagePath: result.imagePath, svg, png });
  }
  return written;
}
