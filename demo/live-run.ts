#!/usr/bin/env bun
// Records one live docs-drift run of the demo screens for the GitHub Pages site. It reads the JSON
// report and overlay directory that this command wrote, from the repo root:
//
//   bun packages/docs-drift/src/cli.ts check --repo demo/ui-drift/repo --diff demo/ui-drift/pr.diff \
//     --fresh demo/ui-drift/fresh --overlays <dir> --png --json <report> --markdown <file>
//
// and then
//
//   bun demo/live-run.ts --report <report> --overlays <dir> --date YYYY-MM-DD
//
// writes docs/assets/live-run.json and copies the run's annotated PNGs into docs/assets. The report
// carries no timestamp, so the date comes from the person who ran it. This script never calls Jev.
// After it runs, put the new file hash in LIVE_RUN_SHA256 in demo/site-data.ts and run
// bun run site-data.
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BoxCoordinates, DecisionBand } from "../packages/core/src/index.ts";
import { overlayBaseName, VISUAL_CHECK_KEYS, type VisualCheckKey } from "../packages/docs-drift/src/index.ts";

export const LIVE_RUN_PATH = "docs/assets/live-run.json";
export const LIVE_RUN_COMMAND =
  "bun packages/docs-drift/src/cli.ts check --repo demo/ui-drift/repo --diff demo/ui-drift/pr.diff --fresh demo/ui-drift/fresh --overlays <dir> --png --json <file> --markdown <file>";

export interface LiveRunCall {
  readonly step: "checks" | "boxes";
  readonly model: string;
  readonly requestId: string;
  readonly inputTokens: number;
  readonly costUsd: number;
}

export interface LiveRunCheck {
  readonly key: VisualCheckKey;
  readonly probability: number;
  readonly band: DecisionBand;
  /** The box Jev returned, before the overlay snaps it to the pixel diff. */
  readonly box: BoxCoordinates | null;
  readonly boxConfidence: number | null;
}

export interface LiveRunScreen {
  readonly imagePath: string;
  readonly status: "scored" | "unchanged";
  readonly band: DecisionBand;
  readonly probability: number;
  readonly storedSha256: string;
  readonly freshSha256: string;
  readonly calls: readonly LiveRunCall[];
  /** The annotated PNG this run wrote, as copied into docs/assets. Null when Jev didn't run. */
  readonly overlay: { readonly path: string; readonly sha256: string } | null;
  /** Every check Jev scored, in VISUAL_CHECK_KEYS order. Null when Jev didn't run. */
  readonly checks: readonly LiveRunCheck[] | null;
}

export interface LiveRun {
  readonly $comment: string;
  readonly tool: string;
  readonly mode: "live";
  readonly date: string;
  readonly command: string;
  readonly models: readonly string[];
  readonly thresholds: { readonly low: number; readonly high: number };
  readonly cost: {
    readonly calls: number;
    readonly callsWithUsage: number;
    readonly inputTokens: number;
    readonly costUsd: number;
  };
  readonly screens: readonly LiveRunScreen[];
}

interface ReportCallMeta {
  readonly model: string;
  readonly inputTokens: number;
  readonly estimatedCostUsd: number;
  readonly requestId: string;
}

/** The parts of a docs-drift JSON report this projection reads. */
export interface DocsDriftReport {
  readonly tool: string;
  readonly mode: string;
  readonly models: readonly string[];
  readonly thresholds: { readonly low: number; readonly high: number };
  readonly visual: readonly {
    readonly imagePath: string;
    readonly status: string;
    readonly decision: { readonly band: DecisionBand; readonly escalatedDueToFailure: boolean };
    readonly probability: number | null;
    readonly deterministic: { readonly storedSha256: string; readonly freshSha256: string };
    readonly checks:
      | readonly {
          readonly key: VisualCheckKey;
          readonly probability: number;
          readonly decision: { readonly band: DecisionBand; readonly escalatedDueToFailure: boolean };
          readonly box: BoxCoordinates | null;
          readonly boxConfidence: number | null;
          readonly boxError: string | null;
        }[]
      | null;
    readonly meta: { readonly checks: ReportCallMeta | null; readonly boxes: ReportCallMeta | null };
    readonly error: string | null;
  }[];
  readonly visualSkipped: readonly unknown[];
  readonly cost: {
    readonly calls: number;
    readonly callsWithUsage: number;
    readonly reportedInputTokens: number;
    readonly reportedCostUsd: number;
  };
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Keeps only what the site shows from a live docs-drift report. It refuses a stub run, a skipped or
 * failed screen, and a screen missing any check, so a recorded file can't stand in for a run that
 * didn't score everything. `overlaySha256` gives the hash of each annotated PNG the run wrote, by
 * overlay base name.
 */
export function projectLiveRun(report: DocsDriftReport, date: string, overlaySha256: (base: string) => string): LiveRun {
  if (report.mode !== "live") throw new Error(`the report is from a ${report.mode} run, not a live one`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD, got ${date}`);
  if (report.visualSkipped.length > 0) throw new Error("the report skipped a screenshot pair");
  const screens = report.visual.map((v): LiveRunScreen => {
    if (v.error !== null || v.decision.escalatedDueToFailure) throw new Error(`${v.imagePath} failed in the run (${v.error})`);
    if (v.status !== "scored" && v.status !== "unchanged") throw new Error(`${v.imagePath} has status ${v.status}`);
    const calls = (["checks", "boxes"] as const).flatMap((step) => {
      const m = v.meta[step];
      return m === null
        ? []
        : [{ step, model: m.model, requestId: m.requestId, inputTokens: m.inputTokens, costUsd: m.estimatedCostUsd }];
    });
    const base = {
      imagePath: v.imagePath,
      status: v.status,
      band: v.decision.band,
      probability: v.probability ?? 0,
      storedSha256: v.deterministic.storedSha256,
      freshSha256: v.deterministic.freshSha256,
      calls,
    };
    if (v.status === "unchanged") {
      if (v.checks !== null || calls.length > 0) throw new Error(`${v.imagePath} is unchanged but has Jev output`);
      return { ...base, status: "unchanged", overlay: null, checks: null };
    }
    const checks = VISUAL_CHECK_KEYS.map((key): LiveRunCheck => {
      const found = (v.checks ?? []).filter((c) => c.key === key);
      if (found.length !== 1) throw new Error(`${v.imagePath} has ${found.length} ${key} scores`);
      const c = found[0]!;
      if (c.decision.escalatedDueToFailure) throw new Error(`${v.imagePath} ${key} failed in the run`);
      if (c.boxError !== null) throw new Error(`${v.imagePath} ${key} box failed in the run (${c.boxError})`);
      return { key, probability: c.probability, band: c.decision.band, box: c.box, boxConfidence: c.boxConfidence };
    });
    const name = `${overlayBaseName(v.imagePath)}.annotated.png`;
    return { ...base, status: "scored", overlay: { path: `docs/assets/${name}`, sha256: overlaySha256(name) }, checks };
  });
  return {
    $comment: `Recorded by demo/live-run.ts from the JSON report and overlays of one live docs-drift run. Don't edit it by hand.`,
    tool: report.tool,
    mode: "live",
    date,
    command: LIVE_RUN_COMMAND,
    models: [...report.models],
    thresholds: { low: report.thresholds.low, high: report.thresholds.high },
    cost: {
      calls: report.cost.calls,
      callsWithUsage: report.cost.callsWithUsage,
      inputTokens: report.cost.reportedInputTokens,
      costUsd: report.cost.reportedCostUsd,
    },
    screens,
  };
}

export function renderLiveRun(run: LiveRun): string {
  return `${JSON.stringify(run, null, 2)}\n`;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { report: { type: "string" }, overlays: { type: "string" }, date: { type: "string" } },
  });
  if (values.report === undefined || values.overlays === undefined || values.date === undefined) {
    console.error("usage: bun demo/live-run.ts --report <docs-drift.json> --overlays <dir> --date YYYY-MM-DD");
    process.exit(2);
  }
  const root = resolve(import.meta.dir, "..");
  const overlays = values.overlays;
  try {
    const report = JSON.parse(readFileSync(values.report, "utf8")) as DocsDriftReport;
    const run = projectLiveRun(report, values.date, (name) => sha256(new Uint8Array(readFileSync(join(overlays, name)))));
    for (const screen of run.screens) {
      if (screen.overlay !== null) copyFileSync(join(overlays, screen.overlay.path.replace(/^docs\/assets\//, "")), join(root, screen.overlay.path));
    }
    const text = renderLiveRun(run);
    writeFileSync(join(root, LIVE_RUN_PATH), text);
    console.log(`wrote ${LIVE_RUN_PATH} (sha256 ${sha256(new TextEncoder().encode(text))})`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
