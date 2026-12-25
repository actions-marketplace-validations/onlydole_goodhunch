#!/usr/bin/env bun
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isTestPath } from "../../packages/docs-drift/src/deterministic.ts";
const isCodeFile = (p: string) => /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|go|rs|py|rb|sh|bash|zsh|c|cc|cpp|h|hpp|java|kt|cs|swift|yaml|yml|toml|json)$/i.test(p);

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "packages/docs-drift/src/cli.ts");
const CACHE = process.env.JEV_EVAL_CACHE ?? join(tmpdir(), "jev-eval-cache");
const SCALE_DIR = join(CACHE, "scale/docs-drift");
const REPOS_DIR = join(SCALE_DIR, "repos");
const WTS_DIR = join(SCALE_DIR, "worktrees");
const OUT_DIR = join(SCALE_DIR, "runs");
const TARGET_PER_REPO = 25;
const MAX_COST_PER_REPO_USD = 2.0;

interface RepoSpec {
  readonly key: string;
  readonly repo: string;
  readonly lang: string;
  readonly cloneDepth: number;
}

const REPOS: readonly RepoSpec[] = [
  { key: "gh-cli", repo: "cli/cli", lang: "Go", cloneDepth: 160 },
  { key: "uv", repo: "astral-sh/uv", lang: "Rust", cloneDepth: 160 },
  { key: "vite", repo: "vitejs/vite", lang: "TypeScript", cloneDepth: 160 },
  { key: "trivy", repo: "aquasecurity/trivy", lang: "Go", cloneDepth: 160 },
  { key: "prometheus", repo: "prometheus/prometheus", lang: "Go", cloneDepth: 160 },
  { key: "fastapi", repo: "fastapi/fastapi", lang: "Python", cloneDepth: 160 },
  { key: "biome", repo: "biomejs/biome", lang: "Rust/TS", cloneDepth: 160 },
  { key: "pnpm", repo: "pnpm/pnpm", lang: "TypeScript", cloneDepth: 160 },
];

const BOT_RE = /\b(?:dependabot|renovate|github-actions|pre-commit-ci|release-please)\b/i;

function runAsync(cmd: string, args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const p = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d.toString()));
    p.stderr.on("data", (d) => (stderr += d.toString()));
    p.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function auditRepo(spec: RepoSpec) {
  const tRepoStart = Date.now();
  const repoDir = join(REPOS_DIR, spec.key);
  const wtDir = join(WTS_DIR, spec.key);
  const repoOut = join(OUT_DIR, spec.key);
  mkdirSync(REPOS_DIR, { recursive: true });
  mkdirSync(WTS_DIR, { recursive: true });
  mkdirSync(repoOut, { recursive: true });

  if (!existsSync(repoDir)) {
    const clone = await runAsync("git", ["clone", `--depth=${spec.cloneDepth}`, `https://github.com/${spec.repo}.git`, repoDir]);
    if (clone.code !== 0) {
      return { spec, error: `clone failed: ${clone.stderr.slice(0, 200)}`, items: [] };
    }
  }

  const logOut = execFileSync(
    "git",
    ["-C", repoDir, "log", "--first-parent", `-n`, String(spec.cloneDepth - 2), "--format=%H\t%an\t%s"],
    { encoding: "utf8" },
  );
  const commits = logOut
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, author, ...rest] = line.split("\t");
      return { sha: sha!, author: author ?? "", subject: rest.join("\t") };
    });

  const selected: { sha: string; subject: string; diffPath: string }[] = [];
  for (const c of commits) {
    if (selected.length >= TARGET_PER_REPO) break;
    if (BOT_RE.test(c.author) || BOT_RE.test(c.subject)) continue;
    const parentCheck = await runAsync("git", ["-C", repoDir, "rev-parse", "--verify", `${c.sha}^1`]);
    if (parentCheck.code !== 0) continue;
    const namesRes = await runAsync("git", ["-C", repoDir, "diff", "--name-only", `${c.sha}^1`, c.sha]);
    if (namesRes.code !== 0) continue;
    const changed = namesRes.stdout.trim().split("\n").filter(Boolean);
    if (!changed.some((p) => isCodeFile(p) && !isTestPath(p))) continue;
    const diffRes = await runAsync("git", [
      "-C",
      repoDir,
      "-c",
      "core.quotepath=off",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      `${c.sha}^1`,
      c.sha,
    ]);
    if (diffRes.code !== 0 || diffRes.stdout.trim() === "") continue;
    const diffPath = join(repoOut, `${c.sha.slice(0, 10)}.diff`);
    writeFileSync(diffPath, diffRes.stdout);
    selected.push({ sha: c.sha, subject: c.subject, diffPath });
  }

  const items: any[] = [];
  let repoCost = 0;
  for (const item of selected) {
    if (repoCost >= MAX_COST_PER_REPO_USD) break;
    if (!existsSync(wtDir)) {
      const add = await runAsync("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir, item.sha]);
      if (add.code !== 0) continue;
    } else {
      const co = await runAsync("git", ["-C", wtDir, "checkout", "--force", "--detach", item.sha]);
      if (co.code !== 0) continue;
    }
    const outJson = join(repoOut, `${item.sha.slice(0, 10)}.json`);
    const outMd = join(repoOut, `${item.sha.slice(0, 10)}.md`);
    const t0 = Date.now();
    const res = await runAsync("bun", [CLI, "check", "--repo", wtDir, "--diff", item.diffPath, "--json", outJson, "--markdown", outMd]);
    const wallMs = Date.now() - t0;
    if (res.code !== 0 || !existsSync(outJson)) {
      items.push({ sha: item.sha.slice(0, 10), subject: item.subject, wallMs, error: res.stderr.slice(0, 200) });
      continue;
    }
    const rep = JSON.parse(readFileSync(outJson, "utf8"));
    const det = rep.deterministic?.findings ?? [];
    const detErrs = det.filter((f: any) => f.severity === "error");
    const detNotices = det.filter((f: any) => f.severity === "notice");
    const text = (rep.text ?? []).filter((d: any) => d.status !== "not-candidate" && !d.skipped);
    const flags = text.filter((d: any) => (d.decision?.band ?? d.band) === "flag");
    const reviews = text.filter((d: any) => (d.decision?.band ?? d.band) === "uncertain");
    const clears = text.filter((d: any) => (d.decision?.band ?? d.band) === "clear" && d.status !== "failed");
    const dropped = rep.deterministic?.droppedCandidates?.length ?? rep.summary?.droppedCandidates ?? 0;
    const cost = rep.cost?.reportedCostUsd ?? 0;
    const tokens = rep.cost?.reportedInputTokens ?? 0;
    const calls = rep.cost?.calls ?? 0;
    const failOpen = rep.summary?.failedOpen ?? 0;
    repoCost += cost;
    items.push({
      sha: item.sha.slice(0, 10),
      subject: item.subject,
      wallMs,
      detErrors: detErrs.map((f: any) => ({ code: f.code, file: f.file, line: f.line, message: f.message })),
      detNotices: detNotices.length,
      candidates: text.length,
      dropped,
      flags: flags.map((d: any) => ({ doc: d.doc ?? d.file, p: d.probability, top: d.topCheck })),
      reviews: reviews.map((d: any) => ({ doc: d.doc ?? d.file, p: d.probability })),
      clears: clears.length,
      failOpen,
      calls,
      tokens,
      cost,
    });
  }

  const wallTotalMs = Date.now() - tRepoStart;
  const latencies = items.filter((i) => !i.error).map((i) => i.wallMs);
  console.log(
    `[docs-drift] ${spec.repo.padEnd(24)} (${spec.lang.padEnd(10)}) n=${items.length} err=${items.reduce((s, i) => s + (i.detErrors?.length ?? 0), 0)} not=${items.reduce((s, i) => s + (i.detNotices ?? 0), 0)} cands=${items.reduce((s, i) => s + (i.candidates ?? 0), 0)} flags=${items.reduce((s, i) => s + (i.flags?.length ?? 0), 0)} rev=${items.reduce((s, i) => s + (i.reviews?.length ?? 0), 0)} failOpen=${items.reduce((s, i) => s + (i.failOpen ?? 0), 0)} p50=${percentile(latencies, 50)}ms p95=${percentile(latencies, 95)}ms cost=$${repoCost.toFixed(5)} wall=${(wallTotalMs / 1000).toFixed(1)}s`,
  );
  return { spec, wallTotalMs, repoCost, items };
}

if (!process.env.TYPESAFE_API_KEY) {
  console.error("TYPESAFE_API_KEY is required");
  process.exit(2);
}

const tAll = Date.now();
const repoResults: any[] = [];
let idx = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (idx < REPOS.length) {
      const r = REPOS[idx++]!;
      repoResults.push(await auditRepo(r));
    }
  }),
);
const totalWallSec = (Date.now() - tAll) / 1000;
const allItems = repoResults.flatMap((r) => r.items);
const okItems = allItems.filter((i) => !i.error);
const allLat = okItems.map((i) => i.wallMs);
const summary = {
  generatedAt: new Date().toISOString(),
  model: "jev-1.14.0",
  repos: repoResults.length,
  totalPrs: allItems.length,
  cliErrors: allItems.filter((i) => i.error).length,
  totalWallSec: Number(totalWallSec.toFixed(1)),
  p50Ms: percentile(allLat, 50),
  p95Ms: percentile(allLat, 95),
  maxMs: allLat.length ? Math.max(...allLat) : 0,
  detErrors: okItems.reduce((s, i) => s + i.detErrors.length, 0),
  detNotices: okItems.reduce((s, i) => s + i.detNotices, 0),
  candidates: okItems.reduce((s, i) => s + i.candidates, 0),
  droppedCandidates: okItems.reduce((s, i) => s + i.dropped, 0),
  flags: okItems.reduce((s, i) => s + i.flags.length, 0),
  reviews: okItems.reduce((s, i) => s + i.reviews.length, 0),
  clears: okItems.reduce((s, i) => s + i.clears, 0),
  failOpen: okItems.reduce((s, i) => s + i.failOpen, 0),
  jevCalls: okItems.reduce((s, i) => s + i.calls, 0),
  inputTokens: okItems.reduce((s, i) => s + i.tokens, 0),
  totalCostUsd: Number(okItems.reduce((s, i) => s + i.cost, 0).toFixed(6)),
  perRepo: repoResults,
};

mkdirSync(resolve(import.meta.dir), { recursive: true });
writeFileSync(join(import.meta.dir, "docs-drift-results.json"), JSON.stringify(summary, null, 2));
console.log("\n=== DOCS-DRIFT SCALE AUDIT SUMMARY ===");
console.log(JSON.stringify({ ...summary, perRepo: undefined }, null, 2));
