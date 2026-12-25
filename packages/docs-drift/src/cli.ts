#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { createGhExec, createLiveJevRunner, runUrl, type GhExec, type JevRunner } from "@goodhunch/core";
import { writeVisualArtifacts } from "./artifacts.ts";
import { buildDocsDriftInlineFindings, buildDocsDriftStatus } from "./feedback.ts";
import { attachImages, hostedEntries, publishRunImages, readImageManifest, readImagesFile } from "./images.ts";
import { renderRichSummary, type ScreenshotImages, type SummaryContext } from "./summary.ts";
import {
  ASSET_PARITY_SKIP_REASONS,
  DEFAULT_THRESHOLDS,
  runDocsDrift,
  type AssetParitySkipReason,
  type DocsDriftReport,
  type RunMode,
} from "./pipeline.ts";
import { parseUnifiedDiff, type FileDiff } from "./diff.ts";
import { addSymlinks, excludePaths, isExcluded, loadRepoSnapshot } from "./repo.ts";
import { DEFAULT_FIXTURES_DIR, formatReplay, loadFixtureCase, loadFixtureCases, runReplay } from "./replay.ts";
import { escapeData, neutralizeWorkflowCommands, renderAnnotations, renderCheckRun, renderMarkdown } from "./report.ts";
import { createDocsDriftStubRunner } from "./stub.ts";
import { evaluateTextDrift, type Thresholds } from "./text-drift.ts";
import { evaluateVisualDrift } from "./visual-drift.ts";
import { analyzeDeterministic, isInvalidSymlinkEntry, normalizeRepoRelPath, type AssetParityRule } from "./deterministic.ts";

const USAGE = `docs-drift: PR docs, AGENTS.md, and screenshot drift detector on TypeSafe AI's Jev

Usage
  docs-drift check  --diff <file|-> [--repo <dir>] [--fresh <dir>] [options]
  docs-drift check  --base <git-ref> [--repo <dir>] [options]
  docs-drift replay [--fixtures <dir>] [--stub] [options]
  docs-drift smoke  [--overlays <dir>]
  docs-drift render --report <report.json> [--summary <file>] [--check-run <file>] [context]
  docs-drift publish-images --overlays <dir> --repo-slug <owner/name> --run-id <id> --out <file>

Modes
  --stub                 offline deterministic heuristics, labeled stub-heuristic
  --deterministic-only   plain-code checks only, no Jev calls
  (default)              live Jev, needs TYPESAFE_API_KEY

Options
  --repo <dir>           repository at the PR head (default .)
  --diff <file|->        unified diff of the PR, or - for stdin
  --base <ref>           build the diff with git diff <ref>...HEAD inside --repo
  --fresh <dir>          fresh screenshot captures, laid out at the same paths as the repo
  --low <p> --high <p>   routing thresholds (default ${DEFAULT_THRESHOLDS.low} and ${DEFAULT_THRESHOLDS.high})
  --xray                 leave-one-section-out ablation on docs that are not clear
  --json <file>          write the JSON report
  --markdown <file>      write the Markdown checklist
  --overlays <dir>       write SVG overlays for changed screenshots
  --png                  also write annotated PNGs next to the overlays
  --annotations          print GitHub workflow annotation commands
  --check-run <file>     write the conclusion and output of a GitHub Checks API check run
  --max-check-annotations <n>
                         cap check run annotations (1-150, default 50)
  --summary <file>       write the rich Markdown summary for a job summary, check run, or comment
  --status-json <file>   write the Commit Status {state, description} JSON
  --inline-review <file> write diff-anchored inline pull request review comments as JSON
  --fail-on <level>      never (default), error, or flag
  --max-candidates <n>   cap docs sent to Jev (default 25)
  --exclude <path>       ignore files under a repo-relative path, repeatable
  --doc-glob <glob>      extra repo-relative doc glob (e.g. site/**/*.html), repeatable
  --asset-parity <file>  JSON manifest declaring copied doc assets to verify by SHA-256
  --asset-parity-skipped <reason>
                         parity was configured but has no trusted manifest, missing-from-base
                         or unverified-base, so the report says it wasn't checked
  --max-html-docs <n>    cap HTML docs scanned (default 50), generated and minified HTML is skipped
  --symlinks <file>      NUL-separated repo paths of symbolic links left out of --repo, which
                         are reported as skipped docs when they sit under doc paths
  --concurrency <n>      parallel Jev calls (default 8)

Summary context (check and render)
  --repo-slug <o/n> --head-sha <sha> --run-id <id> --number <n> --stage1-run-id <id> --server <url>
                         where the run lives, for deep links. A missing value drops its links.
  --images-in-check-run  say the images are in the check run, for the analyzing job's summary
  --summary-fail-on <level>
                         the fail_on level the summary reports, when it differs from --fail-on

Render
  --report <file>        the JSON report a check run wrote
  --diff <file>          the pull request diff, for anchoring --inline-review comments
  --overlays <dir>       the overlays directory with manifest.json, for attach mode
  --images <file>        image URLs by screenshot path, as publish-images writes them
  --image-refs <mode>    html (default) embeds https URLs, attach writes local focus card names
                         for gh pr comment --attach
  --image-fallback-url <url>
                         link for the focus cards on a private repository, where images can't embed
  --attachments-out <file>
                         with attach, write one file#alt line per focus card to attach
  --status-json <file>   write the Commit Status {state, description} JSON
  --inline-review <file> write diff-anchored inline pull request review comments as JSON (needs --diff)
  --fail-on <level>      never, error, or flag, so the summary says when the check fails

publish-images
  Commits the flagged screenshots' PNGs under refs/goodhunch/runs/<run-id> with gh api and writes
  their raw.githubusercontent.com URLs to --out. Needs GH_TOKEN with contents write.
`;

class UsageError extends Error {}

const MAX_DIFF_BYTES = 256 * 2 ** 20;

function num(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} must be a number, got ${value}`);
  return n;
}

function wholeNumber(value: string, name: string): number {
  const n = num(value, name, 0);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a whole number, got ${value}`);
  return n;
}

function thresholdsFrom(values: { low?: string; high?: string }): Thresholds {
  const t = { low: num(values.low, "low", DEFAULT_THRESHOLDS.low), high: num(values.high, "high", DEFAULT_THRESHOLDS.high) };
  if (t.low < 0 || t.high > 1 || t.low > t.high) throw new UsageError(`expected 0 <= low <= high <= 1, got ${t.low} and ${t.high}`);
  return t;
}

function resolveMode(values: { stub?: boolean; "deterministic-only"?: boolean }): { mode: RunMode; runner?: JevRunner } {
  if (values.stub && values["deterministic-only"]) throw new UsageError("pick one of --stub and --deterministic-only");
  if (values.stub) return { mode: "stub", runner: createDocsDriftStubRunner() };
  if (values["deterministic-only"]) return { mode: "deterministic-only" };
  if ((process.env.TYPESAFE_API_KEY ?? "").trim() === "") {
    throw new UsageError("TYPESAFE_API_KEY is not set. Set it for live Jev, or pass --stub or --deterministic-only.");
  }
  return { mode: "live", runner: createLiveJevRunner() };
}

// Messages carry repo paths and arguments. Escaping line breaks keeps any of them from starting a new
// log line, and breaking `##[` and `::` keeps the Actions runner from reading a command mid-line.
export const formatLogLine = (message: string) => `docs-drift: ${neutralizeWorkflowCommands(escapeData(message))}\n`;
const log = (message: string) => process.stderr.write(formatLogLine(message));
/** Writes a report that carries repo text to stdout, with every workflow command marker broken. */
const writeReport = (text: string) => process.stdout.write(neutralizeWorkflowCommands(text));

function writeOut(path: string, content: string | Uint8Array) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, content);
}

function oneSided(f: FileDiff, kind: "add" | "remove"): FileDiff["hunks"] {
  return f.hunks.map((h) => ({ ...h, lines: h.lines.filter((l) => l.kind === kind) })).filter((h) => h.lines.length > 0);
}

function excludeFromDiff(files: readonly FileDiff[], exclude: readonly string[]): FileDiff[] {
  const out: FileDiff[] = [];
  for (const f of files) {
    const newOut = isExcluded(f.path, exclude);
    const oldOut = f.oldPath !== null && isExcluded(f.oldPath, exclude);
    if (f.status !== "renamed" || f.oldPath === null) {
      if (!newOut) out.push(f);
    } else if (!newOut && !oldOut) out.push(f);
    else if (newOut && !oldOut) out.push({ ...f, status: "deleted", path: f.oldPath, oldPath: null, hunks: oneSided(f, "remove") });
    else if (!newOut && oldOut) out.push({ ...f, status: "added", oldPath: null, hunks: oneSided(f, "add") });
  }
  return out;
}

function shouldFail(report: DocsDriftReport, level: string): boolean {
  if (level === "never") return false;
  const errors = report.summary.deterministicErrors > 0;
  if (level === "error") return errors;
  if (level === "flag") return errors || report.summary.flagged > 0;
  throw new UsageError(`--fail-on must be never, error, or flag, got ${level}`);
}

/** Same limit the workflows and action apply before they copy a manifest out of git. */
export const MAX_ASSET_PARITY_MANIFEST_BYTES = 1_048_576;

function loadAssetParityManifest(filePath: string): AssetParityRule[] {
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch (err) {
    throw new UsageError(`--asset-parity file ${filePath} can't be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (size > MAX_ASSET_PARITY_MANIFEST_BYTES) {
    throw new UsageError(`--asset-parity file ${filePath} is ${size} bytes, over the ${MAX_ASSET_PARITY_MANIFEST_BYTES}-byte limit`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (err) {
    throw new UsageError(`--asset-parity file ${filePath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const entries = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && Array.isArray((raw as { copies?: unknown }).copies)
      ? (raw as { copies: unknown[] }).copies
      : null;
  if (entries === null) {
    throw new UsageError(`--asset-parity file ${filePath} must be a JSON array or {"copies": [...]} of {source, target}`);
  }
  const rules: AssetParityRule[] = [];
  for (const entry of entries) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as { source?: unknown }).source !== "string" ||
      typeof (entry as { target?: unknown }).target !== "string"
    ) {
      throw new UsageError(`--asset-parity entry in ${filePath} must have string source and target fields`);
    }
    for (const path of [(entry as { source: string }).source, (entry as { target: string }).target]) {
      // The analyzer runs the same check, so a path accepted here is a path it will read.
      if (normalizeRepoRelPath(path) === null) {
        throw new UsageError(
          `--asset-parity path ${JSON.stringify(path)} in ${filePath} must be repo-relative, without .. segments or empty segments`,
        );
      }
    }
    rules.push({ source: (entry as { source: string }).source, target: (entry as { target: string }).target });
  }
  return rules;
}

/**
 * Reads a NUL-separated list of repo-relative symlink paths, such as the stage 2 bundle writes. Every
 * entry is a skipped doc, so any entry makes the run neutral. An absolute entry or one with a `..`
 * segment is logged too, and counts as `invalid-symlink-entry`.
 */
function loadSymlinkList(filePath: string): string[] {
  const paths = readFileSync(filePath, "utf8").split("\0").filter((p) => p !== "");
  for (const path of paths) {
    if (isInvalidSymlinkEntry(path)) log(`--symlinks entry ${JSON.stringify(path)} is absolute or has a .. segment`);
  }
  return paths;
}

function paritySkipReason(value: string | undefined, hasManifest: boolean): AssetParitySkipReason | undefined {
  if (value === undefined) return undefined;
  if (hasManifest) throw new UsageError("--asset-parity-skipped can't be combined with --asset-parity");
  if (!(ASSET_PARITY_SKIP_REASONS as readonly string[]).includes(value)) {
    throw new UsageError(`--asset-parity-skipped must be ${ASSET_PARITY_SKIP_REASONS.join(" or ")}, got ${value}`);
  }
  return value as AssetParitySkipReason;
}

async function commandCheck(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string", default: "." },
      diff: { type: "string" },
      base: { type: "string" },
      fresh: { type: "string" },
      stub: { type: "boolean" },
      "deterministic-only": { type: "boolean" },
      low: { type: "string" },
      high: { type: "string" },
      xray: { type: "boolean" },
      json: { type: "string" },
      markdown: { type: "string" },
      overlays: { type: "string" },
      png: { type: "boolean" },
      annotations: { type: "boolean" },
      "check-run": { type: "string" },
      "max-check-annotations": { type: "string" },
      summary: { type: "string" },
      "summary-fail-on": { type: "string" },
      "status-json": { type: "string" },
      "inline-review": { type: "string" },
      ...CONTEXT_OPTIONS,
      exclude: { type: "string", multiple: true },
      "doc-glob": { type: "string", multiple: true },
      "asset-parity": { type: "string" },
      "asset-parity-skipped": { type: "string" },
      "max-html-docs": { type: "string" },
      symlinks: { type: "string" },
      "fail-on": { type: "string", default: "never" },
      "max-candidates": { type: "string" },
      concurrency: { type: "string" },
    },
  });
  const repoDir = resolve(values.repo!);
  let diff: string;
  if (values.diff !== undefined) {
    diff = values.diff === "-" ? readFileSync(0, "utf8") : readFileSync(values.diff, "utf8");
  } else if (values.base !== undefined) {
    const pathspec = (values.exclude ?? []).map((p) => `:(exclude,top,literal)${p.replace(/\/+$/, "")}`);
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--find-renames", `${values.base}...HEAD`, ...(pathspec.length > 0 ? ["--", ".", ...pathspec] : [])];
    try {
      diff = execFileSync("git", args, { cwd: repoDir, encoding: "utf8", maxBuffer: MAX_DIFF_BYTES });
    } catch (err) {
      if ((err as { code?: string }).code === "ENOBUFS") throw new UsageError(`git diff is over ${MAX_DIFF_BYTES / 2 ** 20} MB. Pass a smaller --diff file.`);
      throw err;
    }
  } else {
    throw new UsageError("check needs --diff <file|-> or --base <ref>");
  }
  const { mode, runner } = resolveMode(values);
  const freshRepo = values.fresh !== undefined ? loadRepoSnapshot(resolve(values.fresh)) : undefined;
  const freshCaptures = freshRepo ? (p: string) => freshRepo.readBytes(p) : undefined;

  const exclude = values.exclude ?? [];
  const docGlobs = values["doc-glob"];
  const assetParity = values["asset-parity"] !== undefined ? loadAssetParityManifest(resolve(values["asset-parity"])) : undefined;
  const assetParitySkipped = paritySkipReason(values["asset-parity-skipped"], assetParity !== undefined);
  const repo = excludePaths(addSymlinks(loadRepoSnapshot(repoDir), values.symlinks !== undefined ? loadSymlinkList(resolve(values.symlinks)) : []), exclude);
  const effectiveDiff = exclude.length === 0 ? diff : excludeFromDiff(parseUnifiedDiff(diff), exclude);
  const report = await runDocsDrift({
    diff: effectiveDiff,
    repo,
    mode,
    ...(runner !== undefined ? { runner } : {}),
    ...(freshCaptures !== undefined ? { freshCaptures } : {}),
    ...(docGlobs !== undefined && docGlobs.length > 0 ? { docGlobs } : {}),
    ...(assetParity !== undefined ? { assetParity } : {}),
    ...(assetParitySkipped !== undefined ? { assetParitySkipped } : {}),
    ...(values["max-html-docs"] !== undefined ? { maxHtmlDocs: wholeNumber(values["max-html-docs"], "max-html-docs") } : {}),
    thresholds: thresholdsFrom(values),
    xray: values.xray === true,
    maxCandidates: num(values["max-candidates"], "max-candidates", 25),
    concurrency: num(values.concurrency, "concurrency", 8),
    log,
  });

  const overlays: Record<string, string> = {};
  if (values.overlays !== undefined && freshCaptures !== undefined) {
    const stored = (p: string) => repo.readBytes(p);
    for (const w of writeVisualArtifacts(report.visual, freshCaptures, values.overlays, { png: values.png === true, caption: `mode ${mode}`, log, stored })) {
      overlays[w.imagePath] = values.markdown !== undefined ? relative(dirname(resolve(values.markdown)), resolve(w.svg)) : w.svg;
      log(`wrote ${w.svg}${w.png !== null ? ` and ${w.png}` : ""}`);
    }
  }
  const markdown = renderMarkdown(report, { overlays });
  const effectiveFailOn = failOnLevel(values["summary-fail-on"] ?? values["fail-on"]!);
  const ctx = summaryContext(values, effectiveFailOn);
  const richSummary = values.summary !== undefined ? renderRichSummary(report, ctx) : null;
  if (values.json !== undefined) writeOut(values.json, `${JSON.stringify(report, null, 2)}\n`);
  if (values.markdown !== undefined) writeOut(values.markdown, markdown);
  if (values["check-run"] !== undefined) {
    const maxAnnotations =
      values["max-check-annotations"] !== undefined ? wholeNumber(values["max-check-annotations"], "max-check-annotations") : undefined;
    if (maxAnnotations !== undefined && (maxAnnotations < 1 || maxAnnotations > 150)) {
      throw new UsageError(`--max-check-annotations must be between 1 and 150, got ${maxAnnotations}`);
    }
    const checkRun =
      richSummary !== null
        ? renderCheckRun(report, richSummary, runUrl(ctx, "#artifacts"), maxAnnotations)
        : renderCheckRun(report, undefined, undefined, maxAnnotations);
    writeOut(values["check-run"], `${JSON.stringify(checkRun, null, 2)}\n`);
  }
  if (values.summary !== undefined && richSummary !== null) writeOut(values.summary, richSummary);
  if (values["status-json"] !== undefined) {
    writeOut(values["status-json"], `${JSON.stringify(buildDocsDriftStatus(report, effectiveFailOn), null, 2)}\n`);
  }
  if (values["inline-review"] !== undefined) {
    writeOut(values["inline-review"], `${JSON.stringify(buildDocsDriftInlineFindings(report, effectiveDiff, ctx), null, 2)}\n`);
  }
  if (values.annotations === true) for (const line of renderAnnotations(report)) process.stdout.write(`${line}\n`);
  if (
    values.json === undefined &&
    values.markdown === undefined &&
    values.annotations !== true &&
    values["check-run"] === undefined &&
    values.summary === undefined &&
    values["status-json"] === undefined &&
    values["inline-review"] === undefined
  ) {
    writeReport(markdown);
  }
  return shouldFail(report, values["fail-on"]!) ? 1 : 0;
}

async function commandReplay(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      fixtures: { type: "string", default: DEFAULT_FIXTURES_DIR },
      stub: { type: "boolean" },
      low: { type: "string" },
      high: { type: "string" },
      xray: { type: "boolean" },
      json: { type: "string" },
      overlays: { type: "string" },
      png: { type: "boolean" },
    },
  });
  const { mode, runner } = resolveMode({ ...(values.stub !== undefined ? { stub: values.stub } : {}) });
  const replayThresholds = thresholdsFrom(values);
  if (replayThresholds.low <= 0) throw new UsageError("replay needs --low greater than 0, because unscored docs carry probability 0");
  const cases = loadFixtureCases(resolve(values.fixtures!));
  if (cases.length === 0) throw new UsageError(`no fixture cases under ${values.fixtures}`);
  const result = await runReplay(cases, {
    runner: runner!,
    mode: mode as "live" | "stub",
    thresholds: replayThresholds,
    xray: values.xray === true,
    log,
  });
  writeReport(formatReplay(result));
  if (values.json !== undefined) writeOut(values.json, `${JSON.stringify(result, null, 2)}\n`);
  if (values.overlays !== undefined) {
    for (const fixture of cases) {
      const report = result.reports[fixture.id];
      if (report === undefined || fixture.fresh === null) continue;
      for (const w of writeVisualArtifacts(report.visual, (p) => fixture.fresh!.readBytes(p), values.overlays, {
        png: values.png === true,
        prefix: `${fixture.id}__`,
        caption: `mode ${mode}`,
        log,
      })) {
        log(`wrote ${w.svg}${w.png !== null ? ` and ${w.png}` : ""}`);
      }
    }
  }
  return 0;
}

async function commandSmoke(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { overlays: { type: "string" }, fixtures: { type: "string", default: DEFAULT_FIXTURES_DIR } } });
  if ((process.env.TYPESAFE_API_KEY ?? "").trim() === "") {
    throw new UsageError("smoke hits the live API and needs TYPESAFE_API_KEY. It never falls back to the stub.");
  }
  const runner = createLiveJevRunner();
  const fixture = loadFixtureCase(join(resolve(values.fixtures!), "lantern-settings-label"));
  const analysis = analyzeDeterministic(fixture.diff, fixture.repo);
  const candidate = analysis.candidates.find((c) => c.path === "docs/settings.md");
  if (candidate === undefined) throw new Error("smoke fixture lost its docs/settings.md candidate");
  const text = await evaluateTextDrift(
    {
      docPath: candidate.path,
      docContent: fixture.repo.readText(candidate.path) ?? "",
      factChecks: candidate.factChecks,
      signals: candidate.reasons,
    },
    { runner, thresholds: DEFAULT_THRESHOLDS, timeoutMs: 30_000, log },
  );
  const imagePath = "docs/img/settings.png";
  const visual = await evaluateVisualDrift(
    {
      doc: "docs/settings.md",
      line: 1,
      imagePath,
      stored: fixture.repo.readBytes(imagePath)!,
      fresh: fixture.fresh!.readBytes(imagePath)!,
    },
    { runner, thresholds: DEFAULT_THRESHOLDS, log },
  );
  const metaLine = (label: string, m: { model: string; latencyMs: number; inputTokens: number | null; outputTokens: number | null; estimatedCostUsd: number | null; requestId: string | undefined } | null, err: string | null) =>
    m === null
      ? `${label}: failed (${err ?? "no response"})`
      : `${label}: model ${m.model}  latency ${m.latencyMs}ms  input tokens ${m.inputTokens ?? "unreported"}  output tokens ${m.outputTokens ?? "unreported"}  cost ${m.estimatedCostUsd === null ? "unknown" : `$${m.estimatedCostUsd.toFixed(6)}`}  request ${m.requestId ?? "n/a"}`;
  const shownBand = (r: typeof text | typeof visual) => (r.status === "failed" ? "failed open" : r.decision.band);
  const noBoxReason =
    visual.status === "failed" ? "not sent, the visual check failed open" : visual.decision.band === "clear" ? "not needed, all checks clear" : null;
  const lines = [
    "docs-drift smoke  live api.typesafe.ai",
    metaLine("text  ", text.meta, text.error),
    metaLine("visual", visual.meta.checks, visual.error),
    metaLine("box   ", visual.meta.boxes, visual.checks?.find((c) => c.boxError !== null)?.boxError ?? noBoxReason),
    `text   band ${shownBand(text)}  p ${text.probability?.toFixed(3) ?? "n/a"}  top ${text.topCheck ?? "n/a"}`,
    `visual band ${shownBand(visual)}  p ${visual.probability?.toFixed(3) ?? "n/a"}`,
    ...(visual.checks ?? []).map(
      (c) => `  ${c.key.padEnd(20)} p ${c.probability.toFixed(3)}  ${c.decision.band}${c.box ? `  box ${JSON.stringify(c.box)} confidence ${c.boxConfidence ?? "null"}` : ""}`,
    ),
  ];
  writeReport(`${lines.join("\n")}\n`);
  if (values.overlays !== undefined) {
    for (const w of writeVisualArtifacts([visual], (p) => fixture.fresh!.readBytes(p), values.overlays, { png: true, caption: "live smoke", log })) {
      log(`wrote ${w.svg} and ${w.png}`);
    }
  }
  const boxFailed = (visual.checks ?? []).some((c) => c.boxError !== null);
  return text.status === "scored" && visual.status === "scored" && !boxFailed ? 0 : 1;
}

const CONTEXT_OPTIONS = {
  "repo-slug": { type: "string" },
  "head-sha": { type: "string" },
  "run-id": { type: "string" },
  number: { type: "string" },
  "stage1-run-id": { type: "string" },
  server: { type: "string" },
  "images-in-check-run": { type: "boolean" },
} as const;

type ContextValues = {
  "repo-slug"?: string;
  "head-sha"?: string;
  "run-id"?: string;
  number?: string;
  "stage1-run-id"?: string;
  server?: string;
  "images-in-check-run"?: boolean;
};

function failOnLevel(value: string): "never" | "error" | "flag" {
  if (value === "never" || value === "error" || value === "flag") return value;
  throw new UsageError(`--fail-on must be never, error, or flag, got ${value}`);
}

/** Builds the summary context. Every value is checked again where links are built, so a bad one drops its link. */
function summaryContext(values: ContextValues, failOn: "never" | "error" | "flag"): SummaryContext {
  const number = values.number === undefined ? undefined : Number(values.number);
  if (number !== undefined && (!Number.isInteger(number) || number < 1)) throw new UsageError(`--number must be a positive whole number, got ${values.number}`);
  return {
    ...(values["repo-slug"] !== undefined ? { repo: values["repo-slug"] } : {}),
    ...(values["head-sha"] !== undefined ? { headSha: values["head-sha"] } : {}),
    ...(values["run-id"] !== undefined ? { runId: values["run-id"] } : {}),
    ...(number !== undefined ? { number } : {}),
    ...(values["stage1-run-id"] !== undefined ? { stage1RunId: values["stage1-run-id"] } : {}),
    ...(values.server !== undefined ? { server: values.server } : {}),
    ...(values["images-in-check-run"] === true ? { imagesInCheckRun: true } : {}),
    failOn,
  };
}

function readReport(path: string): { report: DocsDriftReport; digest: string } {
  const bytes = readFileSync(path);
  let report: unknown;
  try {
    report = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    throw new UsageError(`--report ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const r = report as Partial<DocsDriftReport> | null;
  if (r === null || typeof r !== "object" || r.tool !== "@goodhunch/docs-drift" || r.schemaVersion !== 1) {
    throw new UsageError(`--report ${path} isn't a docs-drift report with schemaVersion 1`);
  }
  return { report: report as DocsDriftReport, digest: createHash("sha256").update(bytes).digest("hex").slice(0, 16) };
}

async function commandRender(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      report: { type: "string" },
      diff: { type: "string" },
      summary: { type: "string" },
      "check-run": { type: "string" },
      "max-check-annotations": { type: "string" },
      "status-json": { type: "string" },
      "inline-review": { type: "string" },
      overlays: { type: "string" },
      images: { type: "string" },
      "image-refs": { type: "string", default: "html" },
      "image-fallback-url": { type: "string" },
      "attachments-out": { type: "string" },
      "fail-on": { type: "string", default: "never" },
      ...CONTEXT_OPTIONS,
    },
  });
  if (values.report === undefined) throw new UsageError("render needs --report <report.json>");
  const { report, digest } = readReport(values.report);
  const refs = values["image-refs"];
  if (refs !== "html" && refs !== "attach") throw new UsageError(`--image-refs must be html or attach, got ${refs}`);
  let images: Record<string, ScreenshotImages> = {};
  const attachments: string[] = [];
  if (refs === "attach") {
    if (values.overlays === undefined) throw new UsageError("--image-refs attach needs --overlays <dir>");
    const manifest = readImageManifest(resolve(values.overlays));
    images = attachImages(manifest);
    for (const e of hostedEntries(manifest)) {
      if (e.focus !== null) attachments.push(`${e.focus}#Zoom on the changed regions of ${e.imagePath.replace(/[\r\n#]/g, " ")}`);
    }
  } else if (values.images !== undefined) {
    images = readImagesFile(resolve(values.images));
  }
  const ctx: SummaryContext = {
    ...summaryContext(values, failOnLevel(values["fail-on"]!)),
    images,
    imageRefs: refs,
    reportDigest: digest,
    ...(values["image-fallback-url"] !== undefined && values["image-fallback-url"] !== "" ? { imageFallbackUrl: values["image-fallback-url"] } : {}),
  };
  const markdown = renderRichSummary(report, ctx);
  if (values.summary !== undefined) writeOut(values.summary, markdown);
  if (values["check-run"] !== undefined) {
    const maxAnnotations =
      values["max-check-annotations"] !== undefined ? wholeNumber(values["max-check-annotations"], "max-check-annotations") : undefined;
    if (maxAnnotations !== undefined && (maxAnnotations < 1 || maxAnnotations > 150)) {
      throw new UsageError(`--max-check-annotations must be between 1 and 150, got ${maxAnnotations}`);
    }
    writeOut(values["check-run"], `${JSON.stringify(renderCheckRun(report, markdown, runUrl(ctx, "#artifacts"), maxAnnotations), null, 2)}\n`);
  }
  if (values["status-json"] !== undefined) {
    writeOut(values["status-json"], `${JSON.stringify(buildDocsDriftStatus(report, failOnLevel(values["fail-on"]!)), null, 2)}\n`);
  }
  if (values["inline-review"] !== undefined) {
    if (values.diff === undefined) throw new UsageError("--inline-review on render requires --diff <file>");
    const diffText = readFileSync(values.diff, "utf8");
    writeOut(values["inline-review"], `${JSON.stringify(buildDocsDriftInlineFindings(report, diffText, ctx), null, 2)}\n`);
  }
  if (values["attachments-out"] !== undefined) writeOut(values["attachments-out"], attachments.map((a) => `${a}\n`).join(""));
  if (
    values.summary === undefined &&
    values["check-run"] === undefined &&
    values["status-json"] === undefined &&
    values["inline-review"] === undefined
  ) {
    writeReport(markdown);
  }
  return 0;
}

export async function commandPublishImages(argv: string[], gh: GhExec = createGhExec()): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      overlays: { type: "string" },
      "repo-slug": { type: "string" },
      "run-id": { type: "string" },
      out: { type: "string" },
    },
  });
  if (values.overlays === undefined || values["repo-slug"] === undefined || values["run-id"] === undefined || values.out === undefined) {
    throw new UsageError("publish-images needs --overlays, --repo-slug, --run-id, and --out");
  }
  const published = await publishRunImages({ gh, repo: values["repo-slug"], runId: values["run-id"], dir: resolve(values.overlays) });
  writeOut(values.out, `${JSON.stringify(published === null ? { images: {} } : published, null, 2)}\n`);
  log(published === null ? "no screenshots to host" : `hosted ${published.files} files (${published.bytes} bytes) at ${published.ref} ${published.commit}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "check":
        return await commandCheck(rest);
      case "replay":
        return await commandReplay(rest);
      case "smoke":
        return await commandSmoke(rest);
      case "render":
        return await commandRender(rest);
      case "publish-images":
        return await commandPublishImages(rest);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        process.stdout.write(USAGE);
        return command === undefined ? 2 : 0;
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError || (err instanceof Error && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))) {
      process.stderr.write(`${formatLogLine(err.message)}\n${USAGE}`);
      return 2;
    }
    // Any other error can carry repo or fixture text, so its message and stack go through the log
    // sanitizer line by line instead of the runtime's raw uncaught error print. Exit 1 as before.
    const text = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
    for (const line of text.split("\n")) process.stderr.write(formatLogLine(line));
    return 1;
  }
}

if (import.meta.main) {
  if (!existsSync(DEFAULT_FIXTURES_DIR)) log(`fixtures not found at ${DEFAULT_FIXTURES_DIR}`);
  process.exit(await main(process.argv.slice(2)));
}
