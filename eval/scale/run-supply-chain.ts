#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "packages/supply-chain/src/cli.ts");
const CACHE = process.env.JEV_EVAL_CACHE ?? join(tmpdir(), "jev-eval-cache");
const SCALE_DIR = join(CACHE, "scale/supply-chain");
const REPOS_DIR = join(SCALE_DIR, "repos");
const TARBALLS_DIR = join(CACHE, "supply-chain/tarballs");
const OUT_DIR = join(SCALE_DIR, "runs");
const TARGET_PER_REPO = 25;
const BUMPS_LIMIT = 25;

interface RepoSpec {
  readonly repo: string;
  readonly slug: string;
  readonly ecosystem: string;
}

const REPOS: readonly RepoSpec[] = [
  { repo: "vitejs/vite", slug: "vitejs_vite", ecosystem: "pnpm + Actions" },
  { repo: "vitest-dev/vitest", slug: "vitest-dev_vitest", ecosystem: "pnpm + Actions" },
  { repo: "honojs/hono", slug: "honojs_hono", ecosystem: "bun/npm + Actions" },
  { repo: "biomejs/biome", slug: "biomejs_biome", ecosystem: "pnpm + Actions" },
  { repo: "prometheus/prometheus", slug: "prometheus_prometheus", ecosystem: "npm/yarn + Actions" },
  { repo: "cli/cli", slug: "cli_cli", ecosystem: "Actions" },
];

const SUPPORTED_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|bun\.lock|yarn\.lock)$|^\.github\/workflows\/[^/]+\.ya?ml$/;

function runAsync(cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const p = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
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

async function packCached(spec: string): Promise<string | null> {
  const safe = spec.replace(/[^a-zA-Z0-9._@-]+/g, "_");
  const dir = join(TARBALLS_DIR, safe);
  mkdirSync(dir, { recursive: true });
  const existing = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  if (existing) return join(dir, existing);
  const r = await runAsync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", dir, spec]);
  if (r.code !== 0) return null;
  const found = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  return found ? join(dir, found) : null;
}

async function fetchBotPrs(repo: string): Promise<any[]> {
  const combined: any[] = [];
  const seen = new Set<number>();
  for (const author of ["app/dependabot", "app/renovate"]) {
    const r = await runAsync("gh", [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "merged",
      "--author",
      author,
      "--limit",
      "60",
      "--json",
      "number,title,author,baseRefOid,headRefOid,mergeCommit,mergedAt,files",
    ]);
    if (r.code !== 0) continue;
    try {
      const arr = JSON.parse(r.stdout);
      for (const pr of arr) {
        if (seen.has(pr.number)) continue;
        seen.add(pr.number);
        const files: string[] = (pr.files ?? []).map((f: any) => f.path);
        if (files.some((p) => SUPPORTED_FILE_RE.test(p))) {
          combined.push(pr);
        }
      }
    } catch (err) {
      console.error(`[supply-chain] ${repo} (${author}): failed to parse gh pr list JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  combined.sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
  return combined.slice(0, TARGET_PER_REPO);
}

async function auditRepo(spec: RepoSpec) {
  const tRepoStart = Date.now();
  mkdirSync(REPOS_DIR, { recursive: true });
  mkdirSync(TARBALLS_DIR, { recursive: true });
  const repoDir = join(REPOS_DIR, `${spec.slug}.git`);
  const repoOut = join(OUT_DIR, spec.slug);
  mkdirSync(repoOut, { recursive: true });

  const prs = await fetchBotPrs(spec.repo);
  if (prs.length === 0) {
    console.log(`[supply-chain] ${spec.repo}: 0 qualifying bot PRs found`);
    return { spec, wallTotalMs: 0, items: [] };
  }

  if (!existsSync(repoDir)) {
    const cl = await runAsync("git", ["clone", "--bare", "--filter=blob:none", `https://github.com/${spec.repo}.git`, repoDir]);
    if (cl.code !== 0) return { spec, error: `clone failed: ${cl.stderr.slice(0, 200)}`, items: [] };
  }

  const fetchRefs = prs.flatMap((pr) => [`+refs/pull/${pr.number}/head:refs/pr/${pr.number}/head`]);
  await runAsync("git", ["-C", repoDir, "fetch", "--no-tags", "origin", ...fetchRefs]);

  const items: any[] = [];
  for (const pr of prs) {
    const prDir = join(repoOut, `pr-${pr.number}`);
    mkdirSync(prDir, { recursive: true });
    const mergeOid: string | undefined = pr.mergeCommit?.oid;
    let baseRev = pr.baseRefOid as string | undefined;
    let headRev = pr.headRefOid as string | undefined;

    if (mergeOid) {
      const p1 = await runAsync("git", ["-C", repoDir, "rev-parse", "--verify", `${mergeOid}^1`]);
      const p2 = await runAsync("git", ["-C", repoDir, "rev-parse", "--verify", `${mergeOid}^2`]);
      if (p1.code === 0 && p2.code === 0) {
        baseRev = p1.stdout.trim();
        headRev = p2.stdout.trim();
      } else if (p1.code === 0) {
        baseRev = p1.stdout.trim();
        headRev = mergeOid;
      }
    }
    if (!baseRev || !headRev) {
      items.push({ number: pr.number, title: pr.title, error: "could not resolve base/head commit" });
      continue;
    }

    const diffRes = await runAsync("git", [
      "-C",
      repoDir,
      "-c",
      "core.quotepath=off",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--full-index",
      `${baseRev}...${headRev}`,
    ]);
    if (diffRes.code !== 0 || diffRes.stdout.trim() === "") {
      items.push({ number: pr.number, title: pr.title, error: "empty or failed diff" });
      continue;
    }
    const diffPath = join(prDir, "pr.diff");
    writeFileSync(diffPath, diffRes.stdout);

    const mbRes = await runAsync("git", ["-C", repoDir, "merge-base", baseRev, headRev]);
    const mergeBase = mbRes.code === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseRev;

    const bumpsRes = await runAsync("bun", [
      CLI,
      "bumps",
      "--limit",
      String(BUMPS_LIMIT),
      "--repo",
      repoDir,
      `--base-rev=${mergeBase}`,
      `--head-rev=${headRev}`,
      "--diff",
      diffPath,
    ]);
    const gaps: string[] = [];
    if (bumpsRes.code === 3) gaps.push("bumps-over-limit");
    else if (bumpsRes.code !== 0) gaps.push("bumps-failed");

    const pkgDiffPath = join(prDir, "packages.diff");
    const evPath = join(prDir, "evidence.jsonl");
    writeFileSync(pkgDiffPath, "");
    writeFileSync(evPath, "");
    let pkgDiffText = "";

    const bumpLines = bumpsRes.code === 0 ? bumpsRes.stdout.trim().split("\n").filter(Boolean) : [];
    for (const line of bumpLines) {
      const [fromSpec, toSpec, fromInt, toInt] = line.split(/\s+/);
      if (!fromSpec || !toSpec || !fromInt || !toInt) continue;
      const atIdx = toSpec.lastIndexOf("@");
      const name = toSpec.slice(0, atIdx);
      const fromVer = fromSpec.slice(fromSpec.lastIndexOf("@") + 1);
      const toVer = toSpec.slice(atIdx + 1);
      const [oldTgz, newTgz] = await Promise.all([packCached(fromSpec), packCached(toSpec)]);
      if (!oldTgz || !newTgz) {
        gaps.push(`npm-pack:${toSpec}`);
        continue;
      }
      const pd = await runAsync("bun", [
        CLI,
        "package-diff",
        "--name",
        name,
        `--from-version=${fromVer}`,
        `--to-version=${toVer}`,
        "--from-tarball",
        oldTgz,
        "--to-tarball",
        newTgz,
        `--from-integrity=${fromInt}`,
        `--to-integrity=${toInt}`,
        "--evidence",
        evPath,
      ]);
      if (pd.code === 3) gaps.push(`integrity:${toSpec}`);
      else if (pd.code !== 0) gaps.push(`package-diff:${toSpec}`);
      else pkgDiffText += pd.stdout;
    }
    writeFileSync(pkgDiffPath, pkgDiffText);

    const outJson = join(prDir, "report.json");
    const gateArgs = [
      CLI,
      "gate",
      "--live",
      "--diff",
      diffPath,
      "--package-diff",
      pkgDiffPath,
      "--repo",
      repoDir,
      `--base-rev=${mergeBase}`,
      `--head-rev=${headRev}`,
      "--evidence",
      evPath,
      "--verify-actions",
      "--xray-on-risk",
      "--json",
      outJson,
      `--title=${pr.title}`,
      `--author=${pr.author?.login ?? "bot"}`,
    ];
    for (const g of gaps) gateArgs.push(`--incomplete=${g}`);

    const t0 = Date.now();
    const gRes = await runAsync("bun", gateArgs);
    const gateMs = Date.now() - t0;
    if (!existsSync(outJson)) {
      items.push({ number: pr.number, title: pr.title, gateMs, error: `gate exit ${gRes.code}: ${gRes.stderr.slice(0, 200)}` });
      continue;
    }
    const rep = JSON.parse(readFileSync(outJson, "utf8"));
    const cost = (rep.jev?.estimatedCostUsd ?? 0) + (rep.xray?.estimatedCostUsd ?? 0);
    const tokens = (rep.jev?.inputTokens ?? 0) + (rep.xray?.inputTokens ?? 0);
    items.push({
      number: pr.number,
      title: pr.title,
      author: pr.author?.login ?? "bot",
      gateMs,
      decision: rep.decision,
      jevStatus: rep.jev?.status ?? "skipped",
      jevBand: rep.jev?.band ?? null,
      jevP: rep.jev?.routingProbability ?? null,
      failClosed: (rep.reasons ?? []).includes("jev:failed-closed"),
      reasons: rep.reasons ?? [],
      hardDenies: (rep.deterministic?.findings ?? []).filter((f: any) => f.severity === "deny").map((f: any) => f.rule),
      reviewRules: [...new Set((rep.deterministic?.findings ?? []).filter((f: any) => f.severity === "review").map((f: any) => f.rule))],
      tokens,
      cost,
    });
  }

  const ok = items.filter((i) => !i.error);
  const clr = ok.filter((i) => i.decision === "auto-merge-safe").length;
  const rev = ok.filter((i) => i.decision === "human-review").length;
  const blk = ok.filter((i) => i.decision === "block-and-escalate").length;
  const fc = ok.filter((i) => i.failClosed).length;
  const jevScored = ok.filter((i) => i.jevStatus === "ok");
  const jevCleared = jevScored.filter((i) => i.jevBand === "clear").length;
  const cost = ok.reduce((s, i) => s + i.cost, 0);
  const lats = ok.map((i) => i.gateMs);
  console.log(
    `[supply-chain] ${spec.repo.padEnd(24)} (${spec.ecosystem.padEnd(18)}) n=${ok.length}/${prs.length} clear=${clr} review=${rev} block=${blk} jevClear=${jevCleared}/${jevScored.length} failClosed=${fc} p50=${percentile(lats, 50)}ms p95=${percentile(lats, 95)}ms cost=$${cost.toFixed(5)}`,
  );
  return { spec, wallTotalMs: Date.now() - tRepoStart, cost, items };
}

if (!process.env.TYPESAFE_API_KEY) {
  console.error("TYPESAFE_API_KEY is required");
  process.exit(2);
}

const tAll = Date.now();
const repoResults: any[] = [];
let idx = 0;
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (idx < REPOS.length) {
      const r = REPOS[idx++]!;
      repoResults.push(await auditRepo(r));
    }
  }),
);

const allItems = repoResults.flatMap((r) => r.items);
const okItems = allItems.filter((i) => !i.error);
const allLat = okItems.map((i) => i.gateMs);
const jevScored = okItems.filter((i) => i.jevStatus === "ok");
const summary = {
  generatedAt: new Date().toISOString(),
  model: "jev-1.14.0",
  repos: repoResults.length,
  totalPrs: okItems.length,
  errors: allItems.filter((i) => i.error).length,
  totalWallSec: Number(((Date.now() - tAll) / 1000).toFixed(1)),
  p50Ms: percentile(allLat, 50),
  p95Ms: percentile(allLat, 95),
  maxMs: allLat.length ? Math.max(...allLat) : 0,
  clear: okItems.filter((i) => i.decision === "auto-merge-safe").length,
  humanReview: okItems.filter((i) => i.decision === "human-review").length,
  blocked: okItems.filter((i) => i.decision === "block-and-escalate").length,
  failClosed: okItems.filter((i) => i.failClosed).length,
  jevScored: jevScored.length,
  jevCleared: jevScored.filter((i) => i.jevBand === "clear").length,
  jevUncertain: jevScored.filter((i) => i.jevBand === "uncertain").length,
  jevFlagged: jevScored.filter((i) => i.jevBand === "flag").length,
  inputTokens: okItems.reduce((s, i) => s + i.tokens, 0),
  totalCostUsd: Number(okItems.reduce((s, i) => s + i.cost, 0).toFixed(6)),
  perRepo: repoResults,
};

writeFileSync(join(import.meta.dir, "supply-chain-results.json"), JSON.stringify(summary, null, 2));
console.log("\n=== SUPPLY-CHAIN SCALE AUDIT SUMMARY ===");
console.log(JSON.stringify({ ...summary, perRepo: undefined }, null, 2));
