#!/usr/bin/env bun
// Builds docs/assets/site-data.json, the one data file behind every number on the GitHub Pages
// site. Each value comes from a checked-in file: the eval/scale result JSON, the eval READMEs, the
// fixtures, the demo captures, or the annotated overlay PNGs in docs/assets. Nothing here calls
// Jev or the network.
//
//   bun demo/site-data.ts          rewrite docs/assets/site-data.json
//   bun demo/site-data.ts --check  exit 1 when the checked-in file is stale
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JEV_INPUT_USD_PER_MILLION, type BoxCoordinates } from "../packages/core/src/index.ts";
import {
  analyzeScreenshotPair,
  annotatePng,
  VISUAL_CHECK_KEYS,
  type VisualCheckKey,
  type VisualDriftResult,
} from "../packages/docs-drift/src/index.ts";
import { indexRepo, loadSecurityPolicy, readReportFile, verifyReport } from "../packages/sec-triage/src/index.ts";
import { EXIT_CODES, type RiskTier } from "../packages/supply-chain/src/index.ts";

export const SITE_DATA_PATH = "docs/assets/site-data.json";
export const PARITY_MANIFEST_PATH = ".github/docs-drift-asset-parity.json";

export interface RecordedCheck {
  readonly key: VisualCheckKey;
  readonly probability: number;
  /** Indexes into the pixel-diff regions image-diff.ts finds for the screen, largest first. */
  readonly regions: readonly number[];
}

export interface ScreenSpec {
  readonly id: string;
  readonly title: string;
  readonly tab: string;
  readonly change: string;
  /** Strings that must appear in `evidenceFile`, so the caption can't drift from the demo. */
  readonly evidence: readonly string[];
  readonly evidenceFile: string;
  /** What the annotated PNG in docs/assets shows. Empty for a screen with no overlay. */
  readonly recorded: readonly RecordedCheck[];
}

/**
 * Each `recorded` entry is read off docs/assets/docs__img__<id>.annotated.png. buildSiteData
 * re-renders every overlay from these values with annotatePng, the code that wrote the PNGs, and
 * fails unless the bytes match the checked-in file. A wrong score or box can't pass.
 */
export const SCREENS: readonly ScreenSpec[] = [
  {
    id: "cluster-settings",
    title: "Cluster Settings",
    tab: "Renamed buttons",
    change: "Reset defaults became Discard draft, and Save settings became Apply & Reload.",
    evidence: [
      '-      <button className="btn-secondary">Reset defaults</button>',
      '-      <button className="btn-primary">Save settings</button>',
      '+      <button className="btn-secondary">Discard draft</button>',
      '+      <button className="btn-primary">Apply & Reload</button>',
    ],
    evidenceFile: "demo/ui-drift/pr.diff",
    recorded: [{ key: "changed_label", probability: 0.99, regions: [0] }],
  },
  {
    id: "deploy-form",
    title: "Deploy Service",
    tab: "Clipped button",
    change: "The Start rolling deployment button clips its label, and the subtitle and digest label fade into the background.",
    evidence: [
      'style="width:128px;overflow:hidden;white-space:nowrap;text-overflow:clip;text-align:left">Start rolling deployment',
      '<div class="subtitle" style="color:#1e293b">Roll out a verified container digest</div>',
      '<label style="color:#1e293b">Container image digest</label>',
    ],
    evidenceFile: "demo/capture-ui-screenshots.ts",
    recorded: [
      { key: "truncated_text", probability: 0.98, regions: [0] },
      { key: "contrast_regression", probability: 0.96, regions: [1, 2] },
    ],
  },
  {
    id: "overview",
    title: "Cluster Overview",
    tab: "Layout shift",
    change: "A maintenance banner pushes the header down, and the API latency card and recent events panel are gone.",
    evidence: [
      "<strong>Maintenance window scheduled Sunday 02:00 UTC</strong>",
      '<div class="card"><div class="card-label">API Latency</div>',
      '<div class="card-label">Recent Events</div>',
    ],
    evidenceFile: "demo/capture-ui-screenshots.ts",
    recorded: [{ key: "layout_shift", probability: 0.99, regions: [0, 1, 3, 4] }],
  },
  {
    id: "audit-log",
    title: "Audit Log",
    tab: "Unchanged",
    change: "Nothing changed. The capture matches the stored screenshot byte for byte, so Jev never runs.",
    evidence: ['id: "unchanged-control"', 'filename: "docs/img/audit-log.png"'],
    evidenceFile: "demo/capture-ui-screenshots.ts",
    recorded: [],
  },
];

interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SiteData {
  readonly $comment: string;
  readonly text: Readonly<Record<string, string>>;
  readonly visual: {
    readonly checks: readonly VisualCheckKey[];
    readonly source: string;
    readonly screens: readonly {
      readonly id: string;
      readonly title: string;
      readonly tab: string;
      readonly change: string;
      readonly identical: boolean;
      readonly pixelDiffRegions: number;
      readonly overlay: string | null;
      readonly flagged: readonly { readonly key: VisualCheckKey; readonly probability: string; readonly box: Box }[];
    }[];
    readonly liveRun: {
      readonly source: string;
      readonly model: string;
      readonly screens: number;
      readonly cost: string;
      readonly layoutShift: string;
    };
  };
  readonly supplyChain: Readonly<Record<"risky" | "clean", SupplyChainCase>> & {
    readonly liveReplay: { readonly source: string; readonly matched: number; readonly total: number };
  };
  readonly secTriage: {
    readonly hono: {
      readonly title: string;
      readonly source: string;
      readonly file: string;
      readonly symbol: string;
      readonly lines: string;
      readonly lane: string;
      readonly windows: number;
      readonly nonProductWindows: number;
      readonly defines: string;
      readonly shown: string;
      readonly impacts: readonly string[];
      readonly cost: string;
    };
    readonly unverified: {
      readonly title: string;
      readonly source: string;
      readonly lane: string;
      readonly pathsCited: number;
      readonly missingPaths: readonly string[];
      readonly symbolsCited: number;
      readonly missingSymbols: readonly string[];
      readonly reproSection: boolean;
      /** True when a repro block is a shell, HTTP, or script block, whether or not it's concrete. */
      readonly reproExecutable: boolean;
      readonly reproConcrete: boolean;
      readonly note: string;
    };
  };
}

interface SupplyChainCase {
  readonly title: string;
  readonly source: string;
  readonly file: string;
  readonly lines: readonly { readonly kind: "add" | "del" | "ctx"; readonly text: string }[];
  readonly decision: RiskTier;
  readonly exitCode: number;
  readonly groundTruthPositive: boolean;
  readonly provenance: string;
}

function readText(root: string, path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function readJson<T>(root: string, path: string): T {
  return JSON.parse(readText(root, path)) as T;
}

function readBytes(root: string, path: string): Uint8Array {
  return new Uint8Array(readFileSync(join(root, path)));
}

/** Pulls values out of prose with a pattern, and fails when the file no longer says it. */
function quote(root: string, path: string, pattern: RegExp): RegExpMatchArray {
  const match = readText(root, path).match(pattern);
  if (match === null) throw new Error(`${path} no longer matches ${pattern}`);
  return match;
}

function usd(value: number, digits: number): string {
  return `$${value.toFixed(digits)}`;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function unionBox(boxes: readonly BoxCoordinates[]): BoxCoordinates {
  return {
    top: Math.min(...boxes.map((b) => b.top)),
    left: Math.min(...boxes.map((b) => b.left)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
    right: Math.max(...boxes.map((b) => b.right)),
  };
}

function buildVisual(root: string, specs: readonly ScreenSpec[]): SiteData["visual"] {
  const screens = specs.map((spec) => {
    const evidence = readText(root, spec.evidenceFile);
    for (const needle of spec.evidence) {
      if (!evidence.includes(needle)) throw new Error(`${spec.id}: ${spec.evidenceFile} no longer contains ${needle}`);
    }
    const imagePath = `docs/img/${spec.id}.png`;
    const stored = readBytes(root, `demo/ui-drift/repo/${imagePath}`);
    const fresh = readBytes(root, `demo/ui-drift/fresh/${imagePath}`);
    const deterministic = analyzeScreenshotPair({ doc: "docs/ui-guide.md", line: 1, imagePath, stored, fresh });
    const regions = deterministic.pixelDiff?.regions ?? [];
    const flagged = spec.recorded.map((check) => {
      const picked = check.regions.map((i) => {
        const region = regions[i];
        if (region === undefined) throw new Error(`${spec.id}: no pixel-diff region ${i}`);
        return region.box;
      });
      return { check, box: unionBox(picked) };
    });

    let overlay: string | null = null;
    if (flagged.length > 0) {
      overlay = `assets/docs__img__${spec.id}.annotated.png`;
      const result: VisualDriftResult = {
        doc: "docs/ui-guide.md",
        line: 1,
        imagePath,
        status: "scored",
        decision: { band: "flag", reason: "recorded overlay" } as VisualDriftResult["decision"],
        probability: Math.max(...flagged.map((f) => f.check.probability)),
        deterministic,
        checks: flagged.map(({ check, box }) => ({
          key: check.key,
          probability: check.probability,
          decision: { band: "flag", reason: "recorded overlay" } as VisualDriftResult["decision"],
          box,
          boxConfidence: null,
          boxError: null,
        })),
        meta: { checks: null, boxes: null },
        latencyMs: 0,
        error: null,
      };
      const rendered = annotatePng(fresh, result);
      const recorded = readBytes(root, `docs/${overlay}`);
      if (Buffer.compare(Buffer.from(rendered), Buffer.from(recorded)) !== 0) {
        throw new Error(`${spec.id}: re-rendering the recorded scores and boxes doesn't reproduce docs/${overlay}`);
      }
    } else if (!deterministic.identical) {
      throw new Error(`${spec.id}: has no recorded overlay but the capture changed`);
    }

    return {
      id: spec.id,
      title: spec.title,
      tab: spec.tab,
      change: spec.change,
      identical: deterministic.identical,
      pixelDiffRegions: regions.length,
      overlay,
      flagged: flagged.map(({ check, box }) => ({
        key: check.key,
        probability: check.probability.toFixed(2),
        box: {
          left: round4(box.left),
          top: round4(box.top),
          width: round4(box.right - box.left),
          height: round4(box.bottom - box.top),
        },
      })),
    };
  });

  const v4 = "eval/v4/README.md";
  const model = quote(root, v4, /This report records live `(jev-[\d.]+)` verification/)[1]!;
  const run = quote(root, v4, /\| (\d+) Chrome UI screens \| [^|]+\| n\/a \| \d+ \/ \d+ caught, \d+ \/ \d+ skipped \((\$[\d.]+)\) \|/);
  const layoutShift = quote(root, v4, /`p = ([\d.]+)` on layout shift/)[1]!;
  return {
    checks: [...VISUAL_CHECK_KEYS],
    source: "docs/assets/docs__img__*.annotated.png",
    screens,
    liveRun: { source: v4, model, screens: Number(run[1]), cost: run[2]!, layoutShift },
  };
}

interface Manifest {
  readonly fixtures: readonly {
    readonly id: string;
    readonly title: string;
    readonly groundTruthPositive: boolean;
    readonly expectedDecision: RiskTier;
    readonly provenance: string;
  }[];
}

function diffHunkLines(diff: string, file: string, limit: number): SupplyChainCase["lines"] {
  const start = diff.indexOf(`diff --git a/${file} b/${file}`);
  if (start === -1) throw new Error(`package diff has no section for ${file}`);
  const next = diff.indexOf("\ndiff --git ", start + 1);
  const section = diff.slice(start, next === -1 ? undefined : next).split("\n");
  const firstHunk = section.findIndex((l) => l.startsWith("@@"));
  const lines: { kind: "add" | "del" | "ctx"; text: string }[] = [];
  for (const line of section.slice(firstHunk + 1)) {
    if (line.startsWith("@@") || lines.length >= limit) break;
    if (line.startsWith("\\")) continue;
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
    lines.push({ kind, text: line.slice(1) });
  }
  while (lines.length > 0 && lines.at(-1)!.text.trim() === "" && lines.at(-1)!.kind === "ctx") lines.pop();
  return lines;
}

function buildSupplyChain(root: string): SiteData["supplyChain"] {
  const manifestPath = "packages/supply-chain/fixtures/manifest.json";
  const manifest = readJson<Manifest>(root, manifestPath);
  const pick = (id: string, file: string, limit: number): SupplyChainCase => {
    const fixture = manifest.fixtures.find((f) => f.id === id);
    if (fixture === undefined) throw new Error(`${manifestPath} has no fixture ${id}`);
    const diffPath = `packages/supply-chain/fixtures/${id}/package.diff`;
    return {
      title: fixture.title.replace(/^chore\(deps\): /, ""),
      source: diffPath,
      file: file.replace(/^node_modules\//, ""),
      lines: diffHunkLines(readText(root, diffPath), file, limit),
      decision: fixture.expectedDecision,
      exitCode: EXIT_CODES[fixture.expectedDecision],
      groundTruthPositive: fixture.groundTruthPositive,
      provenance: fixture.provenance,
    };
  };
  const v4 = "eval/v4/README.md";
  const live = quote(root, v4, /\| `supply-chain` \| (\d+) bundled fixtures \| Live expected decision matches \/ Brier score \| [^|]+ \| (\d+) \/ (\d+) \(/);
  if (live[1] !== live[3]) throw new Error(`${v4} fixture count doesn't match its live replay total`);
  if (manifest.fixtures.length !== Number(live[1])) throw new Error(`${v4} counts ${live[1]} fixtures, and ${manifestPath} has ${manifest.fixtures.length}`);
  return {
    risky: pick("unexpected-telemetry", "node_modules/@jev-fixtures/tiny-date-fmt/lib/usage.js", 17),
    clean: pick("npm-patch-ms", "node_modules/ms/index.js", 7),
    liveReplay: { source: v4, matched: Number(live[2]), total: Number(live[3]) },
  };
}

interface SecTriageScale {
  readonly perRepo: readonly {
    readonly spec: { readonly repo: string };
    readonly items: readonly {
      readonly id: string;
      readonly summary: string;
      readonly lane: string;
      readonly windows: number;
      readonly nonProdWindows: number;
      readonly costUsd: number;
    }[];
  }[];
}

function buildSecTriage(root: string): SiteData["secTriage"] {
  const scalePath = "eval/scale/sec-triage-results.json";
  const scale = readJson<SecTriageScale>(root, scalePath);
  const id = "GHSA-46wx-v44x-9hh2";
  const repoEntry = scale.perRepo.find((r) => r.items.some((i) => i.id === id));
  const item = repoEntry?.items.find((i) => i.id === id);
  if (repoEntry === undefined || item === undefined) throw new Error(`${scalePath} has no ${id}`);
  const readme = "eval/scale/README.md";
  const m = quote(
    root,
    readme,
    /`GHSA-46wx-v44x-9hh2` pointed straight at `([^`:]+):(\d+)-(\d+)` \(`defines = ([\d.]+)`, `shown = ([\d.]+)`, `matches = [\d.]+`, `reaches = [\d.]+`, `impacts = \[([\d.]+), ([\d.]+)\]`\)/,
  );
  const symbol = item.summary.match(/^`([^`]+)`/)?.[1];
  if (symbol === undefined) throw new Error(`${scalePath} summary for ${id} doesn't start with a symbol`);

  const fixtures = "packages/sec-triage/fixtures";
  const reportId = "09-user-repository-sqli";
  const labels = readJson<{ reports: readonly { id: string; expectedLane: string; note: string }[] }>(root, `${fixtures}/labels.json`);
  const label = labels.reports.find((r) => r.id === reportId);
  if (label === undefined) throw new Error(`labels.json has no ${reportId}`);
  const repo = indexRepo(join(root, fixtures, "repo"));
  const policy = loadSecurityPolicy(repo, join(root, fixtures, "repo/SECURITY.md"));
  const report = readReportFile(join(root, fixtures, "reports", `${reportId}.md`), reportId);
  const facts = verifyReport(report, repo, policy);

  return {
    hono: {
      title: `${repoEntry.spec.repo} ${id}`,
      source: `${scalePath} and ${readme}`,
      file: m[1]!,
      symbol,
      lines: `${m[2]} to ${m[3]}`,
      lane: item.lane,
      windows: item.windows,
      nonProductWindows: item.nonProdWindows,
      defines: m[4]!,
      shown: m[5]!,
      impacts: [m[6]!, m[7]!],
      cost: usd(item.costUsd, 6),
    },
    unverified: {
      title: `${reportId}, ${facts.title}`,
      source: `${fixtures}/reports/${reportId}.md`,
      lane: label.expectedLane,
      pathsCited: facts.paths.length,
      missingPaths: facts.paths.filter((p) => p.status === "missing").map((p) => p.path),
      symbolsCited: facts.symbols.length,
      missingSymbols: facts.symbols.filter((s) => s.status === "missing").map((s) => s.name),
      reproSection: facts.repro.hasReproSection,
      reproExecutable: facts.repro.blocks.some((b) => b.kind !== "other"),
      reproConcrete: facts.repro.concrete,
      note: label.note,
    },
  };
}

interface ScaleFile {
  readonly totalCostUsd: number;
  readonly perRepo: readonly { readonly spec: { readonly repo: string }; readonly items: readonly unknown[] }[];
}

interface DocsDriftItem {
  readonly flags: readonly unknown[];
  readonly reviews: readonly unknown[];
  readonly detErrors: readonly unknown[];
  readonly detNotices: number;
}

function activeRepos(file: ScaleFile): string[] {
  return file.perRepo.filter((r) => r.items.length > 0).map((r) => r.spec.repo);
}

function buildText(root: string, visual: SiteData["visual"]): Record<string, string> {
  const dd = readJson<ScaleFile & { totalPrs: number; cliErrors: number; failOpen: number }>(root, "eval/scale/docs-drift-results.json");
  const st = readJson<ScaleFile & { totalAdvisories: number; bouncedToReporter: number; errors: number }>(root, "eval/scale/sec-triage-results.json");
  const sc = readJson<ScaleFile & { totalPrs: number; jevScored: number; jevCleared: number; errors: number }>(root, "eval/scale/supply-chain-results.json");
  const ddItems = dd.perRepo.flatMap((r) => r.items as readonly DocsDriftItem[]);
  if (ddItems.length !== dd.totalPrs) throw new Error("docs-drift-results.json item count doesn't match totalPrs");
  const noFlag = ddItems.filter((i) => i.flags.length === 0).length;
  const silent = ddItems.filter(
    (i) => i.flags.length === 0 && i.reviews.length === 0 && i.detErrors.length === 0 && i.detNotices === 0,
  ).length;
  const repos = new Set([...activeRepos(dd), ...activeRepos(st), ...activeRepos(sc)]);
  const items = dd.totalPrs + st.totalAdvisories + sc.totalPrs;
  const total = dd.totalCostUsd + st.totalCostUsd + sc.totalCostUsd;
  return {
    "hero.spend": usd(total, 4),
    "hero.items": String(items),
    "hero.repos": String(repos.size),
    "drift.total": String(dd.totalPrs),
    "drift.noFlag": String(noFlag),
    "drift.silent": String(silent),
    "visual.liveModel": visual.liveRun.model,
    "visual.liveCost": visual.liveRun.cost,
    "visual.liveScreens": String(visual.liveRun.screens),
    "visual.liveLayoutShift": visual.liveRun.layoutShift,
    "adopt.repos": String(repos.size),
    "adopt.items": String(items),
    "adopt.price": `$${JEV_INPUT_USD_PER_MILLION.toFixed(3)}`,
    "receipt.docsDrift.cost": usd(dd.totalCostUsd, 4),
    "receipt.docsDrift.items": String(dd.totalPrs),
    "receipt.docsDrift.repos": String(activeRepos(dd).length),
    "receipt.docsDrift.noFlag": String(noFlag),
    "receipt.docsDrift.cliErrors": String(dd.cliErrors),
    "receipt.supplyChain.cost": usd(sc.totalCostUsd, 4),
    "receipt.supplyChain.items": String(sc.totalPrs),
    "receipt.supplyChain.repos": String(activeRepos(sc).length),
    "receipt.supplyChain.cleared": String(sc.jevCleared),
    "receipt.supplyChain.scored": String(sc.jevScored),
    "receipt.secTriage.cost": usd(st.totalCostUsd, 4),
    "receipt.secTriage.items": String(st.totalAdvisories),
    "receipt.secTriage.repos": String(activeRepos(st).length),
    "receipt.secTriage.bounced": String(st.bouncedToReporter),
    "sec.bounced": String(st.bouncedToReporter),
    "sec.total": String(st.totalAdvisories),
    "footer.items": String(items),
  };
}

export function buildSiteData(root: string, screens: readonly ScreenSpec[] = SCREENS): SiteData {
  const visual = buildVisual(root, screens);
  const secTriage = buildSecTriage(root);
  return {
    $comment: "Generated by demo/site-data.ts from checked-in tool output. Run bun run site-data to update it, and don't edit it by hand.",
    text: buildText(root, visual),
    visual,
    supplyChain: buildSupplyChain(root),
    secTriage,
  };
}

export function renderSiteData(data: SiteData): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const target = join(root, SITE_DATA_PATH);
  const next = renderSiteData(buildSiteData(root));
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(target, "utf8");
    } catch {}
    if (current !== next) {
      console.error(`${SITE_DATA_PATH} is stale. Run bun run site-data and commit the result.`);
      process.exit(1);
    }
    console.log(`${SITE_DATA_PATH} is up to date.`);
  } else {
    writeFileSync(target, next);
    console.log(`wrote ${SITE_DATA_PATH}`);
  }
}
