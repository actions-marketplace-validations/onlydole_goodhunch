import { evaluateSafely, JEV_INPUT_USD_PER_MILLION, withDeadline, type JevCallMetadata, type JevRunner } from "@goodhunch/core";
import { analyzeDeterministic, docsWithErrors, type AssetParityRule, type DeterministicAnalysis } from "./deterministic.ts";
import type { FileDiff } from "./diff.ts";
import type { RepoSnapshot } from "./repo.ts";
import { evaluateTextDriftBatch, type TextDriftInput, type TextDriftResult, type Thresholds } from "./text-drift.ts";
import {
  analyzeScreenshotPair,
  evaluateVisualDriftBatch,
  pairNeedsJev,
  screenshotPairPixels,
  type VisualDriftInput,
  type VisualDriftResult,
} from "./visual-drift.ts";

export type RunMode = "live" | "stub" | "deterministic-only";

export const DEFAULT_THRESHOLDS: Thresholds = { low: 0.3, high: 0.75 };
export const REPORT_SCHEMA_VERSION = 1;

export type FreshCaptureSource = (imagePath: string) => Uint8Array | undefined;

export interface DocsDriftOptions {
  readonly diff: string | readonly FileDiff[];
  readonly repo: RepoSnapshot;
  readonly mode: RunMode;
  /** Required unless `mode` is `deterministic-only`. */
  readonly runner?: JevRunner;
  readonly freshCaptures?: FreshCaptureSource;
  readonly thresholds?: Thresholds;
  readonly xray?: boolean;
  readonly maxCandidates?: number;
  readonly docGlobs?: readonly string[];
  readonly assetParity?: readonly AssetParityRule[];
  /**
   * Set when parity checks were configured but no trusted manifest could be read, so the report
   * says so instead of reading like a clean parity run. Ignored when `assetParity` is set.
   */
  readonly assetParitySkipped?: AssetParitySkipReason;
  readonly maxHtmlDocs?: number;
  /** The most screenshot pairs sent to Jev for one pull request. Defaults to `MAX_SCREENSHOTS`. */
  readonly maxScreenshots?: number;
  /** The most screenshot pixels decoded for the deterministic comparison. Defaults to `MAX_SCREENSHOT_PIXELS`. */
  readonly maxScreenshotPixels?: number;
  /** The most screenshot pairs compared deterministically. Defaults to `MAX_ANALYZED_SCREENSHOTS`. */
  readonly maxAnalyzedScreenshots?: number;
  readonly concurrency?: number;
  readonly textTimeoutMs?: number;
  readonly visualTimeoutMs?: number;
  /** The most time all Jev calls together may take, retries, box, and xray calls included. Defaults to `JEV_DEADLINE_MS`. */
  readonly jevDeadlineMs?: number;
  readonly log?: (message: string) => void;
}

export interface SkippedText {
  readonly doc: string;
  readonly reason: "deterministic-error" | "jev-not-run";
}

export const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;
export const MAX_SCREENSHOTS = 25;
/** About 96 full-HD pairs fit, or five pairs at the PNG decoder's own 40 million pixel limit. */
export const MAX_SCREENSHOT_PIXELS = 400_000_000;
export const MAX_ANALYZED_SCREENSHOTS = 200;
/**
 * Covers both SDK retries waiting out a 60 second `Retry-After`, plus two minutes of calls at the
 * default caps, and leaves six minutes of the workflow's 10-minute job for everything else.
 */
export const JEV_DEADLINE_MS = 240_000;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.compare(a, b) === 0;
}

export interface SkippedVisual {
  readonly doc: string;
  readonly line: number;
  readonly imagePath: string;
  readonly reason: "no-fresh-capture" | "jev-not-run" | "too-large" | "over-limit";
  readonly changedRatio: number | null;
}

export interface CostSummary {
  readonly calls: number;
  readonly callsWithUsage: number;
  readonly reportedInputTokens: number;
  readonly reportedCostUsd: number;
  readonly xrayCalls: number;
  readonly xrayCostUsd: number;
  readonly projectedTextInputTokens: number;
  readonly projectedTextCostUsd: number;
  readonly usdPerMillionInputTokens: number;
}

/** `missing-from-base` means the trusted base has no manifest, and `unverified-base` that no trusted base was found. */
export const ASSET_PARITY_SKIP_REASONS = ["missing-from-base", "unverified-base"] as const;
export type AssetParitySkipReason = (typeof ASSET_PARITY_SKIP_REASONS)[number];

export type AssetParityStatus =
  | { readonly status: "checked"; readonly rules: number }
  | { readonly status: "skipped"; readonly reason: AssetParitySkipReason };

export interface DocsDriftReport {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly tool: "@goodhunch/docs-drift";
  readonly mode: RunMode;
  readonly models: readonly string[];
  readonly thresholds: Thresholds;
  readonly summary: {
    readonly docsScanned: number;
    readonly changedCodeFiles: number;
    readonly candidates: number;
    readonly droppedCandidates: number;
    readonly deterministicErrors: number;
    readonly deterministicNotices: number;
    readonly flagged: number;
    readonly uncertain: number;
    readonly clear: number;
    readonly failedOpen: number;
    readonly screenshotPairs: number;
    /** Docs left out of the scan. See `deterministic.skippedDocs` for each one and why. */
    readonly skippedDocs: number;
  };
  /** Present when asset parity was configured, checked or not. */
  readonly assetParity?: AssetParityStatus;
  readonly deterministic: Pick<
    DeterministicAnalysis,
    "codeFiles" | "identifiers" | "removedStrings" | "valueChanges" | "versionChanges" | "surfaceChanges" | "candidates" | "droppedCandidates" | "findings" | "skippedDocs"
  >;
  readonly text: readonly TextDriftResult[];
  readonly textSkipped: readonly SkippedText[];
  readonly visual: readonly VisualDriftResult[];
  readonly visualSkipped: readonly SkippedVisual[];
  readonly cost: CostSummary;
  readonly log: readonly string[];
}

/** Fails every call still running at the shared deadline, and every later one without sending it. */
function withSharedDeadline(runner: JevRunner, deadlineMs: number): JevRunner {
  const start = performance.now();
  // A timer can fire just before the clock reaches the deadline, so the first expiry ends the run for every call.
  let over = false;
  return {
    evaluate(request, options) {
      const callStart = performance.now();
      const expired = () => {
        over = true;
        return {
          ok: false as const,
          error: `overall Jev deadline of ${deadlineMs} ms exceeded`,
          status: undefined,
          latencyMs: Math.round(performance.now() - callStart),
        };
      };
      const remainingMs = start + deadlineMs - callStart;
      if (over || remainingMs <= 0) return Promise.resolve(expired());
      return withDeadline((signal) => evaluateSafely(runner, request, { ...options, signal }), remainingMs, expired);
    },
  };
}

function collectMeta(text: readonly TextDriftResult[], visual: readonly VisualDriftResult[]): JevCallMetadata[] {
  const metas: JevCallMetadata[] = [];
  for (const t of text) if (t.meta) metas.push(t.meta);
  for (const v of visual) {
    if (v.meta.checks) metas.push(v.meta.checks);
    if (v.meta.boxes) metas.push(v.meta.boxes);
  }
  return metas;
}

export function summarizeCost(text: readonly TextDriftResult[], visual: readonly VisualDriftResult[]): CostSummary {
  const metas = collectMeta(text, visual);
  const withUsage = metas.filter((m) => m.inputTokens !== null);
  let calls = text.filter((t) => t.status !== "skipped").length;
  for (const v of visual) {
    if (v.status === "scored" || v.status === "failed") calls += 1;
    if (v.meta.boxes !== null || (v.checks ?? []).some((c) => c.boxError !== null)) calls += 1;
  }
  let xrayCalls = 0;
  let xrayCostUsd = 0;
  for (const t of text) {
    if (t.xray?.ok === true) {
      xrayCalls += t.xray.calls;
      xrayCostUsd += t.xray.totalCostUsd;
    } else if (t.xray?.ok === false) {
      xrayCalls += 1;
    }
  }
  const projectedTextInputTokens = text
    .filter((t) => t.status !== "skipped")
    .reduce((n, t) => n + t.projectedInputTokens, 0);
  return {
    calls,
    callsWithUsage: withUsage.length,
    reportedInputTokens: withUsage.reduce((n, m) => n + (m.inputTokens ?? 0), 0),
    reportedCostUsd: withUsage.reduce((n, m) => n + (m.estimatedCostUsd ?? 0), 0),
    xrayCalls,
    xrayCostUsd,
    projectedTextInputTokens,
    projectedTextCostUsd: (projectedTextInputTokens / 1_000_000) * JEV_INPUT_USD_PER_MILLION,
    usdPerMillionInputTokens: JEV_INPUT_USD_PER_MILLION,
  };
}

function skippedText(input: TextDriftInput): TextDriftResult {
  return {
    doc: input.docPath,
    status: "skipped",
    decision: {
      band: "uncertain",
      probability: null,
      reason: "Jev not run (deterministic-only mode)",
      escalatedDueToFailure: false,
    },
    probability: null,
    factChecks: null,
    topFactCheck: null,
    topCheck: null,
    meta: null,
    latencyMs: 0,
    error: null,
    truncated: { diff: false, doc: false },
    projectedInputTokens: 0,
  };
}

export async function runDocsDrift(options: DocsDriftOptions): Promise<DocsDriftReport> {
  const log: string[] = [];
  const note = (message: string) => {
    log.push(message);
    options.log?.(message);
  };
  if (options.mode !== "deterministic-only" && options.runner === undefined) {
    throw new Error(`mode ${options.mode} needs a JevRunner`);
  }
  const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
  const analysis = analyzeDeterministic(options.diff, options.repo, {
    ...(options.maxCandidates !== undefined ? { maxCandidates: options.maxCandidates } : {}),
    ...(options.docGlobs !== undefined ? { docGlobs: options.docGlobs } : {}),
    ...(options.assetParity !== undefined ? { assetParity: options.assetParity } : {}),
    ...(options.maxHtmlDocs !== undefined ? { maxHtmlDocs: options.maxHtmlDocs } : {}),
  });
  // Repo paths are quoted, so a file name can't add a line or pass for part of the message.
  for (const doc of analysis.droppedCandidates) note(`candidate ${JSON.stringify(doc)} dropped by maxCandidates`);
  for (const skip of analysis.skippedDocs) note(`doc ${JSON.stringify(skip.path)} skipped (${skip.reason})`);
  const assetParity: AssetParityStatus | undefined =
    options.assetParity !== undefined
      ? { status: "checked", rules: options.assetParity.length }
      : options.assetParitySkipped !== undefined
        ? { status: "skipped", reason: options.assetParitySkipped }
        : undefined;
  if (assetParity?.status === "skipped") note(`asset parity configured but not checked (${assetParity.reason})`);

  const errorDocs = docsWithErrors(analysis);
  const textSkipped: SkippedText[] = [];
  const textInputs: TextDriftInput[] = [];
  for (const candidate of analysis.candidates) {
    if (errorDocs.has(candidate.path)) {
      textSkipped.push({ doc: candidate.path, reason: "deterministic-error" });
      continue;
    }
    if (candidate.factChecks.length === 0) continue;
    const content = options.repo.readText(candidate.path);
    if (content === undefined) continue;
    textInputs.push({
      docPath: candidate.path,
      docContent: content,
      factChecks: candidate.factChecks,
      signals: candidate.reasons,
    });
  }

  const visualSkipped: SkippedVisual[] = [];
  const visualInputs: VisualDriftInput[] = [];
  const maxScreenshots = options.maxScreenshots ?? MAX_SCREENSHOTS;
  const maxPixels = options.maxScreenshotPixels ?? MAX_SCREENSHOT_PIXELS;
  const maxAnalyzed = options.maxAnalyzedScreenshots ?? MAX_ANALYZED_SCREENSHOTS;
  const seenImages = new Set<string>();
  let jevBound = 0;
  let pixelsAnalyzed = 0;
  let pairsAnalyzed = 0;
  for (const ref of analysis.screenshots) {
    if (seenImages.has(ref.imagePath)) continue;
    seenImages.add(ref.imagePath);
    // The pair budget is checked before either image is loaded.
    if (pairsAnalyzed >= maxAnalyzed) {
      visualSkipped.push({ ...ref, reason: "over-limit", changedRatio: null });
      note(`screenshot ${ref.imagePath} dropped by the deterministic image budget`);
      continue;
    }
    const fresh = options.freshCaptures?.(ref.imagePath);
    if (fresh === undefined) {
      if (options.freshCaptures !== undefined) {
        visualSkipped.push({ ...ref, reason: "no-fresh-capture", changedRatio: null });
      }
      continue;
    }
    const stored = options.repo.readBytes(ref.imagePath);
    if (stored === undefined) continue;
    if (fresh.length > MAX_SCREENSHOT_BYTES || stored.length > MAX_SCREENSHOT_BYTES) {
      visualSkipped.push({ ...ref, reason: "too-large", changedRatio: null });
      continue;
    }
    // The Jev cap counts only pairs that still need Jev, so unchanged pairs can't crowd out changed
    // ones. Once it is full, only a byte-identical pair can still come out unchanged, so any other
    // pair is dropped before it is decoded.
    if (jevBound >= maxScreenshots && !sameBytes(stored, fresh)) {
      visualSkipped.push({ ...ref, reason: "over-limit", changedRatio: null });
      note(`screenshot ${ref.imagePath} dropped by maxScreenshots`);
      continue;
    }
    // A separate budget bounds the decoding itself, counted from the PNG headers before any pixel is read.
    const pixels = screenshotPairPixels({ stored, fresh });
    if (pixelsAnalyzed + pixels > maxPixels) {
      visualSkipped.push({ ...ref, reason: "over-limit", changedRatio: null });
      note(`screenshot ${ref.imagePath} dropped by the deterministic image budget`);
      continue;
    }
    pairsAnalyzed += 1;
    pixelsAnalyzed += pixels;
    const pair = { doc: ref.doc, line: ref.line, imagePath: ref.imagePath, stored, fresh };
    const deterministic = analyzeScreenshotPair(pair);
    if (pairNeedsJev(deterministic)) jevBound += 1;
    visualInputs.push({ ...pair, deterministic });
  }

  let text: TextDriftResult[];
  let visual: VisualDriftResult[];
  if (options.mode === "deterministic-only") {
    note("Jev not run (deterministic-only mode). Candidates are listed for human review.");
    text = textInputs.map(skippedText);
    visual = [];
    for (const input of visualInputs) {
      const det = input.deterministic ?? analyzeScreenshotPair(input);
      const changedRatio = det.identical ? 0 : (det.pixelDiff?.changedRatio ?? null);
      if (changedRatio === 0) continue;
      visualSkipped.push({ doc: input.doc, line: input.line, imagePath: input.imagePath, reason: "jev-not-run", changedRatio });
    }
  } else {
    const runner = withSharedDeadline(options.runner!, options.jevDeadlineMs ?? JEV_DEADLINE_MS);
    const concurrency = options.concurrency ?? 8;
    [text, visual] = await Promise.all([
      evaluateTextDriftBatch(textInputs, {
        runner,
        thresholds,
        xray: options.xray === true,
        concurrency,
        log: note,
        ...(options.textTimeoutMs !== undefined ? { timeoutMs: options.textTimeoutMs } : {}),
      }),
      evaluateVisualDriftBatch(visualInputs, {
        runner,
        thresholds,
        concurrency: Math.max(1, Math.floor(concurrency / 2)),
        log: note,
        ...(options.visualTimeoutMs !== undefined ? { timeoutMs: options.visualTimeoutMs } : {}),
      }),
    ]);
  }

  const bands = [...text, ...visual].map((r) => r.decision.band);
  const models = [
    ...new Set(
      collectMeta(text, visual)
        .map((m) => m.model)
        .filter((m) => m !== ""),
    ),
  ].sort();

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: "@goodhunch/docs-drift",
    mode: options.mode,
    models,
    thresholds,
    summary: {
      docsScanned: analysis.docsScanned,
      changedCodeFiles: analysis.codeFiles.length,
      candidates: analysis.candidates.length,
      droppedCandidates: analysis.droppedCandidates.length,
      deterministicErrors: analysis.findings.filter((f) => f.severity === "error").length,
      deterministicNotices: analysis.findings.filter((f) => f.severity === "notice").length,
      flagged: bands.filter((b) => b === "flag").length,
      uncertain: bands.filter((b) => b === "uncertain").length,
      clear: bands.filter((b) => b === "clear").length,
      failedOpen: [...text, ...visual].filter((r) => r.status === "failed").length,
      screenshotPairs: visualInputs.length,
      skippedDocs: analysis.skippedDocs.length,
    },
    ...(assetParity !== undefined ? { assetParity } : {}),
    deterministic: {
      codeFiles: analysis.codeFiles,
      identifiers: analysis.identifiers,
      removedStrings: analysis.removedStrings,
      valueChanges: analysis.valueChanges,
      versionChanges: analysis.versionChanges,
      surfaceChanges: analysis.surfaceChanges,
      candidates: analysis.candidates,
      droppedCandidates: analysis.droppedCandidates,
      findings: analysis.findings,
      skippedDocs: analysis.skippedDocs,
    },
    text,
    textSkipped,
    visual,
    visualSkipped,
    cost: summarizeCost(text, visual),
    log,
  };
}
