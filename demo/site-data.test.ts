import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSiteData,
  CAPTURE_SCRIPT,
  captionFor,
  contrastRatio,
  PARITY_MANIFEST_PATH,
  renderSiteData,
  SCREENS,
  SITE_DATA_PATH,
  type ScreenSpec,
} from "./site-data.ts";

const ROOT = join(import.meta.dir, "..");
const html = readFileSync(join(ROOT, "docs/index.html"), "utf8");

function decode(text: string): string {
  return text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

const CAPTURE_SOURCE = readFileSync(join(ROOT, CAPTURE_SCRIPT), "utf8");

/** Builds the site data against a copy of the repo after `edit` changes files under demo. */
function buildWithDemoEdit(edit: (demoRoot: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "site-data-pin-"));
  try {
    for (const entry of readdirSync(ROOT)) if (entry !== "demo") symlinkSync(join(ROOT, entry), join(root, entry));
    cpSync(join(ROOT, "demo"), join(root, "demo"), { recursive: true });
    edit(root);
    return buildSiteData(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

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

  test("records the scores and boxes the overlays show, with boxes inside the image", () => {
    const byId = Object.fromEntries(data.visual.screens.map((s) => [s.id, s]));
    expect(byId["cluster-settings"]!.flagged.map((f) => `${f.key} ${f.probability}`)).toEqual(["changed_label 0.99"]);
    expect(byId["overview"]!.flagged.map((f) => `${f.key} ${f.probability}`)).toEqual(["layout_shift 0.99"]);
    expect(byId["deploy-form"]!.flagged.map((f) => `${f.key} ${f.probability}`)).toEqual([
      "truncated_text 0.98",
      "contrast_regression 0.96",
    ]);
    expect(byId["audit-log"]!.identical).toBe(true);
    // The Settings box spans both renamed buttons, which start at x 642 and end at x 907 of 960.
    const settings = byId["cluster-settings"]!.flagged[0]!.box;
    expect(settings.left * 960).toBeLessThan(755);
    expect((settings.left + settings.width) * 960).toBeGreaterThan(900);
    for (const screen of data.visual.screens) {
      for (const f of screen.flagged) {
        expect(f.box.left).toBeGreaterThanOrEqual(0);
        expect(f.box.top).toBeGreaterThanOrEqual(0);
        expect(f.box.left + f.box.width).toBeLessThanOrEqual(1);
        expect(f.box.top + f.box.height).toBeLessThanOrEqual(1);
      }
    }
  });

  test("a score or box that differs from the recorded overlay fails the build", () => {
    const withScore = (p: number): ScreenSpec[] =>
      SCREENS.map((s) => (s.id === "overview" ? { ...s, recorded: [{ ...s.recorded[0]!, probability: p }] } : s));
    expect(() => buildSiteData(ROOT, withScore(1))).toThrow(/doesn't reproduce docs\/assets\/docs__img__overview\.annotated\.png/);
    const oneRegion = SCREENS.map((s) =>
      s.id === "overview" ? { ...s, recorded: [{ ...s.recorded[0]!, regions: [0] }] } : s,
    );
    expect(() => buildSiteData(ROOT, oneRegion)).toThrow(/doesn't reproduce/);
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
});
