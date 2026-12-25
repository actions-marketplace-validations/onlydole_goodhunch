import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSiteData,
  CAPTURE_INPUTS_SHA256,
  CAPTURE_SCRIPT,
  captionFor,
  contrastRatio,
  PARITY_MANIFEST_PATH,
  renderSiteData,
  LIVE_RUN_SHA256,
  SCREENS,
  SITE_DATA_PATH,
  type ScreenSpec,
} from "./site-data.ts";
import { LIVE_RUN_PATH, projectLiveRun, renderLiveRun, sha256, type DocsDriftReport, type LiveRun } from "./live-run.ts";

const ROOT = join(import.meta.dir, "..");
const html = readFileSync(join(ROOT, "docs/index.html"), "utf8");

function decode(text: string): string {
  return text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

const CAPTURE_SOURCE = readFileSync(join(ROOT, CAPTURE_SCRIPT), "utf8");

/**
 * Builds the site data against a copy of the repo after `edit` changes files under `dir`. `pin`
 * picks the live-run.json hash the build expects, given the copy's root.
 */
function buildWithEdit(dir: "demo" | "docs", edit: (root: string) => void, pin: (root: string) => string = () => LIVE_RUN_SHA256) {
  const root = mkdtempSync(join(tmpdir(), "site-data-pin-"));
  try {
    for (const entry of readdirSync(ROOT)) if (entry !== dir) symlinkSync(join(ROOT, entry), join(root, entry));
    cpSync(join(ROOT, dir), join(root, dir), { recursive: true });
    edit(root);
    return buildSiteData(root, SCREENS, pin(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const buildWithDemoEdit = (edit: (root: string) => void) => buildWithEdit("demo", edit);

const LIVE_RUN_TEXT = readFileSync(join(ROOT, LIVE_RUN_PATH), "utf8");
const currentPin = (root: string) => sha256(new Uint8Array(readFileSync(join(root, LIVE_RUN_PATH))));

/**
 * Builds after `mutate` edits a copy of live-run.json. With `repin`, the build expects the edited
 * file's hash, which shows what the checks behind the pin catch on their own.
 */
const withLiveRun = (mutate: (run: LiveRun & { screens: any[]; cost: any }) => void, repin: boolean) => () =>
  buildWithEdit(
    "docs",
    (root) => {
      const run = JSON.parse(LIVE_RUN_TEXT);
      mutate(run);
      const next = renderLiveRun(run);
      expect(next).not.toBe(LIVE_RUN_TEXT);
      writeFileSync(join(root, LIVE_RUN_PATH), next);
    },
    repin ? currentPin : undefined,
  );

const screenOf = (run: { screens: any[] }, id: string) => run.screens.find((s) => s.imagePath === `docs/img/${id}.png`);
const checkOf = (run: { screens: any[] }, id: string, key: string) => screenOf(run, id).checks.find((c: any) => c.key === key);

const withCapture = (edit: (source: string) => string) => () =>
  buildWithDemoEdit((root) => {
    const next = edit(CAPTURE_SOURCE);
    expect(next).not.toBe(CAPTURE_SOURCE);
    writeFileSync(join(root, CAPTURE_SCRIPT), next);
  });

describe("GitHub Pages demo data", () => {
  const data = buildSiteData(ROOT);

  test("docs/assets/site-data.json matches its generator", () => {
    const checkedIn = readFileSync(join(ROOT, SITE_DATA_PATH), "utf8");
    // Run `bun run site-data` and commit the result when this fails.
    expect(checkedIn).toBe(renderSiteData(data));
  });

  test("every static number on the page matches the data file, and every value is shown", () => {
    const bound = [...html.matchAll(/<(\w+)[^>]*\sdata-k="([^"]+)"[^>]*>([^<]*)<\/\1>/g)].map((m) => ({
      key: m[2]!,
      text: decode(m[3]!),
    }));
    expect(bound.length).toBeGreaterThan(0);
    for (const { key, text } of bound) {
      expect({ key, text }).toEqual({ key, text: data.text[key]! });
    }
    const scripted = [...html.matchAll(/DATA\.text\["([^"]+)"\]/g)].map((m) => m[1]!);
    expect([...new Set([...bound.map((b) => b.key), ...scripted])].sort()).toEqual(Object.keys(data.text).sort());
  });

  test("the page no longer hardcodes demo scores or boxes", () => {
    expect(html).not.toContain("const VIS = [");
    expect(html).not.toContain("contrast_drop");
    expect(html).not.toContain("0 of 89");
    expect(html).not.toContain("findByEmail");
    expect(html).toContain('fetch("assets/site-data.json")');
  });

  test("the page's screenshot paths are the copies the parity manifest declares", () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, PARITY_MANIFEST_PATH), "utf8")) as {
      copies: { source: string; target: string }[];
    };
    const targetOf = (source: string) => manifest.copies.find((c) => c.source === source)?.target;
    const shots = html.match(/const SHOTS = \{([\s\S]*?)\n\s*\};/)?.[1] ?? "";
    for (const screen of data.visual.screens) {
      const before = targetOf(`demo/ui-drift/repo/docs/img/${screen.id}.png`);
      const after = targetOf(`demo/ui-drift/fresh/docs/img/${screen.id}.png`);
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      expect(shots).toContain(`"${screen.id}": ["${before!.replace(/^docs\//, "")}", "${after!.replace(/^docs\//, "")}"]`);
    }
  });

  test("every check on every changed screen shows the recorded run's score and band", () => {
    const run = JSON.parse(LIVE_RUN_TEXT) as LiveRun;
    const scores = Object.fromEntries(
      data.visual.screens.map((s) => [s.id, s.scores?.map((c) => `${c.key} ${c.probability} ${c.band}`) ?? null]),
    );
    expect(scores).toEqual({
      "cluster-settings": ["layout_shift 0.67 uncertain", "changed_label 0.99 flag", "truncated_text 0.03 clear", "contrast_regression 0.44 uncertain"],
      "deploy-form": ["layout_shift 0.34 uncertain", "changed_label 0.96 flag", "truncated_text 0.98 flag", "contrast_regression 0.97 flag"],
      overview: ["layout_shift 1.00 flag", "changed_label 0.35 uncertain", "truncated_text 0.10 clear", "contrast_regression 0.35 uncertain"],
      "audit-log": null,
    });
    for (const screen of data.visual.screens) {
      const live = run.screens.find((s) => s.imagePath === `docs/img/${screen.id}.png`)!;
      expect(screen.scores?.map((c) => [c.key, Number(c.probability), c.band]) ?? null).toEqual(
        live.checks?.map((c) => [c.key, Number(c.probability.toFixed(2)), c.band]) ?? null,
      );
    }
    expect(data.visual.liveRun).toEqual({
      source: LIVE_RUN_PATH,
      date: "2026-12-02",
      model: "jev-1.14.0",
      screens: 4,
      scored: 3,
      calls: 6,
      inputTokens: 56350,
      cost: "$0.00237",
    });
    expect(html).not.toContain("not recorded");
  });

  test("boxes are the ones the overlays draw, inside the image", () => {
    const byId = Object.fromEntries(data.visual.screens.map((s) => [s.id, s]));
    const drawn = (id: string) => byId[id]!.boxes.map((f) => `${f.band} ${f.key} ${f.probability}`);
    expect(drawn("cluster-settings")).toEqual(["flag changed_label 0.99"]);
    expect(drawn("overview")).toEqual(["flag layout_shift 1.00"]);
    // changed_label 0.96 shares the truncated_text box, so the overlay draws it once at 0.98.
    // contrast_regression spans two separate faded text lines, so each gets its own tight box.
    expect(drawn("deploy-form")).toEqual([
      "flag contrast_regression 0.97",
      "flag contrast_regression 0.97",
      "flag truncated_text 0.98",
    ]);
    expect(byId["audit-log"]!.boxes).toEqual([]);
    expect(byId["audit-log"]!.identical).toBe(true);
    // Snapped to the full renamed action bar (Discard draft + Apply & Reload), from x 642 to x 906 of 960.
    const settings = byId["cluster-settings"]!.boxes[0]!.box;
    expect(Math.round(settings.left * 960)).toBe(642);
    expect(Math.round((settings.left + settings.width) * 960)).toBe(907);
    for (const screen of data.visual.screens) {
      for (const f of screen.boxes) {
        expect(f.box.left).toBeGreaterThanOrEqual(0);
        expect(f.box.top).toBeGreaterThanOrEqual(0);
        expect(f.box.left + f.box.width).toBeLessThanOrEqual(1);
        expect(f.box.top + f.box.height).toBeLessThanOrEqual(1);
      }
    }
  });

  test("an unedited copy of live-run.json builds", () => {
    expect(buildWithEdit("docs", () => {}).visual).toEqual(data.visual);
  });

  test("a tampered score in live-run.json fails the build", () => {
    const PIN = /not the recorded run in LIVE_RUN_SHA256/;
    // A score no overlay draws, in the same band. Only the pin can catch this one.
    const quiet = (run: any) => (checkOf(run, "cluster-settings", "layout_shift").probability = 0.68);
    expect(withLiveRun(quiet, false)).toThrow(PIN);
    // Behind the pin, a score that leaves its band fails routing.
    const crossesBand = (run: any) => (checkOf(run, "overview", "contrast_regression").probability = 0.25);
    expect(withLiveRun(crossesBand, false)).toThrow(PIN);
    expect(withLiveRun(crossesBand, true)).toThrow(/overview\.png contrast_regression p 0\.25 routes to clear, not uncertain/);
    // A drawn score, kept consistent with its screen, no longer reproduces the overlay.
    const drawn = (run: any) => {
      checkOf(run, "overview", "layout_shift").probability = 0.99;
      screenOf(run, "overview").probability = 0.99;
    };
    expect(withLiveRun(drawn, true)).toThrow(/re-rendering the recorded scores and boxes doesn't reproduce docs\/assets\/docs__img__overview\.annotated\.png/);
    // So does a moved box that no longer lands on the same region.
    const moved = (run: any) => {
      checkOf(run, "deploy-form", "truncated_text").box.left = 0.05;
      checkOf(run, "deploy-form", "truncated_text").box.right = 0.2;
    };
    expect(withLiveRun(moved, true)).toThrow(/doesn't reproduce docs\/assets\/docs__img__deploy-form/);
    // And totals that don't add up.
    expect(withLiveRun((run) => (run.cost.inputTokens = 50000), true)).toThrow(/add up to 56350 input tokens/);
  });

  test("a check missing from live-run.json fails the build instead of showing as not recorded", () => {
    const drop = (key: string) => (run: any) => {
      const screen = screenOf(run, "cluster-settings");
      screen.checks = screen.checks.filter((c: any) => c.key !== key);
    };
    expect(withLiveRun(drop("truncated_text"), false)).toThrow(/not the recorded run/);
    expect(withLiveRun(drop("truncated_text"), true)).toThrow(/cluster-settings: docs\/assets\/live-run\.json has 0 truncated_text scores, not 1/);
    // A dropped screen fails too. One with Jev calls breaks the totals, so drop the one without.
    const dropScreen = (run: any) => (run.screens = run.screens.filter((s: any) => s.imagePath !== "docs/img/audit-log.png"));
    expect(withLiveRun(dropScreen, true)).toThrow(/records docs\/img\/cluster-settings\.png, docs\/img\/deploy-form\.png, docs\/img\/overview\.png, and the demo shows/);
  });

  test("an overlay that doesn't match the recorded run fails the build", () => {
    const overlay = "docs/assets/docs__img__deploy-form.annotated.png";
    const swap = (root: string) =>
      writeFileSync(join(root, overlay), readFileSync(join(ROOT, "docs/assets/docs__img__overview.annotated.png")));
    expect(() => buildWithEdit("docs", swap)).toThrow(/deploy-form: docs\/assets\/docs__img__deploy-form\.annotated\.png isn't the overlay the recorded run wrote/);
    // Pinning the swapped file's hash in live-run.json still fails, because the scores don't draw it.
    expect(() =>
      buildWithEdit(
        "docs",
        (root) => {
          swap(root);
          const run = JSON.parse(LIVE_RUN_TEXT);
          screenOf(run, "deploy-form").overlay.sha256 = sha256(new Uint8Array(readFileSync(join(root, overlay))));
          writeFileSync(join(root, LIVE_RUN_PATH), renderLiveRun(run));
        },
        currentPin,
      ),
    ).toThrow(/re-rendering the recorded scores and boxes doesn't reproduce docs\/assets\/docs__img__deploy-form/);
  });

  test("demo/live-run.ts keeps only a full live run", () => {
    const run = JSON.parse(LIVE_RUN_TEXT) as LiveRun;
    // The report fields the projection reads, rebuilt from the recorded file.
    const decision = (band: string) => ({ band, escalatedDueToFailure: false });
    const meta = (screen: LiveRun["screens"][number], step: string) => {
      const c = screen.calls.find((x) => x.step === step);
      return c === undefined ? null : { model: c.model, requestId: c.requestId, inputTokens: c.inputTokens, estimatedCostUsd: c.costUsd };
    };
    const report = (): any => ({
      tool: run.tool,
      mode: "live",
      models: run.models,
      thresholds: run.thresholds,
      visualSkipped: [],
      cost: { calls: run.cost.calls, callsWithUsage: run.cost.callsWithUsage, reportedInputTokens: run.cost.inputTokens, reportedCostUsd: run.cost.costUsd },
      visual: run.screens.map((s) => ({
        imagePath: s.imagePath,
        status: s.status,
        decision: decision(s.band),
        probability: s.probability,
        deterministic: { storedSha256: s.storedSha256, freshSha256: s.freshSha256 },
        checks: s.checks?.map((c) => ({ ...c, decision: decision(c.band), boxError: null })) ?? null,
        meta: { checks: meta(s, "checks"), boxes: meta(s, "boxes") },
        error: null,
      })),
    });
    const overlaySha = (name: string) => run.screens.find((s) => s.overlay?.path === `docs/assets/${name}`)!.overlay!.sha256;
    const project = (r: DocsDriftReport) => projectLiveRun(r, run.date, overlaySha);
    expect(renderLiveRun(project(report()))).toBe(LIVE_RUN_TEXT);
    expect(() => project({ ...report(), mode: "stub" })).toThrow(/stub run, not a live one/);
    const failedBox = report();
    failedBox.visual[0].checks[1].boxError = "HTTP 500";
    expect(() => project(failedBox)).toThrow(/changed_label box failed in the run/);
    const missing = report();
    missing.visual[1].checks.pop();
    expect(() => project(missing)).toThrow(/has 0 contrast_regression scores/);
  });

  test("the recorded run scored the pinned captures", () => {
    const run = JSON.parse(LIVE_RUN_TEXT) as LiveRun;
    for (const screen of run.screens) {
      expect(screen.storedSha256).toBe(CAPTURE_INPUTS_SHA256[`demo/ui-drift/repo/${screen.imagePath}`]!);
      expect(screen.freshSha256).toBe(CAPTURE_INPUTS_SHA256[`demo/ui-drift/fresh/${screen.imagePath}`]!);
    }
    expect(withLiveRun((run) => (screenOf(run, "overview").freshSha256 = "0".repeat(64)), true)).toThrow(
      /overview: docs\/assets\/live-run\.json scored different captures than demo\/ui-drift holds/,
    );
  });

  test("captions are built from facts the capture source shows", () => {
    expect(data.visual.screens.map((s) => s.change)).toEqual(SCREENS.map((s) => captionFor(s.facts)));
    expect(data.visual.screens.find((s) => s.id === "deploy-form")!.change).toBe(
      "The Start rolling deployment button clips its label, and the subtitle and digest label fade into the background.",
    );
  });

  test("a fact the capture source doesn't show fails the build", () => {
    const withFacts = (id: string, facts: ScreenSpec["facts"]): ScreenSpec[] =>
      SCREENS.map((s) => (s.id === id ? { ...s, facts } : s));
    // Same words, reversed meaning.
    expect(() => buildSiteData(ROOT, withFacts("cluster-settings", [{ kind: "renamed", from: "Discard draft", to: "Reset defaults" }]))).toThrow(
      /doesn't show that Discard draft became Reset defaults/,
    );
    expect(() => buildSiteData(ROOT, withFacts("overview", [{ kind: "removed", text: "Pods", noun: "card", selector: 'class="card"' }]))).toThrow(
      /the Pods card is gone/,
    );
    expect(() =>
      buildSiteData(ROOT, withFacts("deploy-form", [{ kind: "faded", name: "replica label", selector: "<label", text: "Replica count" }])),
    ).toThrow(/the replica label changed color/);
    expect(() => buildSiteData(ROOT, withFacts("overview", [{ kind: "unchanged" }]))).toThrow(/the screen is unchanged/);
    expect(() => buildSiteData(ROOT, withFacts("audit-log", [{ kind: "removed", text: "Audit Log", noun: "title", selector: "title" }]))).toThrow();
  });

  test("any edit to the capture inputs fails the build until the captions are reviewed", () => {
    const REVIEW = /changed since the captions in demo\/site-data\.ts were reviewed/;
    // An unchanged copy builds.
    expect(buildWithDemoEdit(() => {}).visual.screens.map((s) => s.change)).toEqual(data.visual.screens.map((s) => s.change));
    // CSS that would unclip the button, however it's written, and an edit that changes nothing visible.
    const withBaseCss = (css: string) => withCapture((source) => source.replace("const BASE_CSS = `\n", `const BASE_CSS = \`\n  ${css}\n`));
    expect(withBaseCss(".btn-primary { min-inline-size: 400px }")).toThrow(REVIEW);
    expect(withBaseCss("button { color: red; }")).toThrow(REVIEW);
    expect(withCapture((source) => source.replace("const BASE_CSS = `", 'const EXTRA = "button { width: auto }";\nconst BASE_CSS = `'))).toThrow(REVIEW);
    expect(withCapture((source) => `${source}\n`)).toThrow(REVIEW);
    // A recaptured PNG counts too.
    expect(() =>
      buildWithDemoEdit((root) => {
        const png = join(root, "demo/ui-drift/fresh/docs/img/deploy-form.png");
        const bytes = readFileSync(png);
        writeFileSync(png, Buffer.concat([bytes, Buffer.from([0])]));
      }),
    ).toThrow(REVIEW);
  });

  test("the low-contrast check uses the WCAG ratio", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#1e293b", "#0f172a")).toBeLessThan(1.5);
    expect(contrastRatio("#94a3b8", "#0f172a")).toBeGreaterThan(4.5);
  });

  test("demo titles and tab labels are bound to the data, in screen order", () => {
    for (const [i, screen] of data.visual.screens.entries()) {
      expect(html).toMatch(new RegExp(`<button[^>]*data-v="${i}"[^>]*data-k="visual\\.tab\\.${screen.id}"`));
    }
    expect(html).toMatch(/id="v-title" data-k="visual\.title"/);
    expect(html).toMatch(/data-sc="risky" data-k="supplyChain\.tab\.risky"/);
    expect(html).toMatch(/data-sc="clean" data-k="supplyChain\.tab\.clean"/);
    expect(html).toMatch(/data-st="hono" data-k="secTriage\.tab\.hono"/);
    expect(html).toMatch(/data-st="missing" data-k="secTriage\.tab\.unverified"/);
  });

  test("demo tabs stay disabled until the data loads", () => {
    const tabs = [...html.matchAll(/<button[^>]*data-(?:v|sc|st)="[^"]+"[^>]*>/g)].map((m) => m[0]);
    expect(tabs.length).toBe(8);
    for (const tab of tabs) expect(tab).toContain(" disabled");
    const success = html.slice(html.indexOf(".then((data) => {"), html.indexOf(".catch(() => {"));
    expect(success).toContain("(b.disabled = false)");
    expect(html.slice(html.indexOf(".catch(() => {"))).not.toContain("disabled = false");
  });

  test("sec-triage numbers come from the scale run and fixture 09", () => {
    expect(data.text["sec.total"]).toBe("42");
    expect(data.secTriage.hono.shown).toBe("0.92");
    expect(data.secTriage.hono.impacts[0]).toBe("0.86");
    expect(data.secTriage.unverified.missingSymbols).toContain("UserRepository.findByName");
    expect(data.secTriage.unverified.missingPaths).toContain("src/db/users.ts");
    expect(data.secTriage.unverified.reproSection).toBe(true);
  });

  test("the site version badge matches package.json and every tablist implements W3C ARIA tab semantics", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    expect(html).toContain(`<span class="ver">v${pkg.version}</span>`);
    const tablists = [...html.matchAll(/<div class="seg"[^>]*role="tablist"[^>]*>([\s\S]*?)<\/div>/g)];
    expect(tablists.length).toBeGreaterThanOrEqual(5);
    for (const m of tablists) {
      const buttons = [...m[1]!.matchAll(/<button\b[^>]*>/g)].map((b) => b[0]);
      expect(buttons.length).toBeGreaterThan(1);
      for (const btn of buttons) {
        expect(btn).toContain('role="tab"');
        expect(btn).toMatch(/aria-selected="(?:true|false)"/);
        expect(btn).toMatch(/aria-controls="[^"]+"/);
        expect(btn).toMatch(/tabindex="(?:0|-1)"/);
        const controls = btn.match(/aria-controls="([^"]+)"/)![1]!;
        expect(html).toMatch(new RegExp(`id="${controls}"[^>]*role="tabpanel"[^>]*tabindex="0"`));
      }
    }
    expect(html).toContain('ev.key === "ArrowRight"');
    expect(html).toContain('ev.key === "ArrowLeft"');
  });

  test("web fonts load without blocking the first paint, with a no-JavaScript fallback", () => {
    const external = /<link\b(?=[^>]*\brel="stylesheet")[^>]*\bhref="(https:[^"]+)"[^>]*>/g;
    const fallback = [...html.matchAll(/<noscript>(.*?)<\/noscript>/gs)].map((m) => m[1]!).join("");
    const links = [...html.replace(/<noscript>.*?<\/noscript>/gs, "").matchAll(external)];
    expect(links.length).toBeGreaterThan(0);
    for (const [tag, href] of links) {
      expect(tag).toContain('media="print"');
      expect(tag).toContain(`onload="this.media='all'"`);
      expect(href).toContain("display=swap");
      expect([...fallback.matchAll(external)].map((m) => m[1])).toContain(href);
    }
  });
});
