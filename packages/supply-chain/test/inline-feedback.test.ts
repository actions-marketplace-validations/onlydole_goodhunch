import { createHash } from "node:crypto";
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

  test("anchors whole-file SC003 uses and SC004 permissions findings onto the offending workflow line instead of line 1", async () => {
    const gitBlobId = (buf: Buffer) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    const beforeWorkflow = [
      "name: demo-check",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    permissions:",
      "      contents: read",
      "    steps:",
      "      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd",
      "      - run: echo ok",
    ].join("\n");
    const afterWorkflow = [
      "name: demo-check",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    permissions:",
      "      contents: write",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: echo ok",
    ].join("\n");
    const beforeBuf = Buffer.from(`${beforeWorkflow}\n`);
    const afterBuf = Buffer.from(`${afterWorkflow}\n`);
    const beforeId = gitBlobId(beforeBuf);
    const afterId = gitBlobId(afterBuf);
    const diff = [
      "diff --git a/.github/workflows/demo-check.yml b/.github/workflows/demo-check.yml",
      `index ${beforeId}..${afterId} 100644`,
      "--- a/.github/workflows/demo-check.yml",
      "+++ b/.github/workflows/demo-check.yml",
      "@@ -1,10 +1,10 @@",
      " name: demo-check",
      " on: [pull_request]",
      " jobs:",
      "   build:",
      "     runs-on: ubuntu-latest",
      "     permissions:",
      "-      contents: read",
      "+      contents: write",
      "     steps:",
      "-      - uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd",
      "+      - uses: actions/checkout@v4",
      "       - run: echo ok",
    ].join("\n");
    const blobs = {
      label: "mem",
      read: (hash: string) => (hash === beforeId ? beforeBuf : hash === afterId ? afterBuf : null),
    };
    const report = await runGate({
      diffs: [diff],
      packageDiffs: [],
      blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump ms", author: "dependabot[bot]" },
    });
    expect(report.deterministic.findings.some((f) => f.rule === "SC003" && f.line === null)).toBe(true);
    expect(report.deterministic.findings.some((f) => f.rule === "SC004" && f.line === null)).toBe(true);
    const inline = buildSupplyChainInlineFindings(report, diff);
    const sc003 = inline.comments.find((c) => c.body.includes("SC003"));
    expect(sc003).toBeDefined();
    expect(sc003!.line).toBe(9);
    const sc004 = inline.comments.find((c) => c.body.includes("SC004"));
    expect(sc004).toBeDefined();
    expect(sc004!.line).toBe(6);
  });

  test("distinguishes repeated unpinned action refs across jobs and anchors inherited SC004 onto workflow permissions", async () => {
    const gitBlobId = (buf: Buffer) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    const pin = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";
    const beforeWorkflow = [
      "name: multi-job",
      "on: [pull_request]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  lint:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      `      - uses: actions/checkout@${pin}`,
      "  deploy:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      `      - uses: actions/checkout@${pin}`,
    ].join("\n");
    const afterWorkflow = [
      "name: multi-job",
      "on: [pull_request]",
      "permissions:",
      "  contents: write",
      "jobs:",
      "  lint:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "  deploy:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
    ].join("\n");
    const beforeBuf = Buffer.from(`${beforeWorkflow}\n`);
    const afterBuf = Buffer.from(`${afterWorkflow}\n`);
    const beforeId = gitBlobId(beforeBuf);
    const afterId = gitBlobId(afterBuf);
    const diff = [
      "diff --git a/.github/workflows/multi-job.yml b/.github/workflows/multi-job.yml",
      `index ${beforeId}..${afterId} 100644`,
      "--- a/.github/workflows/multi-job.yml",
      "+++ b/.github/workflows/multi-job.yml",
      "@@ -1,17 +1,17 @@",
      " name: multi-job",
      " on: [pull_request]",
      " permissions:",
      "-  contents: read",
      "+  contents: write",
      " jobs:",
      "   lint:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      "       - uses: actions/checkout@v4",
      "   build:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "   deploy:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
    ].join("\n");
    const blobs = {
      label: "mem",
      read: (hash: string) => (hash === beforeId ? beforeBuf : hash === afterId ? afterBuf : null),
    };
    const report = await runGate({
      diffs: [diff],
      packageDiffs: [],
      blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const inline = buildSupplyChainInlineFindings(report, diff);
    const sc003 = inline.comments.filter((c) => c.body.includes("SC003"));
    expect(sc003.map((c) => c.line).sort((a, b) => a - b)).toEqual([13, 17]);
    expect(new Set(sc003.map((c) => c.key)).size).toBe(2);
    const sc004 = inline.comments.filter((c) => c.body.includes("SC004"));
    expect(sc004.length).toBeGreaterThanOrEqual(2);
    expect(sc004.every((c) => c.line === 3)).toBe(true);
    expect(new Set(sc004.map((c) => c.key)).size).toBe(sc004.length);
  });

  test("handles 3-context hunks without job headings and trailing-hyphen job names like build-", async () => {
    const gitBlobId = (buf: Buffer) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    const pin = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";
    const mkJob = (name: string, ref: string) => [
      `  ${name}:`,
      "    runs-on: ubuntu-latest",
      "    env:",
      "      A: 1",
      "      B: 2",
      "      C: 3",
      "      D: 4",
      "    steps:",
      `      - uses: actions/checkout@${ref}`,
      "      - run: echo ok",
    ];
    const beforeLines = [
      "name: split-hunks",
      "on: [pull_request]",
      "permissions:",
      "  contents: read",
      "jobs:",
      ...mkJob("build", pin),
      ...mkJob("build-", pin),
    ];
    const afterLines = [
      "name: split-hunks",
      "on: [pull_request]",
      "permissions:",
      "  contents: write",
      "jobs:",
      ...mkJob("build", "v4"),
      ...mkJob("build-", "v4"),
    ];
    const beforeBuf = Buffer.from(`${beforeLines.join("\n")}\n`);
    const afterBuf = Buffer.from(`${afterLines.join("\n")}\n`);
    const beforeId = gitBlobId(beforeBuf);
    const afterId = gitBlobId(afterBuf);
    const diff = [
      "diff --git a/.github/workflows/split-hunks.yml b/.github/workflows/split-hunks.yml",
      `index ${beforeId}..${afterId} 100644`,
      "--- a/.github/workflows/split-hunks.yml",
      "+++ b/.github/workflows/split-hunks.yml",
      "@@ -1,5 +1,5 @@",
      " name: split-hunks",
      " on: [pull_request]",
      " permissions:",
      "-  contents: read",
      "+  contents: write",
      " jobs:",
      "@@ -11,5 +11,5 @@",
      "       C: 3",
      "       D: 4",
      "     steps:",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "       - run: echo ok",
      "@@ -21,5 +21,5 @@",
      "       C: 3",
      "       D: 4",
      "     steps:",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "       - run: echo ok",
    ].join("\n");
    const blobs = {
      label: "mem",
      read: (hash: string) => (hash === beforeId ? beforeBuf : hash === afterId ? afterBuf : null),
    };
    const report = await runGate({
      diffs: [diff],
      packageDiffs: [],
      blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const inline = buildSupplyChainInlineFindings(report, diff);
    const sc003 = inline.comments.filter((c) => c.body.includes("SC003"));
    expect(sc003.map((c) => c.line)).toEqual([14, 24]);
    expect(new Set(sc003.map((c) => c.key)).size).toBe(2);
    const sc004 = inline.comments.filter((c) => c.body.includes("SC004"));
    expect(sc004).toHaveLength(2);
    expect(sc004.every((c) => c.line === 3)).toBe(true);
    expect(new Set(sc004.map((c) => c.key)).size).toBe(2);
  });

  test("keeps distinct lines for split hunks inside one visible job and keeps SC003 key stable across line shifts", async () => {
    const gitBlobId = (buf: Buffer) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
    const pin = "de0fac2e4500dabe0009e67214ff5f5447ce83dd";
    const mkSteps = (ref1: string, ref2: string) => [
      ...Array.from({ length: 5 }, (_, i) => `      - run: echo prep ${i + 1}`),
      `      - uses: actions/checkout@${ref1}`,
      ...Array.from({ length: 5 }, (_, i) => `      - run: echo mid ${i + 1}`),
      `      - uses: actions/checkout@${ref2}`,
      "      - run: echo done",
    ];
    const beforeLines = [
      "name: one-job-split",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      ...mkSteps(pin, pin),
    ];
    const afterLines = [
      "name: one-job-split",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      ...mkSteps("v4", "v4"),
    ];
    const beforeBuf = Buffer.from(`${beforeLines.join("\n")}\n`);
    const afterBuf = Buffer.from(`${afterLines.join("\n")}\n`);
    const beforeId = gitBlobId(beforeBuf);
    const afterId = gitBlobId(afterBuf);
    const diff = [
      "diff --git a/.github/workflows/one-job.yml b/.github/workflows/one-job.yml",
      `index ${beforeId}..${afterId} 100644`,
      "--- a/.github/workflows/one-job.yml",
      "+++ b/.github/workflows/one-job.yml",
      "@@ -1,6 +1,6 @@",
      " name: one-job-split",
      " on: [pull_request]",
      " jobs:",
      "   build:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      "@@ -11,3 +11,3 @@",
      "       - run: echo prep 5",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "       - run: echo mid 1",
      "@@ -17,3 +17,3 @@",
      "       - run: echo mid 5",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "       - run: echo done",
    ].join("\n");
    const blobs = {
      label: "mem",
      read: (hash: string) => (hash === beforeId ? beforeBuf : hash === afterId ? afterBuf : null),
    };
    const report = await runGate({
      diffs: [diff],
      packageDiffs: [],
      blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const inline = buildSupplyChainInlineFindings(report, diff);
    const sc003 = inline.comments.filter((c) => c.body.includes("SC003"));
    expect(sc003.map((c) => c.line)).toEqual([12, 18]);
    expect(new Set(sc003.map((c) => c.key)).size).toBe(2);

    // Prepending a step renumbers the SC003 step from 6 to 7 in a fresh gate run, yet the key stays stable.
    const afterInserted = [
      "name: one-job-split",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo inserted",
      ...mkSteps("v4", "v4"),
    ];
    const insertedBuf = Buffer.from(`${afterInserted.join("\n")}\n`);
    const insertedId = gitBlobId(insertedBuf);
    const insertedDiff = [
      "diff --git a/.github/workflows/one-job.yml b/.github/workflows/one-job.yml",
      `index ${beforeId}..${insertedId} 100644`,
      "--- a/.github/workflows/one-job.yml",
      "+++ b/.github/workflows/one-job.yml",
      "@@ -1,6 +1,7 @@",
      " name: one-job-split",
      " on: [pull_request]",
      " jobs:",
      "   build:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      "+      - run: echo inserted",
      "@@ -11,3 +12,3 @@",
      "       - run: echo prep 5",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "       - run: echo mid 1",
      "@@ -17,3 +18,3 @@",
      "       - run: echo mid 5",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
      "       - run: echo done",
    ].join("\n");
    const insertedReport = await runGate({
      diffs: [insertedDiff],
      packageDiffs: [],
      blobs: { label: "mem", read: (h) => (h === beforeId ? beforeBuf : h === insertedId ? insertedBuf : null) },
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const insertedSc003 = buildSupplyChainInlineFindings(insertedReport, insertedDiff).comments.filter((c) => c.body.includes("SC003"));
    expect(insertedSc003.map((c) => c.line)).toEqual([13, 19]);
    expect(insertedSc003.map((c) => c.key)).toEqual(sc003.map((c) => c.key));

    // A reusable-workflow job that broadens permissions AND adds secrets: inherit must produce two distinct SC004 keys.
    const beforeCall = [
      "name: call",
      "on: [pull_request]",
      "jobs:",
      "  release:",
      "    permissions:",
      "      contents: read",
      `    uses: org/repo/.github/workflows/rel.yml@${pin}`,
    ].join("\n");
    const afterCall = [
      "name: call",
      "on: [pull_request]",
      "jobs:",
      "  release:",
      "    permissions:",
      "      contents: write",
      `    uses: org/repo/.github/workflows/rel.yml@${pin}`,
      "    secrets: inherit",
    ].join("\n");
    const bCall = Buffer.from(`${beforeCall}\n`);
    const aCall = Buffer.from(`${afterCall}\n`);
    const bCallId = gitBlobId(bCall);
    const aCallId = gitBlobId(aCall);
    const callDiff = [
      "diff --git a/.github/workflows/call.yml b/.github/workflows/call.yml",
      `index ${bCallId}..${aCallId} 100644`,
      "--- a/.github/workflows/call.yml",
      "+++ b/.github/workflows/call.yml",
      "@@ -1,7 +1,8 @@",
      " name: call",
      " on: [pull_request]",
      " jobs:",
      "   release:",
      "     permissions:",
      "-      contents: read",
      "+      contents: write",
      `     uses: org/repo/.github/workflows/rel.yml@${pin}`,
      "+    secrets: inherit",
    ].join("\n");
    const callReport = await runGate({
      diffs: [callDiff],
      packageDiffs: [],
      blobs: { label: "mem", read: (h) => (h === bCallId ? bCall : h === aCallId ? aCall : null) },
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const callSc004 = buildSupplyChainInlineFindings(callReport, callDiff).comments.filter((c) => c.body.includes("SC004"));
    expect(callSc004).toHaveLength(2);
    expect(callSc004.map((c) => c.line).sort((a, b) => a - b)).toEqual([5, 8]);
    expect(new Set(callSc004.map((c) => c.key)).size).toBe(2);

    // An unchanged earlier uses: checkout@v4 in the same job must not steal the fingerprint of a later
    // unpinned checkout@v4 when a prepended run step causes both steps to emit findings.
    const beforeDupRef = [
      "name: dup-ref",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      `      - uses: actions/checkout@${pin}`,
    ].join("\n");
    const afterDupRef1 = [
      "name: dup-ref",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: actions/checkout@v4",
    ].join("\n");
    const afterDupRef2 = [
      "name: dup-ref",
      "on: [pull_request]",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo prepended",
      "      - uses: actions/checkout@v4",
      "      - uses: actions/checkout@v4",
    ].join("\n");
    const bDup = Buffer.from(`${beforeDupRef}\n`);
    const aDup1 = Buffer.from(`${afterDupRef1}\n`);
    const aDup2 = Buffer.from(`${afterDupRef2}\n`);
    const bDupId = gitBlobId(bDup);
    const aDup1Id = gitBlobId(aDup1);
    const aDup2Id = gitBlobId(aDup2);
    const dupDiff1 = [
      "diff --git a/.github/workflows/dup-ref.yml b/.github/workflows/dup-ref.yml",
      `index ${bDupId}..${aDup1Id} 100644`,
      "--- a/.github/workflows/dup-ref.yml",
      "+++ b/.github/workflows/dup-ref.yml",
      "@@ -1,8 +1,8 @@",
      " name: dup-ref",
      " on: [pull_request]",
      " jobs:",
      "   build:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      "       - uses: actions/checkout@v4",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
    ].join("\n");
    const dupDiff2 = [
      "diff --git a/.github/workflows/dup-ref.yml b/.github/workflows/dup-ref.yml",
      `index ${bDupId}..${aDup2Id} 100644`,
      "--- a/.github/workflows/dup-ref.yml",
      "+++ b/.github/workflows/dup-ref.yml",
      "@@ -1,8 +1,9 @@",
      " name: dup-ref",
      " on: [pull_request]",
      " jobs:",
      "   build:",
      "     runs-on: ubuntu-latest",
      "     steps:",
      "+      - run: echo prepended",
      "       - uses: actions/checkout@v4",
      `-      - uses: actions/checkout@${pin}`,
      "+      - uses: actions/checkout@v4",
    ].join("\n");
    const dupReport1 = await runGate({
      diffs: [dupDiff1],
      packageDiffs: [],
      blobs: { label: "mem", read: (h) => (h === bDupId ? bDup : h === aDup1Id ? aDup1 : null) },
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const dupReport2 = await runGate({
      diffs: [dupDiff2],
      packageDiffs: [],
      blobs: { label: "mem", read: (h) => (h === bDupId ? bDup : h === aDup2Id ? aDup2 : null) },
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: "chore(deps): bump actions", author: "dependabot[bot]" },
    });
    const dup1Sc003 = buildSupplyChainInlineFindings(dupReport1, dupDiff1).comments.filter((c) => c.body.includes("SC003"));
    const dup2Sc003 = buildSupplyChainInlineFindings(dupReport2, dupDiff2).comments.filter((c) => c.body.includes("SC003"));
    expect(dup1Sc003).toHaveLength(1);
    expect(dup1Sc003[0]!.line).toBe(8);
    expect(dup2Sc003.map((c) => c.line)).toEqual([8, 9]);
    // The second checkout (now at line 9) keeps the original fingerprint from line 8; the newly emitted earlier checkout gets a distinct key.
    expect(dup2Sc003[1]!.key).toBe(dup1Sc003[0]!.key);
    expect(dup2Sc003[0]!.key).not.toBe(dup1Sc003[0]!.key);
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
