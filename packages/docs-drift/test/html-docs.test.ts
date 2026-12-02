import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JevRunner } from "@goodhunch/core";
import { main } from "../src/cli.ts";
import { analyzeDeterministic, type AssetParityRule } from "../src/deterministic.ts";
import { extractHtmlLinks, extractHtmlText } from "../src/html.ts";
import { isDocPath, matchDocGlob, parseDocSections, splitSections } from "../src/markdown.ts";
import { runDocsDrift } from "../src/pipeline.ts";
import { loadFixtureCase, loadFixtureCases, runReplay } from "../src/replay.ts";
import { loadRepoSnapshot, snapshotFromRecord } from "../src/repo.ts";
import { renderMarkdown } from "../src/report.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const HTML_FIXTURES = join(import.meta.dir, "..", "fixtures", "html-cases");

describe("HTML documentation drift reproduction", () => {
  test("treats docs/**/*.html as documentation paths", () => {
    expect(isDocPath("docs/index.html")).toBe(true);
    expect(isDocPath("docs/guide/getting-started.html")).toBe(true);
    expect(isDocPath("docs/legacy/page.htm")).toBe(true);
    expect(isDocPath("src/template.html")).toBe(false);
    expect(isDocPath("docs/__tests__/fixture.html")).toBe(false);
  });

  test("extracts image refs from img, picture/source srcset, CSS url(), and inline script in stale-Pages-image fixture", () => {
    const fixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-image"));
    const analysis = analyzeDeterministic(fixture.diff, fixture.repo);
    expect(analysis.docsScanned).toBe(1);
    const images = new Set(analysis.screenshots.map((s) => s.imagePath));
    expect(images.has("docs/assets/settings-before.png")).toBe(true);
    expect(images.has("docs/assets/settings-after.png")).toBe(true);
    expect(images.has("docs/assets/deploy-before.png")).toBe(true);
    expect(images.has("docs/assets/deploy-after.png")).toBe(true);
    expect(images.has("docs/assets/status.png")).toBe(true);
    expect(images.has("docs/assets/status-2x.png")).toBe(true);
    expect(images.has("docs/assets/hero-bg.png")).toBe(true);
    expect(images.has("docs/assets/commented-out.png")).toBe(false);
  });

  test("flags stale GitHub Pages images referenced in img tags and inline JS through visual-drift", async () => {
    const fixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-image"));
    const report = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
      freshCaptures: (p) => fixture.fresh!.readBytes(p),
    });

    const byImage = new Map(report.visual.map((v) => [v.imagePath, v]));
    expect(byImage.get("docs/assets/settings-before.png")?.status).toBe("unchanged");
    expect(byImage.get("docs/assets/settings-after.png")?.decision.band).toBe("flag");
    expect(byImage.get("docs/assets/deploy-after.png")?.decision.band).toBe("flag");
  });

  test("parses HTML headings into sections while excluding style and script boilerplate", () => {
    const fixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-html-text"));
    const html = fixture.repo.readText("docs/index.html")!;
    const sections = parseDocSections("docs/index.html", html);
    expect(sections.map((s) => s.heading)).toContain("Server Configuration");
    expect(sections.map((s) => s.heading)).toContain("Cluster Settings");
    expect(sections.map((s) => s.heading)).toContain("License");
    for (const s of sections) {
      expect(s.text).not.toContain("--out-dir");
      expect(s.text).not.toContain(":root");
    }
    expect(splitSections("docs/index.html", html).map((c) => c.id)).toContain("docs/index.html#server-configuration");
  });

  test("catches stale CLI flag deterministically and stale default/UI text via text-drift in HTML docs", async () => {
    const fixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-html-text"));
    const report = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
      xray: true,
    });

    const removedFlagErrors = report.deterministic.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );
    expect(removedFlagErrors.map((f) => `${f.doc}:${f.line}:${f.subject}`)).toEqual(["docs/cli.html:15:--out-dir"]);

    const indexText = report.text.find((r) => r.doc === "docs/index.html");
    expect(indexText?.status).toBe("scored");
    expect(indexText?.decision.band).toBe("flag");
    expect(indexText?.xray?.ok).toBe(true);
  });

  test("replays both HTML fixtures with 100% precision and 0 missed positives", async () => {
    const cases = loadFixtureCases(HTML_FIXTURES);
    const replay = await runReplay(cases, {
      runner: createDocsDriftStubRunner(),
      mode: "stub",
    });
    expect(replay.cases).toBe(2);
    expect(replay.text.metrics.flaggedCount).toBe(2);
    expect(replay.text.metrics.missedPositivesInClear).toBe(0);
    expect(replay.visual.metrics.flaggedCount).toBe(2);
    expect(replay.visual.metrics.clearedCount).toBe(1);
    expect(replay.visual.metrics.missedPositivesInClear).toBe(0);
  });
});

describe("configurable doc globs, HTML edge cases, and asset parity", () => {
  test("supports configurable docGlobs for HTML docs outside docs/", () => {
    expect(matchDocGlob("site/landing.html", "site/**/*.html")).toBe(true);
    expect(matchDocGlob("site/nested/guide.html", "site/**/*.html")).toBe(true);
    expect(matchDocGlob("site/landing.html", "site/*.html")).toBe(true);
    expect(matchDocGlob("site/nested/guide.html", "site/*.html")).toBe(false);
    expect(isDocPath("site/landing.html")).toBe(false);
    expect(isDocPath("site/landing.html", ["site/**/*.html"])).toBe(true);

    const fixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-html-text"));
    const withoutGlob = analyzeDeterministic(fixture.diff, fixture.repo);
    expect(withoutGlob.findings.some((f) => f.doc === "site/landing.html")).toBe(false);

    const withGlob = analyzeDeterministic(fixture.diff, fixture.repo, { docGlobs: ["site/**/*.html"] });
    const landingErr = withGlob.findings.find((f) => f.doc === "site/landing.html");
    expect(landingErr).toMatchObject({
      kind: "removed-identifier-documented",
      severity: "error",
      doc: "site/landing.html",
      line: 10,
      subject: "--out-dir",
    });
  });

  test("handles multiline img tags, inline style url(), comments, ignore markers, and 1:1 line alignment", () => {
    const html = [
      "<!doctype html>",
      "<html>",
      "<head><style>",
      "/* background: url('assets/ignored-css.png'); */",
      ".card { background: url('assets/card.png'); }",
      "@font-face { src: url('fonts/geist.woff2'); }",
      "</style></head>",
      "<body>",
      "<!-- <img src=\"assets/ignored-html.png\"> -->",
      "<div style=\"background-image: url(assets/inline-bg.webp)\">",
      "  <img",
      "    alt=\"Multiline\"",
      "    src=\"assets/multiline.png\"",
      "  />",
      "</div>",
      "<!-- docs-drift-ignore -->",
      "<p>Legacy <code>--old-flag</code> mention</p>",
      "</body>",
      "</html>",
    ].join("\n");

    const links = extractHtmlLinks(html);
    expect(links).toEqual([
      { target: "assets/card.png", line: 5, isImage: true },
      { target: "assets/inline-bg.webp", line: 10, isImage: true },
      { target: "assets/multiline.png", line: 13, isImage: true },
    ]);

    const text = extractHtmlText(html);
    expect(text.split("\n").length).toBe(html.split("\n").length);

    const repo = snapshotFromRecord({
      "docs/page.html": html,
      "src/cli.ts": 'program.option("--new-flag");\n',
    });
    const diff = [
      "diff --git a/src/cli.ts b/src/cli.ts",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -1 +1 @@",
      '-program.option("--old-flag");',
      '+program.option("--new-flag");',
      "",
    ].join("\n");
    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.findings.filter((f) => f.kind === "removed-identifier-documented")).toEqual([]);
  });

  test("flags byte-hash mismatches for declared asset parity copies without needing --fresh", () => {
    const fixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-image"));
    const rules: AssetParityRule[] = [
      { source: "demo/ui-drift/fresh/docs/img/settings.png", target: "docs/assets/settings-after.png" },
      { source: "demo/ui-drift/fresh/docs/img/deploy.png", target: "docs/assets/deploy-after.png" },
      { source: "docs/assets/settings-before.png", target: "docs/assets/settings-before.png" },
      { source: "demo/ui-drift/fresh/docs/img/missing.png", target: "docs/assets/status.png" },
    ];
    const analysis = analyzeDeterministic(fixture.diff, fixture.repo, { assetParity: rules });
    const parity = analysis.findings.filter((f) => f.kind === "stale-copied-asset");
    expect(parity.map((f) => `${f.doc}:${f.line}:${f.subject}:${f.context.reason ?? "mismatch"}`)).toEqual([
      "docs/index.html:16:docs/assets/status.png:source-missing",
      "docs/index.html:19:docs/assets/settings-after.png:mismatch",
      "docs/index.html:32:docs/assets/deploy-after.png:mismatch",
    ]);
  });

  test("extracts all 8 showcase images and verifies parity on the real GoodHunch docs/index.html", () => {
    const html = readFileSync(join(REPO_ROOT, "docs/index.html"), "utf8");
    const links = extractHtmlLinks(html);
    const localImages = new Set(links.filter((l) => l.isImage).map((l) => l.target));
    expect([...localImages].sort()).toEqual([
      "assets/audit-log-after.png",
      "assets/audit-log-before.png",
      "assets/cluster-settings-after.png",
      "assets/cluster-settings-before.png",
      "assets/deploy-form-after.png",
      "assets/deploy-form-before.png",
      "assets/overview-after.png",
      "assets/overview-before.png",
    ]);

    const sections = parseDocSections("docs/index.html", html);
    expect(sections.map((s) => s.heading)).toContain("Catch outdated docs and updated UI");
    expect(sections.map((s) => s.heading)).toContain("Eleven cents across 364 unseen items");
    expect(extractHtmlText(html).split("\n").length).toBe(html.split("\n").length);

    // The same manifest .github/workflows/docs-drift.yml passes to --asset-parity.
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, ".github/docs-drift-asset-parity.json"), "utf8")) as {
      copies: AssetParityRule[];
    };
    expect(manifest.copies).toHaveLength(8);
    const repo = loadRepoSnapshot(REPO_ROOT);
    const analysis = analyzeDeterministic("", repo, { assetParity: manifest.copies });
    expect(analysis.findings.filter((f) => f.kind === "stale-copied-asset")).toEqual([]);
    expect(analysis.skippedHtmlDocs).toEqual([]);
  });

  test("HTML text and visual checks fail open on Jev errors", async () => {
    const failingRunner: JevRunner = {
      async evaluate() {
        return { ok: false, error: "simulated timeout", status: undefined, latencyMs: 5 };
      },
    };
    const imgFixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-image"));
    const imgReport = await runDocsDrift({
      diff: imgFixture.diff,
      repo: imgFixture.repo,
      mode: "live",
      runner: failingRunner,
      freshCaptures: (p) => imgFixture.fresh!.readBytes(p),
    });
    expect(imgReport.summary.failedOpen).toBe(2);
    expect(imgReport.visual.filter((v) => v.status === "failed").every((v) => v.decision.band === "clear")).toBe(true);

    const textFixture = loadFixtureCase(join(HTML_FIXTURES, "pages-stale-html-text"));
    const textReport = await runDocsDrift({
      diff: textFixture.diff,
      repo: textFixture.repo,
      mode: "live",
      runner: failingRunner,
    });
    const indexResult = textReport.text.find((t) => t.doc === "docs/index.html");
    expect(indexResult?.status).toBe("failed");
    expect(indexResult?.decision.band).toBe("clear");
    expect(renderMarkdown(textReport)).toContain("### Failed open");
  });

  test("CLI accepts --doc-glob and --asset-parity manifest", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "docs-drift-html-cli-"));
    try {
      const manifest = join(tmp, "parity.json");
      const jsonOut = join(tmp, "report.json");
      const mdOut = join(tmp, "report.md");
      writeFileSync(
        manifest,
        JSON.stringify({
          copies: [{ source: "demo/ui-drift/fresh/docs/img/settings.png", target: "docs/assets/settings-after.png" }],
        }),
      );
      const fixtureDir = join(HTML_FIXTURES, "pages-stale-image");
      const code = await main([
        "check",
        "--deterministic-only",
        "--repo",
        join(fixtureDir, "repo"),
        "--diff",
        join(fixtureDir, "pr.diff"),
        "--asset-parity",
        manifest,
        "--fail-on",
        "error",
        "--json",
        jsonOut,
        "--markdown",
        mdOut,
      ]);
      expect(code).toBe(1);
      const md = readFileSync(mdOut, "utf8");
      expect(md).toContain("docs/assets/settings-after.png");
      expect(md).toContain("sha256 mismatch");

      writeFileSync(manifest, JSON.stringify([{ source: "../outside.png", target: "docs/assets/settings-after.png" }]));
      const silence = process.stderr.write;
      process.stderr.write = () => true;
      try {
        expect(await main(["check", "--deterministic-only", "--repo", join(fixtureDir, "repo"), "--diff", join(fixtureDir, "pr.diff"), "--asset-parity", manifest])).toBe(2);
      } finally {
        process.stderr.write = silence;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reads a bare < in HTML text as text, so it can't swallow the rest of the page", () => {
    const html = ["<p>Use it when a < b, it's fine.</p>", "<h2>Flags</h2>", "<p>Pass <code>--out-dir</code> to pick it.</p>"].join("\n");
    const text = extractHtmlText(html).split("\n");
    expect(text[0]).toContain("a < b, it's fine.");
    expect(text[1]).toBe("## Flags");
    expect(text[2]).toContain("`--out-dir`");
  });
});

describe("generated and minified HTML floods", () => {
  const page = (body: string) => `<!doctype html>\n<html>\n<body>\n<p>${body}</p>\n</body>\n</html>\n`;

  test("skips generator output and minified pages, and caps the rest with docs the PR changed first", () => {
    const files: Record<string, string> = {
      "docs/api/index.html": `<!doctype html><html><head><meta name="generator" content="TypeDoc 0.26"></head>\n<body><p>--out-dir</p></body></html>\n`,
      "docs/min.html": `<p>${"x".repeat(3000)} --out-dir</p>`,
      "src/cli.ts": 'program.option("--output");\n',
    };
    for (let i = 0; i < 5; i++) files[`docs/page-${i}.html`] = page(`Run quarry build --out-dir ${i}`);
    const repo = snapshotFromRecord(files);
    const diff = [
      "diff --git a/src/cli.ts b/src/cli.ts",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -1 +1 @@",
      '-program.option("--out-dir");',
      '+program.option("--output");',
      "diff --git a/docs/page-4.html b/docs/page-4.html",
      "--- a/docs/page-4.html",
      "+++ b/docs/page-4.html",
      "@@ -4 +4 @@",
      "-<p>old</p>",
      "+<p>Run quarry build --out-dir 4</p>",
      "",
    ].join("\n");
    const analysis = analyzeDeterministic(diff, repo, { maxHtmlDocs: 2 });
    expect(analysis.skippedHtmlDocs).toEqual([
      { path: "docs/api/index.html", reason: "generated" },
      { path: "docs/min.html", reason: "minified" },
      { path: "docs/page-1.html", reason: "cap" },
      { path: "docs/page-2.html", reason: "cap" },
      { path: "docs/page-3.html", reason: "cap" },
    ]);
    const flagged = analysis.findings.filter((f) => f.kind === "removed-identifier-documented").map((f) => f.doc);
    expect(new Set(flagged)).toEqual(new Set(["docs/page-0.html", "docs/page-4.html"]));
  });

  test("lists skipped HTML docs in the Markdown checklist", async () => {
    const files: Record<string, string> = { "docs/api.html": `<p>${"y".repeat(5000)}</p>` };
    const report = await runDocsDrift({ diff: "", repo: snapshotFromRecord(files), mode: "deterministic-only" });
    const md = renderMarkdown(report);
    expect(md).toContain("### Skipped HTML docs");
    expect(md).toContain("`docs/api.html` · minified");
    expect(report.log).toContain("HTML doc docs/api.html skipped (minified)");
  });

  test("CLI rejects a --max-html-docs value that isn't a whole number", async () => {
    const fixtureDir = join(HTML_FIXTURES, "pages-stale-html-text");
    const errors: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      errors.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await main(["check", "--deterministic-only", "--repo", join(fixtureDir, "repo"), "--diff", join(fixtureDir, "pr.diff"), "--max-html-docs", "1.5"]);
      expect(code).toBe(2);
    } finally {
      process.stderr.write = original;
    }
    expect(errors.join("")).toContain("--max-html-docs must be a whole number, got 1.5");
  });
});
