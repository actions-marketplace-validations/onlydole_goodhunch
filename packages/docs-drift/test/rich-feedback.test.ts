import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhExec } from "@goodhunch/core";
import { MANIFEST_FILE, writeVisualArtifacts } from "../src/artifacts.ts";
import { renderFocusCard, renderFocusCardPng, renderFocusSheet } from "../src/focus-card.ts";
import { hostedEntries, publishRunImages, readImageManifest, RUN_REF_PREFIX } from "../src/images.ts";
import { runDocsDrift, type DocsDriftReport } from "../src/pipeline.ts";
import { Canvas, decodePng, isPng } from "../src/png.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { renderCheckRun } from "../src/report.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { attachAlt, renderRichSummary } from "../src/summary.ts";
import { CASES } from "./helpers.ts";

const SHA = "fcf34a342a3918c0f425df6875466f3b6b345e15";
const CTX = { repo: "onlydole/goodhunch", headSha: SHA, runId: "123", number: 4, stage1RunId: "122" };

async function stubRun(id: string) {
  const fixture = loadFixtureCase(join(CASES, id));
  const report = await runDocsDrift({
    diff: fixture.diff,
    repo: fixture.repo,
    mode: "stub",
    runner: createDocsDriftStubRunner(),
    ...(fixture.fresh ? { freshCaptures: (p: string) => fixture.fresh!.readBytes(p) } : {}),
  });
  return { fixture, report };
}

describe("focus cards", () => {
  const pair = () => {
    const before = new Canvas(200, 120, "#ffffff");
    before.fillRect(20, 20, 40, 20, "#2563eb");
    const after = new Canvas(200, 120, "#ffffff");
    after.fillRect(20, 20, 40, 20, "#059669");
    after.fillRect(150, 90, 30, 10, "#000000");
    return { before, after };
  };

  test("crops to the changed regions, boxes each one, and is deterministic", () => {
    const { before, after } = pair();
    const a = renderFocusCard(before, after, { title: "docs/img/x.png" })!;
    const b = renderFocusCard(before, after, { title: "docs/img/x.png" })!;
    expect(a.regions).toBe(2);
    expect(Buffer.from(a.png).equals(Buffer.from(b.png))).toBe(true);
    expect(isPng(a.png)).toBe(true);
    expect(a.crop.x).toBe(0);
    expect(a.crop.x + a.crop.width).toBeLessThanOrEqual(200);
    const decoded = decodePng(a.png);
    expect(decoded.width).toBe(a.width);
    // The red region box is drawn on the right panel.
    let red = 0;
    for (let i = 0; i < decoded.data.length; i += 4) if (decoded.data[i] === 0xcf && decoded.data[i + 1] === 0x22 && decoded.data[i + 2] === 0x2e) red++;
    expect(red).toBeGreaterThan(100);
  });

  test("returns null when nothing changed and handles a size change", () => {
    const { before } = pair();
    expect(renderFocusCard(before, before, { title: "same" })).toBeNull();
    const bigger = new Canvas(300, 150, "#ffffff");
    const card = renderFocusCard(before, bigger, { title: "resized" })!;
    expect(card.sameDimensions).toBe(false);
    expect(card.crop).toEqual({ x: 0, y: 0, width: 300, height: 150 });
    expect(renderFocusCardPng(new Uint8Array([1, 2, 3]), new Uint8Array([4]), { title: "bad" })).toBeNull();
  });

  test("a wide crop zooms out instead of growing past the panel", () => {
    const before = new Canvas(2400, 100, "#ffffff");
    const after = new Canvas(2400, 100, "#ffffff");
    after.fillRect(10, 10, 20, 20, "#000000");
    after.fillRect(2360, 60, 20, 20, "#000000");
    const card = renderFocusCard(before, after, { title: "wide" })!;
    expect(card.scale).toBeLessThan(1);
    expect(card.width).toBeLessThan(1500);
  });

  test("the sheet stacks cards within the pixel budget", () => {
    const { before, after } = pair();
    const card = renderFocusCard(before, after, { title: "x" })!;
    const sheet = renderFocusSheet([card.image, card.image])!;
    const decoded = decodePng(sheet.png);
    expect(sheet.cards).toBe(2);
    expect(decoded.height).toBe(card.height * 2 + 2);
    expect(renderFocusSheet([])).toBeNull();
  });

  test("works on a real fixture pair", async () => {
    const { fixture } = await stubRun("lantern-settings-label");
    const card = renderFocusCardPng(fixture.repo.readBytes("docs/img/settings.png")!, fixture.fresh!.readBytes("docs/img/settings.png")!, { title: "docs/img/settings.png" });
    expect(card).not.toBeNull();
    expect(card!.regions).toBeGreaterThan(0);
  });
});

describe("rich summary", () => {
  test("follows the template for a flagged screenshot with deep links, steps, and the footer", async () => {
    const { report } = await stubRun("lantern-settings-label");
    const md = renderRichSummary(report, CTX);
    expect(md.split("\n")[0]).toBe(`<!-- goodhunch:docs-drift:v1 pr=onlydole/goodhunch#4 head=${SHA} -->`);
    expect(md).toContain("## docs-drift found 1 screenshot that no longer matches the UI and 1 doc that may describe the old behavior");
    expect(md).toContain("> [!WARNING]");
    expect(md).toContain(`https://github.com/onlydole/goodhunch/blob/${SHA}/docs/settings.md#L`);
    expect(md).toContain("### What to do");
    expect(md).toContain("https://github.com/onlydole/goodhunch/actions/runs/122#artifacts");
    expect(md).toContain("<details open>");
    expect(md).toContain("<summary>How this check decided</summary>");
    expect(md).toContain("Fixed template. No model-written text.");
    expect(md).toContain("Mode `stub`.");
    expect(md).not.toContain("data:");
  });

  test("a clean run is a tip with no steps", async () => {
    const { report } = await stubRun("tidepool-docs-identical");
    const md = renderRichSummary(report, CTX);
    expect(md).toContain("## docs-drift found no drift");
    expect(md).toContain("> [!TIP]");
    expect(md).not.toContain("### What to do");
  });

  test("deterministic errors lead the headline and list with checkboxes", async () => {
    const { report } = await stubRun("quarry-flag-rename");
    const md = renderRichSummary(report, CTX);
    expect(md).toMatch(/## docs-drift found .*broken doc reference/);
    expect(md).toContain("### Deterministic findings");
    expect(md).toContain("- [ ] **Error**");
  });

  test("says when fail_on makes the check fail", async () => {
    const { report } = await stubRun("quarry-flag-rename");
    expect(renderRichSummary(report, { ...CTX, failOn: "error" })).toContain("This check fails because `fail_on` is `error`.");
    expect(renderRichSummary(report, { ...CTX, failOn: "never" })).toContain("This check is advisory");
  });

  test("embeds hosted images, refuses data URIs, and falls back to a link on a private repo", async () => {
    const { report } = await stubRun("lantern-settings-label");
    const raw = `https://raw.githubusercontent.com/onlydole/goodhunch/${SHA}`;
    const hosted = renderRichSummary(report, {
      ...CTX,
      images: { "docs/img/settings.png": { before: `${raw}/a.png`, after: `${raw}/b.png`, focus: "data:image/png;base64,AAAA" } },
    });
    expect(hosted).toContain(`<img src="${raw}/a.png"`);
    expect(hosted).toContain(`<img src="${raw}/b.png"`);
    expect(hosted).not.toContain("data:image");
    const priv = renderRichSummary(report, { ...CTX, imageFallbackUrl: "https://github.com/onlydole/goodhunch/actions/runs/123/artifacts/9" });
    expect(priv).toContain("This repository is private, so the images aren't embedded. [Open the focus cards](https://github.com/onlydole/goodhunch/actions/runs/123/artifacts/9)");
    const attach = renderRichSummary(report, { ...CTX, imageRefs: "attach", images: { "docs/img/settings.png": { focus: "x.focus.png" } } });
    expect(attach).toContain("![Zoom on the changed regions of docs/img/settings.png](x.focus.png)");
    const attachBad = renderRichSummary(report, { ...CTX, imageRefs: "attach", images: { "docs/img/settings.png": { focus: "../etc/passwd" } } });
    expect(attachBad).not.toContain("../etc/passwd");
    expect(attachAlt("docs/a](https://evil)\n@octocat <img>.png")).toBe("docs/a https //evil octocat img .png");
    expect(attachAlt("[]()")).toBe("screenshot");
  });

  test("shows the focus card once and links the full screenshots instead of embedding them again", async () => {
    const { report } = await stubRun("lantern-settings-label");
    const raw = `https://raw.githubusercontent.com/onlydole/goodhunch/${SHA}`;
    const both = renderRichSummary(report, {
      ...CTX,
      images: { "docs/img/settings.png": { before: `${raw}/a.png`, after: `${raw}/b.png`, focus: `${raw}/f.png` } },
    });
    expect(both).toContain(`<img src="${raw}/f.png"`);
    expect(both).not.toContain(`<img src="${raw}/a.png"`);
    expect(both).not.toContain("This pull request, Jev box drawn");
    expect(both).toContain(`Full screenshots, [docs today](${raw}/a.png) and [this pull request with the Jev box drawn](${raw}/b.png).`);
    const noFocus = renderRichSummary(report, { ...CTX, images: { "docs/img/settings.png": { before: `${raw}/a.png`, after: `${raw}/b.png` } } });
    expect(noFocus).toContain("This pull request, Jev box drawn");
    expect(noFocus).not.toContain("Full screenshots,");
  });

  test("escapes repo-controlled paths and fact subjects", async () => {
    const { report } = await stubRun("lantern-settings-label");
    const evil = "docs/@octocat #1 <b>|x|</b>.png";
    const tampered: DocsDriftReport = { ...report, visual: report.visual.map((v) => ({ ...v, imagePath: evil })) };
    const md = renderRichSummary(tampered, CTX);
    expect(md).not.toContain("<b>|x|</b>");
    expect(md).toContain("`docs/@octocat #1 <b>\\|x\\|</b>.png`");
    expect(md).toContain("<code>docs/@octocat #1 &lt;b&gt;|x|&lt;/b&gt;.png</code>");
  });

  test("the check run carries the rich summary, truncates deterministically, and links the report", async () => {
    const { report } = await stubRun("lantern-settings-label");
    const md = renderRichSummary(report, CTX);
    const check = renderCheckRun(report, md, "https://github.com/onlydole/goodhunch/actions/runs/123#artifacts");
    expect(check.output.summary).toBe(md);
    const long = renderCheckRun(report, `${md}${"<details>\n\n```\nx\n".repeat(20_000)}`, "https://github.com/onlydole/goodhunch/actions/runs/123#artifacts");
    expect(long.output.summary.length).toBeLessThanOrEqual(65_535);
    expect(long.output.summary).toContain("Summary truncated. See the [JSON report](https://github.com/onlydole/goodhunch/actions/runs/123#artifacts).");
    expect(long.output.annotations.length).toBeLessThanOrEqual(50);
  });
});

describe("image hosting", () => {
  async function overlays() {
    const { fixture, report } = await stubRun("lantern-settings-label");
    const dir = mkdtempSync(join(tmpdir(), "dd-overlays-"));
    writeVisualArtifacts(report.visual, (p) => fixture.fresh!.readBytes(p), dir, { png: true, stored: (p) => fixture.repo.readBytes(p) });
    return dir;
  }

  test("writes before, annotated, focus, sheet, and manifest files", async () => {
    const dir = await overlays();
    const files = readdirSync(dir).sort();
    expect(files).toContain(MANIFEST_FILE);
    expect(files).toContain("docs-drift-focus-cards.png");
    expect(files.some((f) => f.endsWith(".before.png"))).toBe(true);
    expect(files.some((f) => f.endsWith(".focus.png"))).toBe(true);
    const manifest = readImageManifest(dir);
    expect(manifest.entries).toHaveLength(1);
    expect(hostedEntries(manifest)).toHaveLength(1);
  });

  test("commits the PNGs under the run ref and returns raw URLs at that commit", async () => {
    const dir = await overlays();
    const calls: { args: readonly string[]; body: Record<string, unknown> }[] = [];
    let n = 0;
    const gh: GhExec = async (args, opts = {}) => {
      const body = JSON.parse(opts.input ?? "{}") as Record<string, unknown>;
      calls.push({ args, body });
      const sha = (n++).toString(16).padStart(40, "a");
      return { code: 0, stdout: JSON.stringify({ sha }), stderr: "" };
    };
    const out = (await publishRunImages({ gh, repo: "onlydole/goodhunch", runId: "123", dir }))!;
    const paths = calls.map((c) => `${c.args[2]} ${c.args[3]}`);
    expect(paths.filter((p) => p.endsWith("/git/blobs"))).toHaveLength(3);
    expect(paths.slice(-3)).toEqual(["POST repos/onlydole/goodhunch/git/trees", "POST repos/onlydole/goodhunch/git/commits", "POST repos/onlydole/goodhunch/git/refs"]);
    expect(calls.find((c) => c.args[3]!.endsWith("/git/commits"))!.body.parents).toEqual([]);
    expect(calls.at(-1)!.body.ref).toBe(`${RUN_REF_PREFIX}123`);
    expect(out.ref).toBe("refs/goodhunch/runs/123");
    const urls = Object.values(out.images["docs/img/settings.png"]!);
    expect(urls).toHaveLength(3);
    for (const u of urls) expect(u).toStartWith(`https://raw.githubusercontent.com/onlydole/goodhunch/${out.commit}/`);
    // Every blob is the file's own bytes.
    const blob = calls.find((c) => c.args[3]!.endsWith("/git/blobs"))!;
    expect(blob.body.encoding).toBe("base64");
  });

  test("moves the ref on a rerun of the same run", async () => {
    const dir = await overlays();
    const calls: string[] = [];
    const gh: GhExec = async (args) => {
      calls.push(`${args[2]} ${args[3]}`);
      if (args[2] === "POST" && args[3]!.endsWith("/git/refs")) return { code: 1, stdout: "", stderr: "Reference already exists" };
      return { code: 0, stdout: JSON.stringify({ sha: "b".repeat(40) }), stderr: "" };
    };
    await publishRunImages({ gh, repo: "o/r", runId: "9", dir });
    expect(calls.at(-1)).toBe("PATCH repos/o/r/git/refs/goodhunch/runs/9");
  });

  test("refuses bad inputs before calling gh, and hosts nothing for a clean run", async () => {
    const gh: GhExec = async () => ({ code: 0, stdout: "{}", stderr: "" });
    await expect(publishRunImages({ gh, repo: "o/r; x", runId: "1", dir: "/nope" })).rejects.toThrow("owner/name");
    await expect(publishRunImages({ gh, repo: "o/r", runId: "1/../2", dir: "/nope" })).rejects.toThrow("digits");
    expect(await publishRunImages({ gh, repo: "o/r", runId: "1", dir: mkdtempSync(join(tmpdir(), "dd-empty-")) })).toBeNull();
  });
});

describe("render CLI", () => {
  test("renders the check run and summary from a report file", async () => {
    const { report } = await stubRun("lantern-settings-label");
    const dir = mkdtempSync(join(tmpdir(), "dd-render-"));
    await Bun.write(join(dir, "report.json"), JSON.stringify(report));
    await Bun.write(join(dir, "images.json"), JSON.stringify({ images: { "docs/img/settings.png": { focus: `https://raw.githubusercontent.com/o/r/${SHA}/f.png`, before: "javascript:x" } } }));
    const { main } = await import("../src/cli.ts");
    const code = await main([
      "render", "--report", join(dir, "report.json"), "--summary", join(dir, "s.md"), "--check-run", join(dir, "c.json"), "--images", join(dir, "images.json"),
      "--repo-slug", "o/r", "--head-sha", SHA, "--run-id", "5", "--number", "2",
    ]);
    expect(code).toBe(0);
    const md = readFileSync(join(dir, "s.md"), "utf8");
    expect(md).toContain(`<img src="https://raw.githubusercontent.com/o/r/${SHA}/f.png"`);
    expect(md).not.toContain("javascript:");
    expect(md).toMatch(/report-digest=[0-9a-f]{16}/);
    const check = JSON.parse(readFileSync(join(dir, "c.json"), "utf8"));
    expect(check.output.summary).toBe(md);
    expect(check.conclusion).toBe("neutral");
  });

  test("rejects a file that isn't a docs-drift report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dd-render-"));
    await Bun.write(join(dir, "r.json"), JSON.stringify({ tool: "other" }));
    const { main } = await import("../src/cli.ts");
    expect(await main(["render", "--report", join(dir, "r.json")])).toBe(2);
  });
});
