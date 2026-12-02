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

export const CAPTURE_SCRIPT = "demo/capture-ui-screenshots.ts";

/**
 * One claim about what changed on a screen. buildSiteData checks each one against the before and
 * after HTML that demo/capture-ui-screenshots.ts renders, then builds the caption from the facts
 * alone, so the caption can't say anything the capture source doesn't show.
 */
export type ScreenFact =
  /** A button's text changed from `from` to `to`. */
  | { readonly kind: "renamed"; readonly from: string; readonly to: string }
  /** A banner whose text contains `name` now sits above the page header. */
  | { readonly kind: "banner"; readonly name: string; readonly text: string }
  /**
   * The button with this label is now clipped. Its fixed width, less padding, is narrower than the
   * label can be, and it hides overflow on one line without an ellipsis.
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
    captureCase: "button-rename",
    facts: [
      { kind: "renamed", from: "Reset defaults", to: "Discard draft" },
      { kind: "renamed", from: "Save settings", to: "Apply & Reload" },
    ],
    recorded: [{ key: "changed_label", probability: 0.99, regions: [0] }],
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
    recorded: [
      { key: "truncated_text", probability: 0.98, regions: [0] },
      { key: "contrast_regression", probability: 0.96, regions: [1, 2] },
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
    recorded: [{ key: "layout_shift", probability: 0.99, regions: [0, 1, 3, 4] }],
  },
  {
    id: "audit-log",
    title: "Audit Log",
    tab: "Unchanged",
    captureCase: "unchanged-control",
    facts: [{ kind: "unchanged" }],
    recorded: [],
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
  /**
   * Every CSS the after page renders with. That is the capture script's BASE_CSS, the extra CSS the
   * case passes to renderPage, and any `<style>` element in the after HTML.
   */
  readonly stylesheet: string;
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

/** The text of the string literal that starts at `source[open]`, or null when there is none. */
function literalAt(source: string, open: number): string | null {
  const quote = source[open];
  if (quote !== "`" && quote !== '"' && quote !== "'") return null;
  const close = source.indexOf(quote, open + 1);
  return close === -1 ? null : source.slice(open + 1, close);
}

/**
 * The CSS the after page renders with. The extra CSS argument of the after renderPage call has to be
 * a plain literal, and the after HTML can't interpolate anything, so no CSS escapes the check.
 */
function afterStylesheet(source: string, block: string, after: string, caseId: string): string {
  const baseAt = source.indexOf("const BASE_CSS = `");
  const base = baseAt === -1 ? null : literalAt(source, baseAt + "const BASE_CSS = ".length);
  if (base === null || base.includes("${")) throw new Error(`${CAPTURE_SCRIPT} no longer has a plain BASE_CSS template`);
  const call = block.indexOf("afterHtml:");
  const open = block.indexOf("`", call);
  const close = block.indexOf("`", open + 1);
  if (block.slice(open, close).includes("${")) throw new Error(`${CAPTURE_SCRIPT} case ${caseId} interpolates into its after HTML`);
  let k = close + 1;
  while (/\s/.test(block[k] ?? "")) k++;
  const sheets = [base];
  if (block[k] === ",") {
    k++;
    while (/\s/.test(block[k] ?? "")) k++;
    if (block[k] !== ")") {
      const extra = literalAt(block, k);
      if (extra === null || extra.includes("${")) throw new Error(`${CAPTURE_SCRIPT} case ${caseId} passes extra CSS that isn't a plain literal`);
      sheets.push(extra);
    }
  }
  for (const m of after.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) sheets.push(m[1]!);
  return sheets.join("\n");
}

function readCaptureCase(root: string, caseId: string): CaptureCase {
  const source = readText(root, CAPTURE_SCRIPT);
  const start = source.indexOf(`id: "${caseId}"`);
  if (start === -1) throw new Error(`${CAPTURE_SCRIPT} has no case ${caseId}`);
  const end = source.indexOf("\n  },", start);
  const block = source.slice(start, end === -1 ? undefined : end);
  const pageBackground = source.match(/\bbody \{[^}]*?background: (#[0-9a-f]{6});/i)?.[1];
  if (pageBackground === undefined) throw new Error(`${CAPTURE_SCRIPT} no longer sets a body background`);
  const after = templateAfter(block, "afterHtml:", caseId);
  return {
    before: templateAfter(block, "beforeHtml:", caseId),
    after,
    pageBackground,
    stylesheet: afterStylesheet(source, block, after, caseId),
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

interface CssRule {
  readonly selectors: readonly string[];
  readonly body: string;
}

/**
 * Every style rule in a stylesheet, with the declarations written directly in its block. Rules
 * inside at-rules such as `@media` count, and a nested rule is its own rule with a relative selector.
 */
function cssRules(css: string): CssRule[] {
  let text = "";
  for (let i = 0; i < css.length; ) {
    const open = css.indexOf("/*", i);
    if (open === -1) {
      text += css.slice(i);
      break;
    }
    text += `${css.slice(i, open)} `;
    const close = css.indexOf("*/", open + 2);
    i = close === -1 ? css.length : close + 2;
  }
  const rules: CssRule[] = [];
  const stack: { prelude: string; body: string; from: number }[] = [];
  let boundary = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      const parent = stack.at(-1);
      if (parent !== undefined) parent.body += text.slice(parent.from, boundary);
      stack.push({ prelude: text.slice(boundary, i).trim(), body: "", from: i + 1 });
      boundary = i + 1;
    } else if (ch === "}") {
      const block = stack.pop();
      if (block !== undefined) {
        block.body += text.slice(block.from, i);
        if (!block.prelude.startsWith("@")) rules.push({ selectors: splitTopLevel(block.prelude, ","), body: block.body });
      }
      const parent = stack.at(-1);
      if (parent !== undefined) parent.from = i + 1;
      boundary = i + 1;
    } else if (ch === ";") {
      boundary = i + 1;
    }
  }
  return rules;
}

/** Splits on `separator` outside parentheses and brackets. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((p) => p !== "");
}

/**
 * Whether a selector could match a `<button>` with only the class `cls`. Only what plainly rules the
 * button out counts against it, which is a subject type other than `button` or a class it doesn't
 * have. Ids, attributes, pseudo-classes, combinators, and anything unparsed count as a possible match.
 */
function mayMatchButton(selector: string, cls: string): boolean {
  let flat = "";
  let depth = 0;
  for (const ch of selector) {
    if (ch === "(" || ch === "[") depth++;
    if (depth === 0) flat += ch;
    if ((ch === ")" || ch === "]") && depth > 0) depth--;
  }
  const subject = flat.trim().split(/\s*[>+~]\s*|\s+/).at(-1) ?? "";
  const type = /^(?:[\w-]*\|)?([a-zA-Z][\w-]*)/.exec(subject)?.[1];
  if (type !== undefined && type.toLowerCase() !== "button") return false;
  return [...subject.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].every((m) => m[1] === cls);
}

/**
 * Properties that change whether the label fits. Width and its logical forms, overflow, wrapping,
 * text overflow, font size and spacing, flex sizing, display, and the `all` reset each can widen
 * the box or shrink the text.
 */
const LAYOUT_PROPERTY_RE =
  /^(?:(?:min-|max-)?(?:width|inline-size)|overflow(?:-x|-y|-inline|-block)?|white-space(?:-collapse)?|text-wrap(?:-mode)?|text-overflow|font(?:-size|-family|-stretch|-size-adjust)?|letter-spacing|word-spacing|flex(?:-basis|-grow)?|display|all)$/;

/** CSS declarations from `name: value;` text, lowercased, where a later declaration wins. */
function declarations(css: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of css.split(";")) {
    const at = part.indexOf(":");
    if (at !== -1) out.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim().toLowerCase());
  }
  return out;
}

function pixels(value: string | undefined): number | null {
  const m = value === undefined ? null : /^(\d+(?:\.\d+)?)px$/.exec(value);
  return m === null ? null : Number(m[1]);
}

/**
 * The narrowest a label can render, as a floor on average glyph width. Proportional sans-serif
 * text averages about 0.5em per letter and 0.25em per space, so 0.4em and 0.2em stay below any
 * real rendering, and a label wider than this floor is wider than its box.
 */
function minLabelWidth(label: string, fontSize: number): number {
  const spaces = label.split(" ").length - 1;
  return ((label.length - spaces) * 0.4 + spaces * 0.2) * fontSize;
}

/**
 * Why the after HTML doesn't clip the button labeled `label`, or null when it does. The button's
 * class rules and inline style must give a fixed pixel width, no min-width above it, hidden overflow,
 * no wrapping, and no ellipsis, and its content box must be narrower than the label can render. Any
 * other rule that could match the button and sets a layout property voids the claim, whatever its
 * specificity, so a rule this check can't rank never leaves a false caption.
 */
function clipFailure(capture: CaptureCase, label: string): string | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const button = new RegExp(`<button class="([\\w-]+)"(?: style="([^"]*)")?>${escaped}</button>`).exec(capture.after);
  if (button === null) return "no button with that label";
  const cls = button[1]!;
  const own: string[] = [];
  for (const rule of cssRules(capture.stylesheet)) {
    if (rule.selectors.length === 1 && rule.selectors[0] === `.${cls}`) {
      own.push(rule.body);
      continue;
    }
    const reaching = rule.selectors.find((selector) => mayMatchButton(selector, cls));
    if (reaching === undefined) continue;
    const property = [...declarations(rule.body).keys()].find((p) => LAYOUT_PROPERTY_RE.test(p));
    if (property !== undefined) return `the rule for ${reaching} sets ${property}`;
  }
  const css = new Map([...own.flatMap((body) => [...declarations(body)]), ...declarations(button[2] ?? "")]);
  const width = pixels(css.get("width"));
  if (width === null) return "no fixed pixel width";
  const minWidth = css.get("min-width");
  if (minWidth !== undefined && !((pixels(minWidth) ?? Infinity) <= width)) return `min-width ${minWidth} can widen it`;
  if (!["hidden", "clip"].includes(css.get("overflow-x") ?? css.get("overflow") ?? "visible")) return "overflow is visible";
  if (css.get("white-space") !== "nowrap") return "the label can wrap";
  if ((css.get("text-overflow") ?? "clip") !== "clip") return "the label ends in an ellipsis";
  const fontSize = pixels(css.get("font-size"));
  if (fontSize === null) return "no pixel font size";
  // The content box is at most the full width, whatever box-sizing and padding apply, so the label
  // has to outgrow the whole width.
  if (minLabelWidth(label, fontSize) <= width) return `a ${width}px box fits the label`;
  return null;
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
    case "clipped": {
      const was = lineWith(before, fact.label);
      if (was === undefined || was.includes("text-overflow:clip")) fail(`the ${fact.label} button clips its label`);
      const why = clipFailure(capture, fact.label);
      if (why !== null) fail(`the ${fact.label} button clips its label (${why})`);
      return;
    }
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
    const capture = readCaptureCase(root, spec.captureCase);
    for (const fact of spec.facts) checkFact(spec.id, capture, fact);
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
    if (spec.facts.some((f) => f.kind === "unchanged") !== deterministic.identical) {
      throw new Error(`${spec.id}: the facts say ${deterministic.identical ? "it changed" : "nothing changed"}, but the captures disagree`);
    }

    return {
      id: spec.id,
      title: spec.title,
      tab: spec.tab,
      change: captionFor(spec.facts),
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
