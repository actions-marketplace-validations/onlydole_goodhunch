#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "packages/sec-triage/src/cli.ts");
const CACHE = process.env.JEV_EVAL_CACHE ?? join(tmpdir(), "jev-eval-cache");
const SCALE_DIR = join(CACHE, "scale/sec-triage");
const REPOS_DIR = join(SCALE_DIR, "repos");
const WTS_DIR = join(SCALE_DIR, "worktrees");
const OUT_DIR = join(SCALE_DIR, "runs");

interface RepoSpec {
  readonly repo: string;
  readonly slug: string;
  readonly lang: string;
  readonly limit: number;
}

const REPOS: readonly RepoSpec[] = [
  { repo: "vitejs/vite", slug: "vitejs_vite", lang: "TypeScript", limit: 8 },
  { repo: "honojs/hono", slug: "honojs_hono", lang: "TypeScript", limit: 8 },
  { repo: "fastify/fastify", slug: "fastify_fastify", lang: "JavaScript", limit: 8 },
  { repo: "traefik/traefik", slug: "traefik_traefik", lang: "Go", limit: 8 },
  { repo: "aquasecurity/trivy", slug: "aquasecurity_trivy", lang: "Go", limit: 5 },
  { repo: "prometheus/prometheus", slug: "prometheus_prometheus", lang: "Go", limit: 5 },
];

const CODE_HINT_RE = /`[^`\n]+`|\b[\w/-]+\.(?:ts|tsx|js|mjs|cjs|go|rs|py|c|h)\b|\b[a-zA-Z_]\w*\(/;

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

async function resolveVulnerableSha(repoDir: string, repo: string, adv: any): Promise<string | null> {
  const refs: string[] = [
    ...(adv.references ?? []).map((r: any) => (typeof r === "string" ? r : r?.url ?? "")),
    ...(String(adv.description ?? "").match(/https:\/\/github\.com\/[^\s)]+\/commit\/[0-9a-f]{7,40}/g) ?? []),
  ];
  for (const url of refs) {
    const m = new RegExp(`github\\.com/${repo.replace("/", "\\/")}/commit/([0-9a-f]{7,40})`, "i").exec(url);
    if (!m?.[1]) continue;
    const sha = m[1];
    await runAsync("git", ["-C", repoDir, "fetch", "--depth=2", "origin", sha]);
    const par = await runAsync("git", ["-C", repoDir, "rev-parse", "--verify", `${sha}^1`]);
    if (par.code === 0 && par.stdout.trim()) return par.stdout.trim();
  }

  const patched: string | undefined = adv.vulnerabilities?.[0]?.patched_versions;
  if (patched) {
    const vm = /(\d+\.\d+\.\d+)/.exec(patched);
    if (vm?.[1]) {
      for (const tag of [`v${vm[1]}`, vm[1]]) {
        const res = await runAsync("git", ["-C", repoDir, "fetch", "--depth=2", "origin", `refs/tags/${tag}`]);
        if (res.code === 0) {
          const par = await runAsync("git", ["-C", repoDir, "rev-parse", "--verify", "FETCH_HEAD^1"]);
          if (par.code === 0 && par.stdout.trim()) return par.stdout.trim();
        }
      }
    }
  }
  return null;
}

async function auditRepo(spec: RepoSpec) {
  const tRepoStart = Date.now();
  mkdirSync(REPOS_DIR, { recursive: true });
  mkdirSync(WTS_DIR, { recursive: true });
  const repoDir = join(REPOS_DIR, `${spec.slug}.git`);
  const repoOut = join(OUT_DIR, spec.slug);
  mkdirSync(repoOut, { recursive: true });

  const advRes = await runAsync("gh", ["api", `/repos/${spec.repo}/security-advisories?state=published&per_page=30`]);
  if (advRes.code !== 0) return { spec, error: `gh api failed: ${advRes.stderr.slice(0, 200)}`, items: [] };
  const allAdvs = JSON.parse(advRes.stdout) as any[];
  const qualifying = allAdvs.filter((a) => typeof a.description === "string" && CODE_HINT_RE.test(a.description));

  if (!existsSync(repoDir)) {
    const cl = await runAsync("git", ["clone", "--bare", "--filter=blob:none", "--depth=1", `https://github.com/${spec.repo}.git`, repoDir]);
    if (cl.code !== 0) return { spec, error: `clone failed: ${cl.stderr.slice(0, 200)}`, items: [] };
  }

  const items: any[] = [];
  for (const adv of qualifying) {
    if (items.length >= spec.limit) break;
    const sha = await resolveVulnerableSha(repoDir, spec.repo, adv);
    if (!sha) continue;

    const wtDir = join(WTS_DIR, `${spec.slug}@${sha.slice(0, 10)}`);
    if (!existsSync(wtDir)) {
      const wt = await runAsync("git", ["-C", repoDir, "worktree", "add", "--detach", wtDir, sha]);
      if (wt.code !== 0) continue;
    }

    const reportPath = join(repoOut, `${adv.ghsa_id}.md`);
    writeFileSync(reportPath, `# ${adv.summary ?? adv.ghsa_id}\n\n${adv.description ?? ""}\n`);
    const outJson = join(repoOut, `${adv.ghsa_id}.json`);
    const outMd = join(repoOut, `${adv.ghsa_id}.reply.md`);

    const t0 = Date.now();
    const res = await runAsync("bun", [
      CLI,
      "triage",
      reportPath,
      "--repo",
      wtDir,
      "--report-id",
      adv.ghsa_id,
      "--format",
      "json",
      "--out",
      outJson,
      "--template-out",
      outMd,
    ]);
    const wallMs = Date.now() - t0;
    if (!existsSync(outJson)) {
      items.push({ id: adv.ghsa_id, wallMs, error: `exit ${res.code}: ${res.stderr.slice(0, 200)}` });
      continue;
    }
    const parsed = JSON.parse(readFileSync(outJson, "utf8"));
    const r = parsed.result;
    const cits: any[] = r.jev?.citations ?? [];
    const nonProd = cits.filter((c) => /(?:^|\/)(?:test|tests|__tests__|testdata|vendor|docs|examples|mocks)\/|_test\.go$|\.test\./i.test(c.file)).length;
    items.push({
      id: adv.ghsa_id,
      summary: adv.summary,
      sha: sha.slice(0, 10),
      wallMs,
      lane: r.lane,
      band: r.band,
      support: r.supportProbability ?? null,
      decidedBy: r.decidedBy,
      failClosed: r.decidedBy === "fail-closed" || res.code === 3,
      reasons: (r.reasons ?? []).map((x: any) => x.code ?? x),
      windows: cits.length,
      nonProdWindows: nonProd,
      supports: cits.filter((c) => c.verdict === "supports").length,
      contradicts: cits.filter((c) => c.verdict === "contradicts").length,
      unclear: cits.filter((c) => c.verdict === "unclear").length,
      notShown: cits.filter((c) => c.verdict === "not-shown").length,
      tokens: r.jev?.usage?.inputTokens ?? 0,
      cost: r.jev?.usage?.estimatedCostUsd ?? 0,
    });
  }

  const ok = items.filter((i) => !i.error);
  const fast = ok.filter((i) => i.lane === "fast-track-maintainer").length;
  const esc = ok.filter((i) => i.lane === "escalate-deep-review").length;
  const tpl = ok.filter((i) => i.lane === "request-repro-template").length;
  const wins = ok.reduce((s, i) => s + i.windows, 0);
  const nonProd = ok.reduce((s, i) => s + i.nonProdWindows, 0);
  const sup = ok.reduce((s, i) => s + i.supports, 0);
  const cost = ok.reduce((s, i) => s + i.cost, 0);
  const lats = ok.map((i) => i.wallMs);
  console.log(
    `[sec-triage] ${spec.repo.padEnd(24)} (${spec.lang.padEnd(10)}) n=${ok.length} fast=${fast} esc=${esc} tpl=${tpl} wins=${wins}(nonProd ${nonProd}) sup=${sup} p50=${percentile(lats, 50)}ms cost=$${cost.toFixed(5)}`,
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
const allLat = okItems.map((i) => i.wallMs);
const totalWins = okItems.reduce((s, i) => s + i.windows, 0);
const totalNonProd = okItems.reduce((s, i) => s + i.nonProdWindows, 0);
const summary = {
  generatedAt: new Date().toISOString(),
  model: "jev-1.14.0",
  repos: repoResults.length,
  totalAdvisories: okItems.length,
  errors: allItems.filter((i) => i.error).length,
  totalWallSec: Number(((Date.now() - tAll) / 1000).toFixed(1)),
  p50Ms: percentile(allLat, 50),
  p95Ms: percentile(allLat, 95),
  maxMs: allLat.length ? Math.max(...allLat) : 0,
  fastTracked: okItems.filter((i) => i.lane === "fast-track-maintainer").length,
  escalated: okItems.filter((i) => i.lane === "escalate-deep-review").length,
  bouncedToReporter: okItems.filter((i) => i.lane === "request-repro-template").length,
  failClosed: okItems.filter((i) => i.failClosed).length,
  windows: totalWins,
  nonProdWindows: totalNonProd,
  nonProdPct: totalWins ? Number(((100 * totalNonProd) / totalWins).toFixed(1)) : 0,
  supports: okItems.reduce((s, i) => s + i.supports, 0),
  contradicts: okItems.reduce((s, i) => s + i.contradicts, 0),
  unclear: okItems.reduce((s, i) => s + i.unclear, 0),
  notShown: okItems.reduce((s, i) => s + i.notShown, 0),
  inputTokens: okItems.reduce((s, i) => s + i.tokens, 0),
  totalCostUsd: Number(okItems.reduce((s, i) => s + i.cost, 0).toFixed(6)),
  perRepo: repoResults,
};

writeFileSync(join(import.meta.dir, "sec-triage-results.json"), JSON.stringify(summary, null, 2));
console.log("\n=== SEC-TRIAGE SCALE AUDIT SUMMARY ===");
console.log(JSON.stringify({ ...summary, perRepo: undefined }, null, 2));
