#!/usr/bin/env bun
// Builds docs/assets/site-data.json, the one data file behind every number on the GitHub Pages
// site. Each value comes from a checked-in file: the eval/scale result JSON, the eval READMEs, the
// fixtures, the demo captures, the recorded live run in docs/assets/live-run.json, or the annotated
// overlay PNGs that run wrote. Nothing here calls Jev or the network.
//
//   bun demo/site-data.ts          rewrite docs/assets/site-data.json
//   bun demo/site-data.ts --check  exit 1 when the checked-in file is stale
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decideBand, JEV_INPUT_USD_PER_MILLION, type DecisionBand } from "../packages/core/src/index.ts";
import {
  analyzeScreenshotPair,
  annotatePng,
  decodePng,
  LabelLayout,
  overlayBoxes,
  toPixelBox,
  VISUAL_CHECK_KEYS,
  VISUAL_CHECK_LABELS,
  type LabelSide,
  type VisualCheckKey,
  type VisualDriftResult,
} from "../packages/docs-drift/src/index.ts";
import { indexRepo, loadSecurityPolicy, readReportFile, verifyReport } from "../packages/sec-triage/src/index.ts";
import { EXIT_CODES, type RiskTier } from "../packages/supply-chain/src/index.ts";
import { LIVE_RUN_PATH, sha256, type LiveRun, type LiveRunScreen } from "./live-run.ts";

export const SITE_DATA_PATH = "docs/assets/site-data.json";
export const PARITY_MANIFEST_PATH = ".github/docs-drift-asset-parity.json";

export const CAPTURE_SCRIPT = "demo/capture-ui-screenshots.ts";

/**
 * The sha256 of every file that decides what the demo captures show. That is the capture script,
 * which holds each screen's HTML and CSS, and the before and after PNGs it wrote. A person checked
 * the captions in SCREENS against these exact bytes. When any of them changes, even by whitespace,
 * the build and `--check` fail until someone reviews the captions again and updates the hashes.
 */
export const CAPTURE_INPUTS_SHA256: Readonly<Record<string, string>> = {
  "demo/capture-ui-screenshots.ts": "c2424cdc5f27f95959fd6ef497d6491ea7e81a089c47780245d6cdb5e8573621",
  "demo/ui-drift/repo/docs/img/cluster-settings.png": "68e80c7e4840780d2b97120c3f5dc6f001931e766887e66beab996edf9f1bd5d",
  "demo/ui-drift/fresh/docs/img/cluster-settings.png": "803e9e8b48108fffd806651e69167638181fb13b82cece897ae219ba99a1b6d1",
  "demo/ui-drift/repo/docs/img/deploy-form.png": "66325a0ed794ea199a43b093a2ede96e13b81cfb4e823ef1293089fb85dda027",
  "demo/ui-drift/fresh/docs/img/deploy-form.png": "b5bf084ebd7b99ccdada212f263d270e6c7b737bd1bb23a8621628fc1c2ae13b",
  "demo/ui-drift/repo/docs/img/overview.png": "a8d313098381c552b59deb27f2896bfcacf889754cbc2bca8b987403fdbbb2c1",
  "demo/ui-drift/fresh/docs/img/overview.png": "ca56fe727cb61e874758ca91159699c7bf3082b03ebb90ba4736675f998bf028",
  "demo/ui-drift/repo/docs/img/audit-log.png": "2f2f08ee54ecb82149ac85f7896425401245c6270d40dc841efbafbec59df1c9",
  "demo/ui-drift/fresh/docs/img/audit-log.png": "2f2f08ee54ecb82149ac85f7896425401245c6270d40dc841efbafbec59df1c9",
};

/**
 * The sha256 of docs/assets/live-run.json. demo/live-run.ts writes that file from the JSON report
 * and overlays of one live docs-drift run, and prints this hash. Any edit to a score, band, box,
 * or cost fails the build until someone records a new run and puts its hash here.
 */
export const LIVE_RUN_SHA256 = "0d93025a0f0f91b8f804963e8a3cde38d59b3eb515bf5b3d0590021b1fafdf12";

/** Fails unless every capture input for `screens` is pinned and matches its pinned hash. */
function checkCaptureInputs(root: string, screens: readonly ScreenSpec[]): void {
  const paths = [CAPTURE_SCRIPT, ...screens.flatMap((s) => ["repo", "fresh"].map((side) => `demo/ui-drift/${side}/docs/img/${s.id}.png`))];
  const changed = paths.flatMap((path) => {
    const actual = createHash("sha256").update(readBytes(root, path)).digest("hex");
    return CAPTURE_INPUTS_SHA256[path] === actual ? [] : [`${path} is now ${actual}`];
  });
  if (changed.length > 0) {
    throw new Error(
      `Capture inputs changed since the captions in demo/site-data.ts were reviewed. ${changed.join(". ")}. ` +
        "Check every caption in SCREENS against the new captures, then put the new hashes in CAPTURE_INPUTS_SHA256 and run bun run site-data.",
    );
  }
}

/**
 * One claim about what changed on a screen. buildSiteData checks what plain string matching can
 * against the before and after HTML that demo/capture-ui-screenshots.ts renders, then builds the
 * caption from the facts alone. CAPTURE_INPUTS_SHA256 covers the rest, because any change to the
 * captures sends the captions back for review.
 */
export type ScreenFact =
  /** A button's text changed from `from` to `to`. */
  | { readonly kind: "renamed"; readonly from: string; readonly to: string }
  /** A banner whose text contains `name` now sits above the page header. */
  | { readonly kind: "banner"; readonly name: string; readonly text: string }
  /**
   * The button with this label is now clipped. The build checks only that the label is on both
   * screens. Whether it clips was reviewed by eye against the pinned captures.
   */
  | { readonly kind: "clipped"; readonly label: string }
  /** Text inside `selector` now uses a color with under 1.5:1 contrast against the page. */
  | { readonly kind: "faded"; readonly name: string; readonly selector: string; readonly text: string }
  /** The `text` element inside `selector`, called a `noun` in the caption, is gone. */
  | { readonly kind: "removed"; readonly text: string; readonly noun: string; readonly selector: string }
  /** The before and after HTML are the same. */
  | { readonly kind: "unchanged" };

export interface ScreenSpec {
  readonly id: string;
  readonly title: string;
  readonly tab: string;
  /** The case id in demo/capture-ui-screenshots.ts that renders this screen. */
  readonly captureCase: string;
  readonly facts: readonly ScreenFact[];
}

/**
 * Every score, band, and box for these screens comes from docs/assets/live-run.json. buildSiteData
 * re-renders each overlay from that file with annotatePng, the code that wrote the PNGs, and fails
 * unless the bytes match the checked-in PNG and the hash the run recorded for it.
 */
export const SCREENS: readonly ScreenSpec[] = [
  {
    id: "cluster-settings",
    title: "Cluster Settings",
    tab: "Renamed buttons",
    captureCase: "button-rename",
    facts: [
      { kind: "renamed", from: "Reset defaults", to: "Discard draft" },
      { kind: "renamed", from: "Save settings", to: "Apply & Reload" },
    ],
  },
  {
    id: "deploy-form",
    title: "Deploy Service",
    tab: "Clipped button",
    captureCase: "truncated-contrast",
    facts: [
      { kind: "clipped", label: "Start rolling deployment" },
      { kind: "faded", name: "subtitle", selector: 'class="subtitle"', text: "Roll out a verified container digest" },
      { kind: "faded", name: "digest label", selector: "<label", text: "Container image digest" },
    ],
  },
  {
    id: "overview",
    title: "Cluster Overview",
    tab: "Layout shift",
    captureCase: "layout-and-banner-shift",
    facts: [
      { kind: "banner", name: "maintenance", text: "Maintenance window scheduled Sunday 02:00 UTC" },
      { kind: "removed", text: "API Latency", noun: "card", selector: 'class="card"' },
      { kind: "removed", text: "Recent Events", noun: "panel", selector: 'class="panel"' },
    ],
  },
  {
    id: "audit-log",
    title: "Audit Log",
    tab: "Unchanged",
    captureCase: "unchanged-control",
    facts: [{ kind: "unchanged" }],
  },
];

/** Joins clauses as "a", "a, and b", or "a, b, and c", capitalized with a final period. */
function sentence(clauses: readonly string[]): string {
  const body = clauses.length <= 2 ? clauses.join(", and ") : `${clauses.slice(0, -1).join(", ")}, and ${clauses.at(-1)}`;
  return `${body.charAt(0).toUpperCase()}${body.slice(1)}.`;
}

function listed(items: readonly string[]): string {
  return items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

/** The caption for a screen, built only from its facts. */
export function captionFor(facts: readonly ScreenFact[]): string {
  if (facts.some((f) => f.kind === "unchanged")) {
    return "Nothing changed. The capture matches the stored screenshot byte for byte, so Jev never runs.";
  }
  const clauses: string[] = [];
  for (const f of facts) if (f.kind === "renamed") clauses.push(`${f.from} became ${f.to}`);
  for (const f of facts) if (f.kind === "banner") clauses.push(`a ${f.name} banner pushes the header down`);
  for (const f of facts) if (f.kind === "clipped") clauses.push(`the ${f.label} button clips its label`);
  const faded = facts.flatMap((f) => (f.kind === "faded" ? [f.name] : []));
  if (faded.length > 0) clauses.push(`the ${listed(faded)} ${faded.length === 1 ? "fades" : "fade"} into the background`);
  const removed = facts.flatMap((f) => (f.kind === "removed" ? [`${f.text} ${f.noun}`] : []));
  if (removed.length > 0) clauses.push(`the ${listed(removed)} ${removed.length === 1 ? "is" : "are"} gone`);
  if (clauses.length === 0) throw new Error("a changed screen needs at least one fact");
  return sentence(clauses);
}

interface CaptureCase {
  readonly before: string;
  readonly after: string;
  readonly pageBackground: string;
}

function decodeCaptureHtml(html: string): string {
  return html.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** The template literal after `marker` in a capture case, which is the HTML the browser renders. */
function templateAfter(block: string, marker: string, caseId: string): string {
  const at = block.indexOf(marker);
  const open = at === -1 ? -1 : block.indexOf("`", at);
  const close = open === -1 ? -1 : block.indexOf("`", open + 1);
  if (close === -1) throw new Error(`${CAPTURE_SCRIPT} case ${caseId} has no ${marker} template`);
  return decodeCaptureHtml(block.slice(open + 1, close));
}

function readCaptureCase(root: string, caseId: string): CaptureCase {
  const source = readText(root, CAPTURE_SCRIPT);
  const start = source.indexOf(`id: "${caseId}"`);
  if (start === -1) throw new Error(`${CAPTURE_SCRIPT} has no case ${caseId}`);
  const end = source.indexOf("\n  },", start);
  const block = source.slice(start, end === -1 ? undefined : end);
  const pageBackground = source.match(/\bbody \{[^}]*?background: (#[0-9a-f]{6});/i)?.[1];
  if (pageBackground === undefined) throw new Error(`${CAPTURE_SCRIPT} no longer sets a body background`);
  return {
    before: templateAfter(block, "beforeHtml:", caseId),
    after: templateAfter(block, "afterHtml:", caseId),
    pageBackground,
  };
}

function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio between two #rrggbb colors. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The source line holding `>text<`, joined with the line before it, or undefined. */
function lineWith(html: string, text: string): string | undefined {
  const lines = html.split("\n");
  const i = lines.findIndex((l) => l.includes(`>${text}<`));
  return i === -1 ? undefined : `${lines[i - 1] ?? ""}\n${lines[i]}`;
}

function checkFact(screenId: string, capture: CaptureCase, fact: ScreenFact): void {
  const fail = (why: string): never => {
    throw new Error(`${screenId}: ${CAPTURE_SCRIPT} doesn't show that ${why}`);
  };
  const { before, after } = capture;
  const has = (html: string, text: string) => html.includes(`>${text}<`);
  switch (fact.kind) {
    case "renamed":
      if (!has(before, fact.from) || has(after, fact.from) || !has(after, fact.to) || has(before, fact.to)) {
        fail(`${fact.from} became ${fact.to}`);
      }
      return;
    case "banner": {
      const at = after.indexOf(fact.text);
      if (!fact.text.toLowerCase().includes(fact.name) || before.includes(fact.text) || at === -1) fail(`a ${fact.name} banner was added`);
      if (!after.slice(0, at).includes('class="banner"') || at > after.indexOf('class="header"')) fail(`the ${fact.name} banner sits above the header`);
      return;
    }
    case "clipped":
      if (!has(before, fact.label) || !has(after, fact.label)) fail(`the ${fact.label} button is on both screens`);
      return;
    case "faded": {
      const now = lineWith(after, fact.text);
      const was = lineWith(before, fact.text);
      const color = now?.match(new RegExp(`style="color:(#[0-9a-f]{6})">${fact.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}<`, "i"))?.[1];
      if (now === undefined || was === undefined || color === undefined || was.includes(`style="color:`) || !now.includes(fact.selector)) {
        fail(`the ${fact.name} changed color`);
      }
      if (contrastRatio(color!, capture.pageBackground) >= 1.5) fail(`the ${fact.name} fades into the background`);
      return;
    }
    case "removed": {
      const was = lineWith(before, fact.text);
      if (was === undefined || !was.includes(fact.selector) || has(after, fact.text)) fail(`the ${fact.text} ${fact.noun} is gone`);
      return;
    }
    case "unchanged":
      if (before !== after) fail("the screen is unchanged");
      return;
  }
}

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
      /** The screen's band, from its highest-scoring check, or clear when Jev didn't run. */
      readonly band: DecisionBand;
      /** Every check the run scored, in `checks` order. Null when the capture was byte-identical. */
      readonly scores: readonly { readonly key: VisualCheckKey; readonly probability: string; readonly band: DecisionBand }[] | null;
      /** The boxes the overlay draws, snapped the way the overlay snaps them. */
      readonly boxes: readonly {
        readonly key: VisualCheckKey;
        readonly probability: string;
        readonly band: DecisionBand;
        readonly box: Box;
        readonly labelSide: LabelSide;
      }[];
    }[];
    readonly liveRun: {
      readonly source: string;
      readonly date: string;
      readonly model: string;
      readonly screens: number;
      readonly scored: number;
      readonly calls: number;
      readonly inputTokens: number;
      readonly cost: string;
    };
  };
  readonly supplyChain: Readonly<Record<"risky" | "clean", SupplyChainCase>> & {
    readonly liveReplay: { readonly source: string; readonly matched: number; readonly total: number };
  };
  readonly secTriage: {
    readonly hono: {
      readonly title: string;
      readonly tab: string;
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
      readonly tab: string;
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
  readonly tab: string;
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

/**
 * Checks that live-run.json is the file demo/live-run.ts recorded and that it agrees with itself.
 * Each band must follow from its probability and the run's thresholds, each screen's band must be
 * its top check's, and the per-call usage must add up to the run's totals.
 */
function readLiveRun(root: string, pinned: string): LiveRun {
  const bytes = readBytes(root, LIVE_RUN_PATH);
  const actual = sha256(bytes);
  if (actual !== pinned) {
    throw new Error(
      `${LIVE_RUN_PATH} is now ${actual}, not the recorded run in LIVE_RUN_SHA256. ` +
        "Record a real run with bun demo/live-run.ts, then put the hash it prints in LIVE_RUN_SHA256.",
    );
  }
  const run = JSON.parse(new TextDecoder().decode(bytes)) as LiveRun;
  const fail = (why: string): never => {
    throw new Error(`${LIVE_RUN_PATH}: ${why}`);
  };
  if (run.mode !== "live") fail(`mode is ${run.mode}, not live`);
  if (run.models.length !== 1) fail(`expected one model, got ${run.models.join(", ")}`);
  const calls = run.screens.flatMap((s) => s.calls);
  if (calls.some((c) => !run.models.includes(c.model))) fail("a call names a model the run doesn't list");
  if (calls.length !== run.cost.calls || run.cost.callsWithUsage !== run.cost.calls) fail(`it lists ${calls.length} calls, and its totals say ${run.cost.calls}`);
  const tokens = calls.reduce((n, c) => n + c.inputTokens, 0);
  if (tokens !== run.cost.inputTokens) fail(`its calls add up to ${tokens} input tokens, and its totals say ${run.cost.inputTokens}`);
  const cost = calls.reduce((n, c) => n + c.costUsd, 0);
  if (Math.abs(cost - run.cost.costUsd) > 1e-9) fail(`its calls add up to $${cost}, and its totals say $${run.cost.costUsd}`);
  for (const screen of run.screens) {
    for (const c of screen.checks ?? []) {
      const band = decideBand(c.probability, run.thresholds).band;
      if (c.band !== band) fail(`${screen.imagePath} ${c.key} p ${c.probability} routes to ${band}, not ${c.band}`);
    }
    if (screen.checks !== null) {
      const top = Math.max(...screen.checks.map((c) => c.probability));
      if (screen.probability !== top || screen.band !== decideBand(top, run.thresholds).band) {
        fail(`${screen.imagePath} is ${screen.band} p ${screen.probability}, but its top check is p ${top}`);
      }
    }
  }
  return run;
}

/** The run's result for one screen, in the shape annotatePng takes. */
function asDriftResult(screen: LiveRunScreen, deterministic: VisualDriftResult["deterministic"]): VisualDriftResult {
  const decision = (band: DecisionBand, probability: number) =>
    ({ band, probability, reason: "recorded live run", escalatedDueToFailure: false }) as VisualDriftResult["decision"];
  return {
    doc: "docs/ui-guide.md",
    line: 1,
    imagePath: screen.imagePath,
    status: "scored",
    decision: decision(screen.band, screen.probability),
    probability: screen.probability,
    deterministic,
    checks: (screen.checks ?? []).map((c) => ({
      key: c.key,
      probability: c.probability,
      decision: decision(c.band, c.probability),
      box: c.box,
      boxConfidence: c.boxConfidence,
      boxError: null,
    })),
    meta: { checks: null, boxes: null },
    latencyMs: 0,
    error: null,
  };
}

function buildVisual(root: string, specs: readonly ScreenSpec[], run: LiveRun): SiteData["visual"] {
  const expected = specs.map((s) => `docs/img/${s.id}.png`).sort();
  const recorded = run.screens.map((s) => s.imagePath).sort();
  if (JSON.stringify(expected) !== JSON.stringify(recorded)) {
    throw new Error(`${LIVE_RUN_PATH} records ${recorded.join(", ")}, and the demo shows ${expected.join(", ")}`);
  }
  const screens = specs.map((spec) => {
    const capture = readCaptureCase(root, spec.captureCase);
    for (const fact of spec.facts) checkFact(spec.id, capture, fact);
    const imagePath = `docs/img/${spec.id}.png`;
    const live = run.screens.find((s) => s.imagePath === imagePath)!;
    const stored = readBytes(root, `demo/ui-drift/repo/${imagePath}`);
    const fresh = readBytes(root, `demo/ui-drift/fresh/${imagePath}`);
    const deterministic = analyzeScreenshotPair({ doc: "docs/ui-guide.md", line: 1, imagePath, stored, fresh });
    if (live.storedSha256 !== deterministic.storedSha256 || live.freshSha256 !== deterministic.freshSha256) {
      throw new Error(`${spec.id}: ${LIVE_RUN_PATH} scored different captures than demo/ui-drift holds`);
    }
    if ((live.status === "unchanged") !== deterministic.identical) {
      throw new Error(`${spec.id}: ${LIVE_RUN_PATH} says ${live.status}, but the captures are ${deterministic.identical ? "identical" : "different"}`);
    }
    if (spec.facts.some((f) => f.kind === "unchanged") !== deterministic.identical) {
      throw new Error(`${spec.id}: the facts say ${deterministic.identical ? "it changed" : "nothing changed"}, but the captures disagree`);
    }
    const regions = deterministic.pixelDiff?.regions ?? [];

    let overlay: string | null = null;
    let scores: SiteData["visual"]["screens"][number]["scores"] = null;
    const boxes: SiteData["visual"]["screens"][number]["boxes"][number][] = [];
    if (live.status === "scored") {
      scores = VISUAL_CHECK_KEYS.map((key) => {
        const found = (live.checks ?? []).filter((c) => c.key === key);
        if (found.length !== 1) throw new Error(`${spec.id}: ${LIVE_RUN_PATH} has ${found.length} ${key} scores, not 1`);
        return { key, probability: found[0]!.probability.toFixed(2), band: found[0]!.band };
      });
      if (live.checks!.length !== VISUAL_CHECK_KEYS.length) throw new Error(`${spec.id}: ${LIVE_RUN_PATH} has a check the site doesn't know`);
      const path = `docs/assets/docs__img__${spec.id}.annotated.png`;
      if (live.overlay?.path !== path) throw new Error(`${spec.id}: ${LIVE_RUN_PATH} records no overlay at ${path}`);
      const checkedIn = readBytes(root, path);
      if (sha256(checkedIn) !== live.overlay.sha256) throw new Error(`${spec.id}: ${path} isn't the overlay the recorded run wrote`);
      const result = asDriftResult(live, deterministic);
      if (Buffer.compare(Buffer.from(annotatePng(fresh, result)), Buffer.from(checkedIn)) !== 0) {
        throw new Error(`${spec.id}: re-rendering the recorded scores and boxes doesn't reproduce ${path}`);
      }
      const decodedFresh = decodePng(fresh);
      const drawn = overlayBoxes(result, { image: decodedFresh });
      const avoid = drawn.map((item) => toPixelBox(item.box, decodedFresh.width, decodedFresh.height));
      const layout = new LabelLayout(decodedFresh.width, decodedFresh.height, decodedFresh, avoid);
      for (const [idx, item] of drawn.entries()) {
        const check = live.checks!.find((c) => item.label === `${VISUAL_CHECK_LABELS[c.key]} p ${c.probability.toFixed(2)}`);
        if (item.kind === "pixel-diff" || check === undefined || check.band !== item.kind) {
          throw new Error(`${spec.id}: the overlay draws ${item.kind} ${item.label}, which no recorded check matches`);
        }
        const badgeText = `${check.key} ${check.probability.toFixed(2)}`;
        const placed = layout.place(avoid[idx]!, Math.ceil(badgeText.length * 6.8) + 14, 20);
        boxes.push({
          key: check.key,
          probability: check.probability.toFixed(2),
          band: check.band,
          box: {
            left: round4(item.box.left),
            top: round4(item.box.top),
            width: round4(item.box.right - item.box.left),
            height: round4(item.box.bottom - item.box.top),
          },
          labelSide: placed.side,
        });
      }
      overlay = path.replace(/^docs\//, "");
    }

    return {
      id: spec.id,
      title: spec.title,
      tab: spec.tab,
      change: captionFor(spec.facts),
      identical: deterministic.identical,
      pixelDiffRegions: regions.length,
      overlay,
      band: live.band,
      scores,
      boxes,
    };
  });

  const scored = run.screens.filter((s) => s.status === "scored").length;
  return {
    checks: [...VISUAL_CHECK_KEYS],
    source: LIVE_RUN_PATH,
    screens,
    liveRun: {
      source: LIVE_RUN_PATH,
      date: run.date,
      model: run.models[0]!,
      screens: run.screens.length,
      scored,
      calls: run.cost.calls,
      inputTokens: run.cost.inputTokens,
      cost: usd(run.cost.costUsd, 5),
    },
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
  const pick = (id: string, tab: string, file: string, limit: number): SupplyChainCase => {
    const fixture = manifest.fixtures.find((f) => f.id === id);
    if (fixture === undefined) throw new Error(`${manifestPath} has no fixture ${id}`);
    const diffPath = `packages/supply-chain/fixtures/${id}/package.diff`;
    return {
      title: fixture.title.replace(/^chore\(deps\): /, ""),
      tab,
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
    risky: pick("unexpected-telemetry", "Hidden telemetry", "node_modules/@jev-fixtures/tiny-date-fmt/lib/usage.js", 17),
    clean: pick("npm-patch-ms", "Routine patch", "node_modules/ms/index.js", 7),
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
      tab: "Real Hono advisory",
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
      tab: "Unverified report",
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

function buildText(
  root: string,
  visual: SiteData["visual"],
  supplyChain: SiteData["supplyChain"],
  secTriage: SiteData["secTriage"],
): Record<string, string> {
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
  // The demo frames' first titles and every tab label, so the page reads right before and after
  // the data loads.
  const first = visual.screens[0]!;
  const labels: Record<string, string> = {
    "visual.title": `${first.title}. ${first.change}`,
    ...Object.fromEntries(visual.screens.map((s) => [`visual.tab.${s.id}`, s.tab])),
    "supplyChain.title": supplyChain.risky.title,
    "supplyChain.tab.risky": supplyChain.risky.tab,
    "supplyChain.tab.clean": supplyChain.clean.tab,
    "secTriage.title": secTriage.hono.title,
    "secTriage.tab.hono": secTriage.hono.tab,
    "secTriage.tab.unverified": secTriage.unverified.tab,
  };
  return {
    ...labels,
    "hero.spend": usd(total, 4),
    "hero.items": String(items),
    "hero.repos": String(repos.size),
    "drift.total": String(dd.totalPrs),
    "drift.noFlag": String(noFlag),
    "drift.silent": String(silent),
    "visual.liveDate": visual.liveRun.date,
    "visual.liveModel": visual.liveRun.model,
    "visual.liveScreens": String(visual.liveRun.screens),
    "visual.liveScored": String(visual.liveRun.scored),
    "visual.liveCalls": String(visual.liveRun.calls),
    "visual.liveTokens": visual.liveRun.inputTokens.toLocaleString("en-US"),
    "visual.liveCost": visual.liveRun.cost,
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

/** `liveRunSha256` lets tests reach the checks behind the pin with an edited live-run.json. */
export function buildSiteData(root: string, screens: readonly ScreenSpec[] = SCREENS, liveRunSha256: string = LIVE_RUN_SHA256): SiteData {
  checkCaptureInputs(root, screens);
  const visual = buildVisual(root, screens, readLiveRun(root, liveRunSha256));
  const supplyChain = buildSupplyChain(root);
  const secTriage = buildSecTriage(root);
  return {
    $comment: "Generated by demo/site-data.ts from checked-in tool output. Run bun run site-data to update it, and don't edit it by hand.",
    text: buildText(root, visual, supplyChain, secTriage),
    visual,
    supplyChain,
    secTriage,
  };
}

export function renderSiteData(data: SiteData): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const target = join(root, SITE_DATA_PATH);
  let next: string;
  try {
    next = renderSiteData(buildSiteData(root));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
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
