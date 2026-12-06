import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as cli } from "../src/cli.ts";
import { buildSupplyChainCheckRun, buildSupplyChainInlineFindings, buildSupplyChainStatus } from "../src/feedback.ts";
import { runGate } from "../src/gate.ts";
import { loadFixtures } from "../src/replay.ts";
import { createHeuristicStubRunner } from "../src/stub.ts";
import { renderRichSummary } from "../src/summary.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("supply-chain status, check run, and inline review comments", () => {
  test("builds accurate commit status, check run, and diff-anchored inline comments for workflow deny", async () => {
    const fixture = loadFixtures().find((f) => f.id === "action-tag-unpinned")!;
    const report = await runGate({
      diffs: fixture.diffTexts,
      packageDiffs: fixture.packageDiffTexts,
      blobs: fixture.blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: fixture.title, author: fixture.author },
    });

    const status = buildSupplyChainStatus(report);
    expect(status.state).toBe("failure");
    expect(status.description).toContain("Blocked");
    expect(status.description).toContain("SC003");
    expect(status.description.length).toBeLessThanOrEqual(140);

    const summary = renderRichSummary(report, { repo: "o/r", headSha: SHA, number: 5 });
    const checkRun = buildSupplyChainCheckRun(report, summary, "https://github.com/o/r/actions/runs/1#artifacts");
    expect(checkRun.conclusion).toBe("failure");
    expect(checkRun.output.annotations.length).toBeGreaterThan(0);
    expect(checkRun.output.annotations[0]!.annotation_level).toBe("failure");

    const inline = buildSupplyChainInlineFindings(report, fixture.diffTexts.join("\n"));
    expect(inline.comments.length).toBeGreaterThan(0);
    expect(inline.comments[0]!.side).toBe("RIGHT");
    expect(inline.comments[0]!.body).toContain("**GoodHunch · supply-chain**");
    expect(inline.comments[0]!.body).toContain("SC003");
    expect(inline.comments[0]!.body).toContain("Fixed template. No model-written text.");
  });

  test("groups dependency-internal deny findings onto the bump line in the PR diff", async () => {
    const fixture = loadFixtures().find((f) => f.id === "postinstall-exfil")!;
    const report = await runGate({
      diffs: fixture.diffTexts,
      packageDiffs: fixture.packageDiffTexts,
      blobs: fixture.blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: fixture.title, author: fixture.author },
    });
    const inline = buildSupplyChainInlineFindings(report, fixture.diffTexts.join("\n"));
    expect(inline.comments.length).toBeGreaterThan(0);
    expect(inline.comments.some((c) => c.body.includes("SC001") || c.body.includes("SC002"))).toBe(true);
    expect(inline.resolveOutdated).toBe(true);

    const incompleteReport = await runGate({
      diffs: fixture.diffTexts,
      packageDiffs: fixture.packageDiffTexts,
      blobs: fixture.blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      inputGaps: ["pkg-diff-failed"],
      pullRequest: { title: fixture.title, author: fixture.author },
    });
    expect(buildSupplyChainInlineFindings(incompleteReport, fixture.diffTexts.join("\n")).resolveOutdated).toBe(false);
  });

  test("status reflects clean auto-merge-safe and approved human-review", async () => {
    const clean = loadFixtures().find((f) => f.id === "npm-patch-ms")!;
    const cleanReport = await runGate({
      diffs: clean.diffTexts,
      packageDiffs: clean.packageDiffTexts,
      blobs: clean.blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: clean.title, author: clean.author },
    });
    expect(buildSupplyChainStatus(cleanReport)).toMatchObject({ state: "success", description: expect.stringContaining("Safe to merge") });

    const major = loadFixtures().find((f) => f.id === "npm-major-chalk")!;
    const reviewReport = await runGate({
      diffs: major.diffTexts,
      packageDiffs: major.packageDiffTexts,
      blobs: major.blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: major.title, author: major.author },
    });
    expect(buildSupplyChainStatus(reviewReport)).toMatchObject({ state: "failure", description: expect.stringContaining("Needs review") });

    const cleared = { ...reviewReport, exitCode: 0 as const, clearedBy: { login: "onlydole", commitId: SHA, association: "OWNER" } };
    expect(buildSupplyChainStatus(cleared)).toMatchObject({ state: "success", description: expect.stringContaining("Approved by onlydole") });
  });

  test("gate and render CLIs write --status-json, --check-run, and --inline-review, and diff-bumps handles empty diffs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-feedback-cli-"));
    try {
      const fixture = loadFixtures().find((f) => f.id === "action-tag-unpinned")!;
      const diffPath = join(dir, "pr.diff");
      writeFileSync(diffPath, fixture.diffTexts.join("\n"));
      const jsonPath = join(dir, "report.json");
      const statusPath = join(dir, "status.json");
      const checkRunPath = join(dir, "check-run.json");
      const inlinePath = join(dir, "inline.json");

      let stdout = "";
      let stderr = "";
      const io = { stdout: (t: string) => (stdout += t), stderr: (t: string) => (stderr += t), env: {}, stdin: () => "" };
      const exit = await cli(
        [
          "gate",
          "--stub",
          "--diff",
          diffPath,
          "--json",
          jsonPath,
          "--status-json",
          statusPath,
          "--check-run",
          checkRunPath,
          "--inline-review",
          inlinePath,
          "--repo-slug",
          "o/r",
          "--head-sha",
          SHA,
        ],
        io,
      );
      expect(exit).toBe(2);
      expect(JSON.parse(readFileSync(statusPath, "utf8"))).toMatchObject({ state: "failure" });
      expect(JSON.parse(readFileSync(checkRunPath, "utf8"))).toMatchObject({ conclusion: "failure" });
      expect(JSON.parse(readFileSync(inlinePath, "utf8")).comments.length).toBeGreaterThan(0);

      const emptyDiff = join(dir, "empty.diff");
      writeFileSync(emptyDiff, "");
      const outDiff = join(dir, "packages.diff");
      const outEv = join(dir, "evidence.jsonl");
      const outGaps = join(dir, "gaps.txt");
      const dbExit = await cli(["diff-bumps", "--diff", emptyDiff, "--out", outDiff, "--evidence", outEv, "--gaps", outGaps], io);
      expect(dbExit).toBe(0);
      expect(readFileSync(outDiff, "utf8")).toBe("");
      expect(readFileSync(outEv, "utf8")).toBe("");
      expect(readFileSync(outGaps, "utf8")).toBe("");
      expect(stderr).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
