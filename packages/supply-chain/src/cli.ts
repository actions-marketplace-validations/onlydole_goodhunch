#!/usr/bin/env bun
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createLiveJevRunner, runUrl, type JevRunner } from "@goodhunch/core";
import { parseUnifiedDiff, type DiffFile } from "./diff.ts";
import { analyzeDiff, classifyPath } from "./deterministic.ts";
import { buildSupplyChainCheckRun, buildSupplyChainInlineFindings, buildSupplyChainStatus } from "./feedback.ts";
import { createGhActionFetcher, parseActionRepo, type ActionEvidence } from "./action-verify.ts";
import { ApprovalInputError, findMaintainerApproval, type MaintainerApproval } from "./approval.ts";
import { gitBlobSource, gitRevisionBinding, treeBlobSource, type BlobSource } from "./structure.ts";
import type { PackageEvidence } from "./deterministic.ts";
import { DEFAULT_GATE_CONFIG, runGate, type GateConfig } from "./gate.ts";
import { buildPackageDiffDetailed, IntegrityError } from "./package-diff.ts";
import { renderAnnotations, renderMarkdownSummary } from "./report.ts";
import { renderRichSummary, type SummaryContext } from "./summary.ts";
import type { GateReport } from "./gate.ts";
import { DEFAULT_FIXTURE_DIR, loadFixtures, renderReplayMarkdown, runReplay } from "./replay.ts";
import { createHeuristicStubRunner } from "./stub.ts";

export const USAGE_EXIT = 64;

const USAGE = `jev-supply-chain <command> [options]

Commands
  gate     Evaluate one dependency PR diff and exit 0 (auto-merge-safe), 1 (human-review), or 2 (block-and-escalate)
  replay   Shadow-replay the fixture set and report clear rate, recall, tie collapse, and cost
  bumps    Print exact npm version changes parsed from the lockfile, one
           "name@from name@to from-integrity to-integrity" per line,
           and exit 3 when more than --limit (default 50) changes were found
  diff-bumps  Download pinned tarballs in parallel with npm pack --ignore-scripts, verify
           lockfile integrity, and write the package diff, evidence JSONL, and gap list
  package-diff  Verify two pinned tarballs against lockfile integrity and print their content diff.
           Exits 3 when either tarball fails integrity verification. --evidence <path> appends a
           JSON record of the verified pair for the gate's --evidence
  smoke    Call the live Jev API once on a fixture and print real latency and token usage
  render   Render the rich summary from a saved gate report, for the job summary or the sticky comment

Shared options
  --stub              Use the offline heuristic stub runner (never presented as Jev output)
  --live              Require TYPESAFE_API_KEY and call api.typesafe.ai
  --low <p>           Clear threshold (default ${DEFAULT_GATE_CONFIG.low})
  --high <p>          Flag threshold (default ${DEFAULT_GATE_CONFIG.high})
  --timeout-ms <ms>   Jev request timeout (default ${DEFAULT_GATE_CONFIG.timeoutMs})
  --model <name>      Jev model override

Whole-file options (gate and bumps)
  --repo <path>       Load each changed file's before and after copy from this git repository,
                      by the blob ids in a "git diff --full-index" patch
  --tree <dir>        Load blobs by hashing every file under a directory, repeatable
  --base-rev <rev>    With --repo and --head-rev, require each old blob to be <rev>:<path>
  --head-rev <rev>    With --repo and --base-rev, require each new blob to be <rev>:<path>

gate options
  --diff <path>       The PR's unified diff, repeatable, "-" reads stdin
  --package-diff <p>  An npm diff of dependency contents, repeatable
  --action-diff <p>   A pre-fetched unified diff of a bumped GitHub Action, repeatable
  --action-evidence <p>  JSON lines of verified GitHub Action provenance records
  --verify-actions    Verify GitHub Action SHA provenance and fetch compare diffs via gh api
  --title <text>      PR title    --author <login>    --head-ref <ref>    --base-ref <ref>
  --xray              Run leave-one-hunk-out ablation to attribute the risk score
  --xray-on-risk      Run the ablation only when Jev raises behavioral risk (uncertain or flag)
  --incomplete <tag>  Record an input the caller could not collect, repeatable, floors at human-review
  --json <path>       Write the JSON report to a file (stdout prints the Markdown summary instead)
  --summary <path>    Append the rich Markdown summary (defaults to $GITHUB_STEP_SUMMARY when set)
  --check-run <path>  Write the GitHub Checks API check run payload as JSON
  --status-json <path>  Write the Commit Status {state, description} JSON
  --inline-review <path>  Write diff-anchored inline pull request review comments as JSON
  --annotations       Print GitHub workflow annotations (defaults on when GITHUB_ACTIONS=true)
  --annotations-out <path>  Write the annotations to a file instead of stdout, so a workflow can
                      print them after it turns workflow commands back on
  --evidence <path>   JSON lines from package-diff --evidence. Each lockfile bump then needs a
                      record with matching versions and integrity
  --reviews <path>    The PR's reviews as JSON from the GitHub API. A maintainer approval of
                      --head-sha clears human-review (never block-and-escalate)
  --head-sha <sha>    The full head commit the diff was built from
  --maintainer <login>  A login that counts as a maintainer besides the repository owner, repeatable
  --reviewer-permissions <path>  JSON map of reviewer login to repository permission. Reviewers
                      with admin, maintain, or write count as maintainers

Summary context (gate and render), for deep links and the run footer
  --repo-slug <owner/repo>  --run-id <id>  --number <pr>  --server <url>  --head-sha <sha>

render options
  --report <path>     A gate report written by gate --json
  --diff <path>       PR unified diff, repeatable, required for --inline-review
  --out <path>        Write the rich summary here instead of stdout
  --check-run <path>  Write the GitHub Checks API check run payload as JSON
  --status-json <path>  Write the Commit Status {state, description} JSON
  --inline-review <path>  Write diff-anchored inline pull request review comments as JSON

diff-bumps options
  --diff <path>       The PR's unified diff, repeatable
  --limit <n>         Max bumps to process (default 25)
  --concurrency <n>   Parallel package workers (default 6)
  --out <path>        Write the combined package diff here
  --evidence <path>   Write verified tarball evidence JSONL here
  --gaps <path>       Write any collection or integrity gaps here

replay options
  --fixtures <dir>    Fixture directory with manifest.json (default bundled fixtures)
  --json <path>       Write the JSON replay report to a file
  --markdown          Print the Markdown replay table instead of JSON
`;

class UsageError extends Error {}

function numberOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`--${name} must be a number`);
  return parsed;
}

interface RunnerChoice {
  readonly runner: JevRunner | null;
  readonly mode: string;
}

function chooseRunner(flags: { stub?: boolean; live?: boolean }, env: NodeJS.ProcessEnv): RunnerChoice {
  if (flags.stub && flags.live) throw new UsageError("--stub and --live are mutually exclusive");
  if (flags.stub) return { runner: createHeuristicStubRunner(), mode: "stub" };
  const apiKey = env.TYPESAFE_API_KEY;
  if (apiKey !== undefined && apiKey !== "") {
    return {
      runner: createLiveJevRunner({ apiKey, ...(env.TYPESAFE_BASE_URL ? { baseURL: env.TYPESAFE_BASE_URL } : {}) }),
      mode: "live",
    };
  }
  if (flags.live) throw new UsageError("--live requires TYPESAFE_API_KEY");
  return { runner: null, mode: "no-credentials" };
}

function configFrom(values: Record<string, unknown>): Partial<GateConfig> {
  const config: { -readonly [K in keyof GateConfig]?: GateConfig[K] } = {};
  const low = numberOption(values.low as string | undefined, "low");
  const high = numberOption(values.high as string | undefined, "high");
  const timeoutMs = numberOption(values["timeout-ms"] as string | undefined, "timeout-ms");
  if (low !== undefined) config.low = low;
  if (high !== undefined) config.high = high;
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  if (typeof values.model === "string") config.model = values.model;
  const l = config.low ?? DEFAULT_GATE_CONFIG.low;
  const h = config.high ?? DEFAULT_GATE_CONFIG.high;
  if (!(l >= 0 && h <= 1 && l <= h)) throw new UsageError(`expected 0 <= low <= high <= 1, got low=${l}, high=${h}`);
  return config;
}

function readDiff(path: string, stdin: () => string): string {
  return path === "-" ? stdin() : readFileSync(path, "utf8");
}

/**
 * Error text can quote tarball member names, review payloads, or arguments. Escaping control
 * characters keeps each message on one log line, and escaping the second character of `::` and
 * `##[` leaves no workflow command or legacy log command prefix anywhere in it.
 */
export function logSafe(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/(?<=:):/g, "\\u003a")
    .replace(/(?<=#)#(?=\[)/g, "\\u0023");
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin: () => string;
}

const defaultIo: CliIo = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  env: process.env,
  stdin: () => readFileSync(0, "utf8"),
};

const SHARED_OPTIONS = {
  stub: { type: "boolean" },
  live: { type: "boolean" },
  low: { type: "string" },
  high: { type: "string" },
  "timeout-ms": { type: "string" },
  model: { type: "string" },
  json: { type: "string" },
} as const;

const BLOB_OPTIONS = {
  repo: { type: "string" },
  tree: { type: "string", multiple: true },
  "base-rev": { type: "string" },
  "head-rev": { type: "string" },
} as const;

/** Matches what the analysis reads from blobs. A file missing here still works, with its own git calls. */
function filesReadWhole(files: readonly DiffFile[]): DiffFile[] {
  const kinds = new Set(["workflow", "manifest", "lockfile", "source"]);
  return files.filter((f) => !f.binary && (kinds.has(classifyPath(f.path)) || /\.(?:map|d\.[cm]?ts)$/i.test(f.path)));
}

function bindingFrom(
  values: { repo?: string | undefined; "base-rev"?: string | undefined; "head-rev"?: string | undefined },
  files: readonly DiffFile[],
) {
  const base = values["base-rev"];
  const head = values["head-rev"];
  if ((base === undefined) !== (head === undefined)) throw new UsageError("--base-rev and --head-rev go together");
  if (base === undefined || head === undefined) return null;
  if (values.repo === undefined) throw new UsageError("--base-rev and --head-rev need --repo");
  return gitRevisionBinding(values.repo, base, head, filesReadWhole(files));
}

const FULL_SHA1 = /^[0-9a-f]{40}$/;

function readVerifiedDataBlobs(value: unknown, prefix: string): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const clean: Record<string, string> = {};
  for (const [path, blob] of Object.entries(value)) {
    if (path.startsWith(prefix) && typeof blob === "string" && FULL_SHA1.test(blob)) clean[path] = blob;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function readEvidence(path: string): PackageEvidence[] {
  const out: PackageEvidence[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const v = JSON.parse(line) as Record<string, unknown>;
      if (![v.name, v.from, v.to, v.fromIntegrity, v.toIntegrity].every((x) => typeof x === "string")) continue;
      const verifiedDataBlobs = readVerifiedDataBlobs(v.verifiedDataBlobs, `node_modules/${v.name as string}/`);
      const manifestBlob = typeof v.manifestBlob === "string" && FULL_SHA1.test(v.manifestBlob) ? v.manifestBlob : undefined;
      out.push({
        name: v.name as string,
        from: v.from as string,
        to: v.to as string,
        fromIntegrity: v.fromIntegrity as string,
        toIntegrity: v.toIntegrity as string,
        ...(manifestBlob !== undefined ? { manifestBlob } : {}),
        ...(verifiedDataBlobs !== undefined ? { verifiedDataBlobs } : {}),
      });
    } catch {
    }
  }
  return out;
}

function readActionEvidence(path: string): ActionEvidence[] {
  const out: ActionEvidence[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const v = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof v.repo === "string" &&
        typeof v.from === "string" &&
        typeof v.to === "string" &&
        typeof v.reachableFrom === "string" &&
        typeof v.diffIncluded === "boolean"
      ) {
        const validActionEvidence =
          parseActionRepo(v.repo) === v.repo &&
          /^[0-9a-f]{40}$/.test(v.from) &&
          /^[0-9a-f]{40}$/.test(v.to) &&
          v.reachableFrom !== "" &&
          v.diffIncluded;
        const verifiedDataBlobs = validActionEvidence ? readVerifiedDataBlobs(v.verifiedDataBlobs, `actions/${v.repo}/`) : undefined;
        out.push({
          repo: v.repo,
          from: v.from,
          to: v.to,
          reachableFrom: v.reachableFrom,
          diffIncluded: v.diffIncluded,
          ...(verifiedDataBlobs !== undefined ? { verifiedDataBlobs } : {}),
        });
      }
    } catch {
    }
  }
  return out;
}

function blobSourceFrom(values: { repo?: string | undefined; tree?: string[] | undefined }, files: readonly DiffFile[]): BlobSource | null {
  if (values.repo !== undefined && values.tree !== undefined) throw new UsageError("use --repo or --tree, not both");
  if (values.repo !== undefined) return gitBlobSource(values.repo, filesReadWhole(files).flatMap((f) => [f.oldBlob, f.newBlob]));
  if (values.tree !== undefined) return treeBlobSource(...values.tree);
  return null;
}

function readPermissions(path: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

async function gateCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ...SHARED_OPTIONS,
      diff: { type: "string", multiple: true },
      "package-diff": { type: "string", multiple: true },
      "action-diff": { type: "string", multiple: true },
      "action-evidence": { type: "string" },
      "verify-actions": { type: "boolean" },
      title: { type: "string" },
      author: { type: "string" },
      "head-ref": { type: "string" },
      "base-ref": { type: "string" },
      xray: { type: "boolean" },
      "xray-on-risk": { type: "boolean" },
      incomplete: { type: "string", multiple: true },
      summary: { type: "string" },
      "check-run": { type: "string" },
      "status-json": { type: "string" },
      "inline-review": { type: "string" },
      annotations: { type: "boolean" },
      "annotations-out": { type: "string" },
      ...BLOB_OPTIONS,
      reviews: { type: "string" },
      "head-sha": { type: "string" },
      maintainer: { type: "string", multiple: true },
      "reviewer-permissions": { type: "string" },
      evidence: { type: "string" },
      ...CONTEXT_OPTIONS,
    },
    strict: true,
  });
  if (!values.diff || values.diff.length === 0) throw new UsageError("gate requires at least one --diff");
  let approval: MaintainerApproval | null = null;
  if (values.reviews !== undefined) {
    const headSha = values["head-sha"];
    if (headSha === undefined) throw new UsageError("--reviews requires --head-sha");
    try {
      approval = findMaintainerApproval(JSON.parse(readFileSync(values.reviews, "utf8")) as unknown, {
        headSha,
        ...(values.author !== undefined ? { prAuthor: values.author } : {}),
        maintainers: (values.maintainer ?? []).flatMap((m) => m.split(",")),
        ...(values["reviewer-permissions"] !== undefined ? { permissions: readPermissions(values["reviewer-permissions"]) } : {}),
      });
    } catch (error) {
      if (!(error instanceof ApprovalInputError) && !(error instanceof SyntaxError)) throw error;
      io.stderr(`warning: ignoring unreadable --reviews (${logSafe(error.message)})\n`);
      approval = null;
    }
  }
  const config = configFrom(values);
  const { runner, mode } = chooseRunner(values, io.env);
  const diffs = values.diff.map((d) => readDiff(d, io.stdin));
  const prFiles = diffs.flatMap((d) => parseUnifiedDiff(d, "pr"));
  const packageDiffs = (values["package-diff"] ?? []).map((d) => readDiff(d, io.stdin));
  const actionDiffs = (values["action-diff"] ?? []).map((d) => readDiff(d, io.stdin));
  const report = await runGate({
    diffs,
    packageDiffs,
    actionDiffs,
    actionEvidence: values["action-evidence"] !== undefined ? readActionEvidence(values["action-evidence"]) : null,
    actionFetcher: values["verify-actions"] ? createGhActionFetcher({ env: io.env }) : null,
    runner,
    mode,
    config,
    xray: values.xray ? true : values["xray-on-risk"] ? "on-risk" : false,
    inputGaps: values.incomplete ?? [],
    blobs: blobSourceFrom(values, prFiles),
    verifyFile: bindingFrom(values, prFiles),
    evidence: values.evidence !== undefined ? readEvidence(values.evidence) : values.repo !== undefined ? [] : null,
    approval,
    pullRequest: {
      ...(values.title !== undefined ? { title: values.title } : {}),
      ...(values.author !== undefined ? { author: values.author } : {}),
      ...(values["head-ref"] !== undefined ? { headRef: values["head-ref"] } : {}),
      ...(values["base-ref"] !== undefined ? { baseRef: values["base-ref"] } : {}),
    },
  });

  const markdown = renderMarkdownSummary(report);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const ctx = summaryContext(values);
  const richSummary = renderRichSummary(report, ctx);
  const summaryPath = values.summary ?? io.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) appendFileSync(summaryPath, `${richSummary}\n`);
  if (values["check-run"] !== undefined) {
    writeFileSync(values["check-run"], `${JSON.stringify(buildSupplyChainCheckRun(report, richSummary, runUrl(ctx, "#artifacts")), null, 2)}\n`);
  }
  if (values["status-json"] !== undefined) {
    writeFileSync(values["status-json"], `${JSON.stringify(buildSupplyChainStatus(report), null, 2)}\n`);
  }
  if (values["inline-review"] !== undefined) {
    writeFileSync(values["inline-review"], `${JSON.stringify(buildSupplyChainInlineFindings(report, prFiles, ctx), null, 2)}\n`);
  }
  if (values["annotations-out"] !== undefined) {
    writeFileSync(values["annotations-out"], renderAnnotations(report).map((line) => `${line}\n`).join(""));
  } else if (values.annotations ?? io.env.GITHUB_ACTIONS === "true") {
    for (const line of renderAnnotations(report)) io.stdout(`${line}\n`);
  }
  if (values.json) {
    writeFileSync(values.json, json);
    io.stdout(markdown);
  } else {
    io.stdout(json);
  }
  return report.exitCode;
}

const CONTEXT_OPTIONS = {
  "repo-slug": { type: "string" },
  "run-id": { type: "string" },
  number: { type: "string" },
  server: { type: "string" },
} as const;

function summaryContext(values: Record<string, unknown>): SummaryContext {
  const str = (k: string) => (typeof values[k] === "string" && values[k] !== "" ? (values[k] as string) : undefined);
  const number = str("number");
  if (number !== undefined && !/^[1-9][0-9]{0,9}$/.test(number)) throw new UsageError("--number must be a pull request number");
  const ctx: { -readonly [K in keyof SummaryContext]?: SummaryContext[K] } = {};
  const repo = str("repo-slug");
  const runId = str("run-id");
  const server = str("server");
  const headSha = str("head-sha");
  if (repo !== undefined) ctx.repo = repo;
  if (runId !== undefined) ctx.runId = runId;
  if (server !== undefined) ctx.server = server;
  if (headSha !== undefined) ctx.headSha = headSha;
  if (number !== undefined) ctx.number = Number(number);
  return ctx;
}

function readGateReport(path: string): GateReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new UsageError(`--report must be a readable JSON gate report (${err instanceof Error ? err.message : String(err)})`);
  }
  const r = parsed as Partial<GateReport> | null;
  const ok =
    typeof r === "object" &&
    r !== null &&
    r.tool === "@goodhunch/supply-chain" &&
    r.schemaVersion === 1 &&
    (r.decision === "auto-merge-safe" || r.decision === "human-review" || r.decision === "block-and-escalate") &&
    Array.isArray(r.reasons) &&
    typeof r.deterministic === "object" &&
    r.deterministic !== null &&
    Array.isArray(r.deterministic.findings) &&
    Array.isArray(r.deterministic.files) &&
    Array.isArray(r.deterministic.bumps) &&
    Array.isArray(r.deterministic.workflowDetails) &&
    typeof r.jev === "object" &&
    r.jev !== null &&
    typeof r.pullRequest === "object";
  if (!ok) throw new UsageError("--report is not a supply-chain gate report with schemaVersion 1");
  return r as GateReport;
}

async function renderCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      report: { type: "string" },
      diff: { type: "string", multiple: true },
      out: { type: "string" },
      "check-run": { type: "string" },
      "status-json": { type: "string" },
      "inline-review": { type: "string" },
      "head-sha": { type: "string" },
      ...CONTEXT_OPTIONS,
    },
    strict: true,
  });
  if (values.report === undefined) throw new UsageError("render requires --report");
  const report = readGateReport(values.report);
  const ctx = summaryContext(values);
  const markdown = renderRichSummary(report, ctx);
  if (values.out !== undefined) writeFileSync(values.out, markdown);
  if (values["check-run"] !== undefined) {
    writeFileSync(values["check-run"], `${JSON.stringify(buildSupplyChainCheckRun(report, markdown, runUrl(ctx, "#artifacts")), null, 2)}\n`);
  }
  if (values["status-json"] !== undefined) {
    writeFileSync(values["status-json"], `${JSON.stringify(buildSupplyChainStatus(report), null, 2)}\n`);
  }
  if (values["inline-review"] !== undefined) {
    if (!values.diff || values.diff.length === 0) throw new UsageError("render --inline-review requires --diff");
    const parsedPrDiff = values.diff.flatMap((d) => parseUnifiedDiff(readDiff(d, io.stdin), "pr"));
    writeFileSync(values["inline-review"], `${JSON.stringify(buildSupplyChainInlineFindings(report, parsedPrDiff, ctx), null, 2)}\n`);
  }
  if (values.out === undefined && values["check-run"] === undefined && values["status-json"] === undefined && values["inline-review"] === undefined) {
    io.stdout(markdown);
  }
  return 0;
}

async function replayCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { ...SHARED_OPTIONS, fixtures: { type: "string" }, markdown: { type: "boolean" } },
    strict: true,
  });
  const config = configFrom(values);
  const { runner, mode } = chooseRunner(values, io.env);
  if (runner === null) {
    throw new UsageError("replay needs --stub or TYPESAFE_API_KEY; without Jev every sample fails closed");
  }
  const fixtures = loadFixtures(values.fixtures ?? DEFAULT_FIXTURE_DIR);
  const report = await runReplay({ fixtures, runner, mode, config });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.json) writeFileSync(values.json, json);
  io.stdout(values.markdown ? renderReplayMarkdown(report) : values.json ? renderReplayMarkdown(report) : json);
  return 0;
}

async function bumpsCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { diff: { type: "string", multiple: true }, limit: { type: "string" }, ...BLOB_OPTIONS },
    strict: true,
  });
  if (!values.diff || values.diff.length === 0) throw new UsageError("bumps requires at least one --diff");
  const limit = numberOption(values.limit, "limit") ?? 50;
  const files = values.diff.flatMap((d) => parseUnifiedDiff(readDiff(d, io.stdin)));
  const seen = new Set<string>();
  for (const bump of analyzeDiff(files, { blobs: blobSourceFrom(values, files), verifyFile: bindingFrom(values, files) }).bumps) {
    if (bump.source !== "lockfile") continue;
    const sri = (value: string | null | undefined) => (value ? value.trim().split(/\s+/).join(",") : "-");
    const line = `${bump.name}@${bump.from} ${bump.name}@${bump.to} ${sri(bump.fromIntegrity)} ${sri(bump.integrity)}`;
    if (seen.has(line)) continue;
    seen.add(line);
    if (seen.size > limit) {
      io.stderr(`bumps: truncated at --limit ${limit}\n`);
      return 3;
    }
    io.stdout(`${line}\n`);
  }
  return 0;
}

const SAFE_NPM_SPEC = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/;

async function npmPackTarball(spec: string, destDir: string): Promise<string | null> {
  if (!SAFE_NPM_SPEC.test(spec)) return null;
  mkdirSync(destDir, { recursive: true });
  const proc = Bun.spawn(["npm", "pack", "--ignore-scripts", "--silent", "--pack-destination", destDir, spec], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) return null;
  const tgz = readdirSync(destDir).find((f) => f.endsWith(".tgz"));
  return tgz === undefined ? null : join(destDir, tgz);
}

interface ParsedBumpTask {
  readonly name: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly fromSpec: string;
  readonly toSpec: string;
  readonly fromIntegrity: string;
  readonly toIntegrity: string;
}

async function diffBumpsCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      diff: { type: "string", multiple: true },
      limit: { type: "string" },
      concurrency: { type: "string" },
      out: { type: "string" },
      evidence: { type: "string" },
      gaps: { type: "string" },
      ...BLOB_OPTIONS,
    },
    strict: true,
  });
  if (!values.diff || values.diff.length === 0) throw new UsageError("diff-bumps requires at least one --diff");
  if (!values.out || !values.evidence || !values.gaps) {
    throw new UsageError("diff-bumps requires --out, --evidence, and --gaps");
  }
  const limit = numberOption(values.limit, "limit") ?? 25;
  const concurrency = Math.max(1, Math.min(numberOption(values.concurrency, "concurrency") ?? 6, 16));
  const files = values.diff.flatMap((d) => parseUnifiedDiff(readDiff(d, io.stdin)));
  const tasks: ParsedBumpTask[] = [];
  const seen = new Set<string>();
  const gaps: string[] = [];

  try {
    for (const bump of analyzeDiff(files, { blobs: blobSourceFrom(values, files), verifyFile: bindingFrom(values, files) }).bumps) {
      if (bump.source !== "lockfile") continue;
      const sri = (value: string | null | undefined) => (value ? value.trim().split(/\s+/).join(",") : "-");
      const fromIntegrity = sri(bump.fromIntegrity);
      const toIntegrity = sri(bump.integrity);
      const fromSpec = `${bump.name}@${bump.from}`;
      const toSpec = `${bump.name}@${bump.to}`;
      const dedupeKey = `${fromSpec} ${toSpec} ${fromIntegrity} ${toIntegrity}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (seen.size > limit) {
        gaps.push("bumps-over-limit");
        io.stderr(`diff-bumps: truncated at --limit ${limit}\n`);
        break;
      }
      tasks.push({
        name: bump.name,
        fromVersion: bump.from,
        toVersion: bump.to,
        fromSpec,
        toSpec,
        fromIntegrity,
        toIntegrity,
      });
    }
  } catch (err) {
    gaps.push("bumps-failed");
    io.stderr(`diff-bumps: ${logSafe(err instanceof Error ? err.message : String(err))}\n`);
  }

  interface TaskResult {
    readonly diff: string;
    readonly evidence: string | null;
    readonly gap: string | null;
  }
  const results: (TaskResult | undefined)[] = new Array(tasks.length);
  const rootWork = mkdtempSync(join(tmpdir(), "goodhunch-diff-bumps-"));
  try {
    let cursor = 0;
    const workers = Math.min(concurrency, tasks.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (true) {
          const i = cursor++;
          if (i >= tasks.length) return;
          const task = tasks[i]!;
          const work = join(rootWork, `pkg-${i}`);
          const [oldTgz, newTgz] = await Promise.all([
            npmPackTarball(task.fromSpec, join(work, "old")),
            npmPackTarball(task.toSpec, join(work, "new")),
          ]);
          if (oldTgz === null || newTgz === null) {
            results[i] = { diff: "", evidence: null, gap: `npm-pack:${task.toSpec}` };
            continue;
          }
          try {
            const built = buildPackageDiffDetailed({
              name: task.name,
              fromTarball: oldTgz,
              toTarball: newTgz,
              fromIntegrity: task.fromIntegrity,
              toIntegrity: task.toIntegrity,
              fromVersion: task.fromVersion,
              toVersion: task.toVersion,
            });
            const record: Record<string, unknown> = {
              name: task.name,
              from: task.fromVersion,
              to: task.toVersion,
              fromIntegrity: task.fromIntegrity,
              toIntegrity: task.toIntegrity,
              manifestBlob: built.manifestBlob,
            };
            if (Object.keys(built.verifiedDataBlobs).length > 0) record.verifiedDataBlobs = built.verifiedDataBlobs;
            results[i] = { diff: built.diff, evidence: JSON.stringify(record), gap: null };
          } catch (err) {
            io.stderr(`diff-bumps: ${logSafe(err instanceof Error ? err.message : String(err))}\n`);
            results[i] = {
              diff: "",
              evidence: null,
              gap: `${err instanceof IntegrityError ? "integrity" : "package-diff"}:${task.toSpec}`,
            };
          }
        }
      }),
    );
  } finally {
    rmSync(rootWork, { recursive: true, force: true });
  }

  const diffChunks: string[] = [];
  const evidenceLines: string[] = [];
  for (const r of results) {
    if (r === undefined) continue;
    if (r.diff !== "") diffChunks.push(r.diff);
    if (r.evidence !== null) evidenceLines.push(r.evidence);
    if (r.gap !== null) gaps.push(r.gap);
  }
  writeFileSync(values.out, diffChunks.join(""));
  writeFileSync(values.evidence, evidenceLines.length > 0 ? `${evidenceLines.join("\n")}\n` : "");
  writeFileSync(values.gaps, gaps.length > 0 ? `${gaps.join("\n")}\n` : "");
  return 0;
}

async function packageDiffCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      "from-tarball": { type: "string" },
      "to-tarball": { type: "string" },
      "from-integrity": { type: "string" },
      "to-integrity": { type: "string" },
      "from-version": { type: "string" },
      "to-version": { type: "string" },
      evidence: { type: "string" },
    },
    strict: true,
  });
  const name = values.name;
  const fromVersion = values["from-version"];
  const toVersion = values["to-version"];
  const fromTarball = values["from-tarball"];
  const toTarball = values["to-tarball"];
  const fromIntegrity = values["from-integrity"];
  const toIntegrity = values["to-integrity"];
  if (!name || !fromTarball || !toTarball || !fromIntegrity || !toIntegrity || !fromVersion || !toVersion) {
    throw new UsageError(
      "package-diff requires --name, --from-tarball, --to-tarball, --from-integrity, --to-integrity, --from-version, and --to-version",
    );
  }
  try {
    const built = buildPackageDiffDetailed({ name, fromTarball, toTarball, fromIntegrity, toIntegrity, fromVersion, toVersion });
    io.stdout(built.diff);
    if (values.evidence !== undefined) {
      const record: Record<string, unknown> = {
        name,
        from: fromVersion,
        to: toVersion,
        fromIntegrity,
        toIntegrity,
        manifestBlob: built.manifestBlob,
      };
      if (Object.keys(built.verifiedDataBlobs).length > 0) record.verifiedDataBlobs = built.verifiedDataBlobs;
      appendFileSync(values.evidence, `${JSON.stringify(record)}\n`);
    }
    return 0;
  } catch (err) {
    io.stderr(`package-diff: ${logSafe(err instanceof Error ? err.message : String(err))}\n`);
    return err instanceof IntegrityError ? 3 : 1;
  }
}

async function smokeCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { ...SHARED_OPTIONS, fixture: { type: "string" }, fixtures: { type: "string" } },
    strict: true,
  });
  if (values.stub) throw new UsageError("smoke only runs against the live API");
  const { runner, mode } = chooseRunner({ live: true }, io.env);
  const fixtures = loadFixtures(values.fixtures ?? DEFAULT_FIXTURE_DIR);
  const id = values.fixture ?? "npm-patch-ms";
  const fixture = fixtures.find((f) => f.id === id);
  if (fixture === undefined) throw new UsageError(`unknown fixture ${id}`);
  const report = await runGate({
    diffs: fixture.diffTexts,
    packageDiffs: fixture.packageDiffTexts,
    actionDiffs: fixture.actionDiffTexts,
    actionEvidence: fixture.actionEvidence ?? null,
    blobs: fixture.blobs,
    runner,
    mode,
    config: { ...configFrom(values), jevOnHardDeny: true },
    pullRequest: { title: fixture.title, author: fixture.author },
  });
  const result = {
    fixture: fixture.id,
    endpoint: io.env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai",
    status: report.jev.status,
    model: report.jev.model,
    requestId: report.jev.requestId,
    latencyMs: report.jev.latencyMs,
    inputTokens: report.jev.inputTokens,
    outputTokens: report.jev.outputTokens,
    estimatedCostUsd: report.jev.estimatedCostUsd,
    routingProbability: report.jev.routingProbability,
    decision: report.decision,
    error: report.jev.error,
  };
  io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  return report.jev.status === "ok" ? 0 : 1;
}

export async function main(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    const wantsHelp =
      command === "help" || command === "--help" || command === "-h" || (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h"));
    if (command === undefined || wantsHelp) {
      io.stdout(USAGE);
      return command === undefined ? USAGE_EXIT : 0;
    }
    if (command === "gate") return await gateCommand(rest, io);
    if (command === "replay") return await replayCommand(rest, io);
    if (command === "bumps") return await bumpsCommand(rest, io);
    if (command === "diff-bumps") return await diffBumpsCommand(rest, io);
    if (command === "smoke") return await smokeCommand(rest, io);
    if (command === "package-diff") return await packageDiffCommand(rest, io);
    if (command === "render") return await renderCommand(rest, io);
    throw new UsageError(`unknown command ${command}`);
  } catch (err) {
    if (err instanceof UsageError || (err instanceof TypeError && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))) {
      io.stderr(`error: ${logSafe(err.message)}\n\n${USAGE}`);
      return USAGE_EXIT;
    }
    throw err;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
