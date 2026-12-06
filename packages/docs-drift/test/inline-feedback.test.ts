import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as cli } from "../src/cli.ts";
import { buildDocsDriftInlineFindings, buildDocsDriftStatus } from "../src/feedback.ts";
import { runDocsDrift } from "../src/pipeline.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { renderCheckRun } from "../src/report.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { CASES } from "./helpers.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const CTX = { repo: "onlydole/goodhunch", headSha: SHA, runId: "99", number: 12 };

describe("docs-drift commit status and inline review comments", () => {
  test("advisory status stays success while surfacing counts, and failing status marks failure", async () => {
    const fixture = loadFixtureCase(join(CASES, "lantern-settings-label"));
    const report = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
      ...(fixture.fresh ? { freshCaptures: (p: string) => fixture.fresh!.readBytes(p) } : {}),
    });
    const advisory = buildDocsDriftStatus(report, "never");
    expect(advisory.state).toBe("success");
    expect(advisory.description).toContain("Advisory");
    expect(advisory.description).toContain("flagged");
    expect(advisory.description.length).toBeLessThanOrEqual(140);

    const failing = buildDocsDriftStatus(report, "flag");
    expect(failing.state).toBe("failure");
    expect(failing.description).toContain("failing");
  });

  test("anchors removed-flag error onto the removed source line when README wasn't edited in the PR", async () => {
    const diff = [
      "diff --git a/src/cli.ts b/src/cli.ts",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -1,2 +1,1 @@",
      '-program.option("--fast");',
      ' program.option("--keep");',
    ].join("\n");
    const repo = snapshotFromRecord({
      "src/cli.ts": 'program.option("--keep");\n',
      "README.md": "Use `--fast` for speed.\n",
    });
    const report = await runDocsDrift({ diff, repo, mode: "deterministic-only" });
    const inline = buildDocsDriftInlineFindings(report, diff, CTX);
    expect(inline.comments).toHaveLength(1);
    const c = inline.comments[0]!;
    expect(c.path).toBe("src/cli.ts");
    expect(c.line).toBe(1);
    expect(c.side).toBe("LEFT");
    expect(c.body).toContain("**GoodHunch · docs-drift**");
    expect(c.body).toContain("`--fast`");
    expect(c.body).toContain(`https://github.com/onlydole/goodhunch/blob/${SHA}/README.md#L1`);
    expect(c.body).toContain("Fixed template. No model-written text.");
  });

  test("emits a deterministic 1-click suggestion block when a renamed link target is on a diffed doc line", async () => {
    const diff = [
      "diff --git a/docs/old-guide.md b/docs/new-guide.md",
      "similarity index 100%",
      "rename from docs/old-guide.md",
      "rename to docs/new-guide.md",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,1 +1,2 @@",
      " # Project",
      "+Read [the guide](./docs/old-guide.md#install) first.",
    ].join("\n");
    const repo = snapshotFromRecord({
      "docs/new-guide.md": "# Guide\n",
      "README.md": "# Project\nRead [the guide](./docs/old-guide.md#install) first.\n",
    });
    const report = await runDocsDrift({ diff, repo, mode: "deterministic-only" });
    const inline = buildDocsDriftInlineFindings(report, diff, CTX);
    expect(inline.comments).toHaveLength(1);
    const c = inline.comments[0]!;
    expect(c.path).toBe("README.md");
    expect(c.line).toBe(2);
    expect(c.side).toBe("RIGHT");
    expect(c.body).toContain("```suggestion\nRead [the guide](./docs/new-guide.md#install) first.\n```");
  });

  test("does not anchor removed flag on unchanged context containing a superstring like --faster", async () => {
    const diff = [
      "diff --git a/src/cli.ts b/src/cli.ts",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -1,3 +1,2 @@",
      ' program.option("--faster");',
      '-program.option("--fast");',
      ' program.option("--keep");',
    ].join("\n");
    const repo = snapshotFromRecord({
      "src/cli.ts": 'program.option("--faster");\nprogram.option("--keep");\n',
      "README.md": "Use `--fast` for speed.\n",
    });
    const report = await runDocsDrift({ diff, repo, mode: "deterministic-only" });
    const inline = buildDocsDriftInlineFindings(report, diff, CTX);
    expect(inline.comments).toHaveLength(1);
    expect(inline.comments[0]!.line).toBe(2);
    expect(inline.comments[0]!.side).toBe("LEFT");
  });

  test("keeps removed-flag findings anchored on code files even when another doc deletes the flag in the same diff", async () => {
    const diff = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,2 +1,2 @@",
      "-Run `tool --out-dir public`.",
      "+Run `tool --output public`.",
      " Keep this line.",
      "diff --git a/src/cli.ts b/src/cli.ts",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -1,2 +1,2 @@",
      '-export const USAGE = "tool --out-dir <dir>";',
      '+export const USAGE = "tool --output <dir>";',
      " export const OK = true;",
    ].join("\n");
    const repo = snapshotFromRecord({
      "README.md": "Run `tool --output public`.\nKeep this line.\n",
      "docs/index.html": "<p>Run <code>tool --out-dir public</code>.</p>\n",
      "src/cli.ts": 'export const USAGE = "tool --output <dir>";\nexport const OK = true;\n',
    });
    const report = await runDocsDrift({ diff, repo, mode: "deterministic-only" });
    const inline = buildDocsDriftInlineFindings(report, diff, CTX);
    expect(inline.comments).toHaveLength(1);
    expect(inline.comments[0]!.path).toBe("src/cli.ts");
    expect(inline.comments[0]!.line).toBe(1);
    expect(inline.comments[0]!.side).toBe("LEFT");
    expect(inline.comments[0]!.body).toContain("docs/index.html:1");
  });

  test("percent-encodes spaces and parens in renamed Markdown suggestion paths", async () => {
    const diff = [
      "diff --git a/docs/old-guide.md b/docs/new guide (v2).md",
      "similarity index 100%",
      "rename from docs/old-guide.md",
      "rename to docs/new guide (v2).md",
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1,1 +1,2 @@",
      " # Project",
      "+Read [the guide](./docs/old-guide.md#install) first.",
    ].join("\n");
    const repo = snapshotFromRecord({
      "docs/new guide (v2).md": "# Guide\n",
      "README.md": "# Project\nRead [the guide](./docs/old-guide.md#install) first.\n",
    });
    const report = await runDocsDrift({ diff, repo, mode: "deterministic-only" });
    const inline = buildDocsDriftInlineFindings(report, diff, CTX);
    expect(inline.comments).toHaveLength(1);
    expect(inline.comments[0]!.body).toContain("```suggestion\nRead [the guide](./docs/new%20guide%20%28v2%29.md#install) first.\n```");
  });

  test("suppresses auto-resolve when scan is incomplete or failed open, and renderCheckRun supports >50 batched annotations", async () => {
    const links = Array.from({ length: 51 }, (_, i) => `- [broken ${i}](./missing-${i}.md)`).join("\n");
    const diff = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      `@@ -0,0 +1,51 @@`,
      ...links.split("\n").map((l) => `+${l}`),
    ].join("\n");
    const repo = snapshotFromRecord({ "README.md": `${links}\n` });
    const report = await runDocsDrift({ diff, repo, mode: "deterministic-only", assetParitySkipped: "missing-from-base" });
    const inline = buildDocsDriftInlineFindings(report, diff, CTX);
    expect(inline.resolveOutdated).toBe(false);
    expect(inline.resolveKeyPrefixes).toEqual([]);

    // Default preserves the single-request 50-annotation cap for legacy callers.
    expect(renderCheckRun(report).output.annotations).toHaveLength(50);
    // Explicit batched limit passes all 51 annotations to the shared publisher.
    expect(renderCheckRun(report, undefined, null, 150).output.annotations).toHaveLength(51);

    // Deterministic-only run covers only det: keys and never resolves Jev text/visual threads.
    const detOnly = await runDocsDrift({ diff, repo, mode: "deterministic-only" });
    const detInline = buildDocsDriftInlineFindings(detOnly, diff, CTX);
    expect(detInline.resolveKeyPrefixes).toEqual(["det:"]);
    expect(detInline.comments[0]!.key).toStartWith("det:");

    // Live/stub run with dropped candidates omits text: from resolveKeyPrefixes; without fresh captures omits visual:.
    const fixture = loadFixtureCase(join(CASES, "lantern-settings-label"));
    const dropped = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
      maxCandidates: 0,
    });
    const droppedInline = buildDocsDriftInlineFindings(dropped, fixture.diff, CTX);
    expect(droppedInline.resolveKeyPrefixes).not.toContain("text:");
    expect(droppedInline.resolveKeyPrefixes).not.toContain("visual:");

    // Corrupt fresh capture (invalid-image) must NOT authorize visual: resolution.
    const corrupt = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
      freshCaptures: () => new Uint8Array([0, 1, 2, 3]),
    });
    expect(corrupt.visual.some((v) => v.status === "invalid-image")).toBe(true);
    expect(buildDocsDriftInlineFindings(corrupt, fixture.diff, CTX).resolveKeyPrefixes).not.toContain("visual:");

    // Truncated doc/diff text result must NOT authorize text: resolution.
    const truncatedReport = {
      ...corrupt,
      text: corrupt.text.map((t, i) => (i === 0 ? { ...t, truncated: { diff: false, doc: true } } : t)),
    };
    expect(buildDocsDriftInlineFindings(truncatedReport, fixture.diff, CTX).resolveKeyPrefixes).not.toContain("text:");
  });

  test("check and render CLIs write --status-json and --inline-review", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dd-inline-cli-"));
    try {
      const repoDir = join(dir, "repo");
      const diffPath = join(dir, "pr.diff");
      const reportPath = join(dir, "report.json");
      const statusPath = join(dir, "status.json");
      const inlinePath = join(dir, "inline.json");
      const renderedInline = join(dir, "rendered-inline.json");
      const renderedStatus = join(dir, "rendered-status.json");
      writeFileSync(
        diffPath,
        [
          "diff --git a/src/cli.ts b/src/cli.ts",
          "--- a/src/cli.ts",
          "+++ b/src/cli.ts",
          "@@ -1,2 +1,1 @@",
          '-program.option("--fast");',
          ' program.option("--keep");',
        ].join("\n"),
      );
      await Bun.write(join(repoDir, "src/cli.ts"), 'program.option("--keep");\n');
      await Bun.write(join(repoDir, "README.md"), "Use `--fast`.\n");

      const code = await cli([
        "check",
        "--deterministic-only",
        "--repo",
        repoDir,
        "--diff",
        diffPath,
        "--json",
        reportPath,
        "--status-json",
        statusPath,
        "--inline-review",
        inlinePath,
        "--repo-slug",
        "onlydole/goodhunch",
        "--head-sha",
        SHA,
      ]);
      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(statusPath, "utf8"))).toMatchObject({ state: "success", description: expect.stringContaining("Advisory") });
      expect(JSON.parse(readFileSync(inlinePath, "utf8")).comments).toHaveLength(1);

      const renderCode = await cli([
        "render",
        "--report",
        reportPath,
        "--diff",
        diffPath,
        "--fail-on",
        "error",
        "--status-json",
        renderedStatus,
        "--inline-review",
        renderedInline,
        "--repo-slug",
        "onlydole/goodhunch",
        "--head-sha",
        SHA,
      ]);
      expect(renderCode).toBe(0);
      expect(JSON.parse(readFileSync(renderedStatus, "utf8"))).toMatchObject({ state: "failure" });
      expect(JSON.parse(readFileSync(renderedInline, "utf8")).comments).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
