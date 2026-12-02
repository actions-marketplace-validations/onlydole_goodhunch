import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSiteData, PARITY_MANIFEST_PATH, renderSiteData, SCREENS, SITE_DATA_PATH, type ScreenSpec } from "./site-data.ts";

const ROOT = join(import.meta.dir, "..");
const html = readFileSync(join(ROOT, "docs/index.html"), "utf8");

function decode(text: string): string {
  return text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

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

  test("a caption that no longer matches the demo source fails the build", () => {
    const stale = SCREENS.map((s) => (s.id === "cluster-settings" ? { ...s, evidence: [...s.evidence, "Save changes"] } : s));
    expect(() => buildSiteData(ROOT, stale)).toThrow(/no longer contains Save changes/);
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
