import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_MARKDOWN_LIMIT } from "@goodhunch/core";
import { main, USAGE_EXIT, type CliIo } from "../src/cli.ts";
import type { StaticFinding } from "../src/deterministic.ts";
import { runGate, type GateReport } from "../src/gate.ts";
import { loadFixtures } from "../src/replay.ts";
import { renderAnnotations, STEP_ANNOTATION_LIMIT } from "../src/report.ts";
import { createHeuristicStubRunner } from "../src/stub.ts";
import { headlineBumps, packagePath, renderRichSummary } from "../src/summary.ts";
import { fileDiff } from "./helpers.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const CTX = { repo: "onlydole/goodhunch", headSha: HEAD, runId: "1234567890", number: 42 };

async function fixtureReport(id: string): Promise<GateReport> {
  const fixture = loadFixtures().find((f) => f.id === id);
  if (fixture === undefined) throw new Error(`no fixture ${id}`);
  return runGate({
    diffs: fixture.diffTexts,
    packageDiffs: fixture.packageDiffTexts,
    actionDiffs: fixture.actionDiffTexts,
    actionEvidence: fixture.actionEvidence ?? null,
    blobs: fixture.blobs,
    runner: createHeuristicStubRunner(),
    mode: "stub",
    pullRequest: { title: fixture.title, author: fixture.author },
  });
}

function captureIo(env: Record<string, string> = {}): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), env, stdin: () => "" };
}

describe("rich summary", () => {
  test("a hard deny reads as blocked, with deep links only for repository paths", async () => {
    const report = await fixtureReport("postinstall-exfil");
    const md = renderRichSummary(report, CTX);
    expect(md.split("\n")[0]).toBe(`<!-- goodhunch:supply-chain:v1 pr=onlydole/goodhunch#42 head=${HEAD} decision=block-and-escalate -->`);
    expect(md).toContain("## supply-chain blocked this bump");
    expect(md).toContain("> [!CAUTION]\n> **`block-and-escalate`** · `@jev-fixtures/color-stringify` `2.3.1` → `2.3.2` (patch).");
    expect(md).toContain("| Hard deny rules | 1 · `SC001 lifecycle-script` |");
    expect(md).toContain("| Jev rubric | Not called. A deny rule already decided. |");
    expect(md).toContain(`[\`package-lock.json:20\`](https://github.com/onlydole/goodhunch/blob/${HEAD}/package-lock.json#L20)`);
    expect(md).toContain("| `SC001` lifecycle-script | **deny** | `@jev-fixtures/color-stringify/package.json:12` |");
    expect(md).not.toContain("blob/" + HEAD + "/node_modules");
    expect(md).toContain('     - dependency-name: "@jev-fixtures/color-stringify"\n       versions: ["2.3.2"]');
    expect(md).toContain("rotate the credentials its install script could read");
    expect(md).toContain("Fixed template. No model-written text.");
    expect(md).toContain("[`supply-chain-report` JSON](https://github.com/onlydole/goodhunch/actions/runs/1234567890#artifacts)");
  });

  test("human-review asks for an approval of the exact head commit and shows rubric scores", async () => {
    const report = await fixtureReport("npm-major-chalk");
    const md = renderRichSummary(report, CTX);
    expect(md).toContain("## supply-chain needs a maintainer to review this bump");
    expect(md).toContain("> [!WARNING]");
    expect(md).toContain("approve the exact head commit `0123456789ab`");
    expect(md).toContain("<summary>Jev rubric scores (7 questions)</summary>");
    expect(md).toMatch(/\| Jev rubric \| p \d\.\d\d · \*\*clear\*\* below 0\.25 \|/);
  });

  test("a maintainer approval turns the alert into a note and drops the fix steps", async () => {
    const report = await fixtureReport("npm-major-chalk");
    const cleared: GateReport = { ...report, exitCode: 0, clearedBy: { login: "octo-maintainer", association: "OWNER", commitId: HEAD } };
    const md = renderRichSummary(cleared, CTX);
    expect(md).toContain("## supply-chain cleared this bump after a maintainer approval");
    expect(md).toContain("> [!NOTE]");
    expect(md).toContain("| Cleared by | `octo-maintainer` on `0123456789ab` |");
    expect(md).not.toContain("### What to do");
  });

  test("auto-merge-safe is a tip with no fix steps", async () => {
    const md = renderRichSummary(await fixtureReport("npm-patch-ms"), CTX);
    expect(md).toContain("## supply-chain found nothing risky in this bump");
    expect(md).toContain("> [!TIP]");
    expect(md).not.toContain("### What to do");
    expect(md).toContain("| Package contents | 4 files from the verified diff of 1 package |");
  });

  test("a workflow-only block suggests a pin, and Renovate gets no Dependabot snippet", async () => {
    const md = renderRichSummary(await fixtureReport("action-tag-unpinned"), CTX);
    expect(md).toContain("Pin each changed `uses:` reference to a full 40-character commit SHA");
    expect(md).not.toContain("dependabot.yml");
    expect(md).toContain("| Unpinned refs added |");
  });

  test("escapes hostile paths and evidence from the diff", async () => {
    const evil = fileDiff(".github/@octocat #1 <b>|x|</b>.js", [], ["eval(`x` | <img src=x onerror=alert(1)>) @octocat #12\n"]);
    const report = await runGate({ diffs: [evil], runner: null, mode: "test", pullRequest: { author: "dependabot[bot]" } });
    const md = renderRichSummary(report, CTX);
    // Outside code spans and link targets, none of the hostile text may survive.
    const live = md.replace(/``[^\n]*?``|`[^`\n]*`/g, "").replace(/\]\(https:[^)\s]*\)/g, "]");
    expect(live).not.toContain("<img src=x");
    expect(live).not.toContain("<b>");
    expect(live).not.toContain("@octocat");
    expect(live).not.toContain("#12");
    for (const line of md.split("\n").filter((l) => l.startsWith("| `SC"))) {
      expect(line.split(/(?<!\\)\|/).length).toBe(6);
    }
  });

  test("stays inside GitHub's size limit and keeps the truncation link", async () => {
    const report = await fixtureReport("postinstall-exfil");
    const finding = report.deterministic.findings[0]!;
    const many: StaticFinding[] = Array.from({ length: 2000 }, (_, i) => ({ ...finding, evidence: `${"x".repeat(150)} ${i}` }));
    const big: GateReport = {
      ...report,
      deterministic: {
        ...report.deterministic,
        findings: many,
        bumps: Array.from({ length: 400 }, (_, i) => ({ ...report.deterministic.bumps[0]!, name: `pkg-${"y".repeat(150)}-${i}` })),
      },
    };
    const md = renderRichSummary(big, CTX);
    expect(md.length).toBeLessThanOrEqual(GITHUB_MARKDOWN_LIMIT);
    expect(md).toContain("1950 more findings are in the JSON report.");
  });

  test("helpers pick one bump per package and split package paths", async () => {
    const report = await fixtureReport("postinstall-exfil");
    expect(headlineBumps(report.deterministic.bumps).map((b) => b.source)).toEqual(["lockfile"]);
    expect(packagePath("node_modules/@a/b/lib/x.js")).toEqual({ root: "node_modules/@a/b", inner: "lib/x.js" });
    expect(packagePath("actions/o/r/dist/index.js")).toEqual({ root: "actions/o/r", inner: "dist/index.js" });
    expect(packagePath("src/x.js")).toBeNull();
  });
});

describe("annotations", () => {
  test("package-internal findings carry no file property, and deny findings come first", async () => {
    const report = await fixtureReport("postinstall-exfil");
    const lines = renderAnnotations(report);
    expect(lines[0]).toStartWith("::error title=SC001 lifecycle-script in a package::");
    expect(lines[0]).toContain("node_modules/@jev-fixtures/color-stringify/package.json:12");
    expect(lines.some((l) => l.startsWith("::warning file=package-lock.json,line=20,"))).toBe(true);
    expect(lines.filter((l) => l.includes("file=node_modules/"))).toEqual([]);
    expect(lines.at(-1)).toStartWith("::error title=supply-chain block-and-escalate::");
  });

  test("caps each level at GitHub's per-step limit and points at the summary for the rest", async () => {
    const report = await fixtureReport("postinstall-exfil");
    const deny = report.deterministic.findings.find((f) => f.severity === "deny")!;
    const review = report.deterministic.findings.find((f) => f.severity === "review" && f.file === "package-lock.json")!;
    const big: GateReport = {
      ...report,
      deterministic: {
        ...report.deterministic,
        findings: [...Array.from({ length: 15 }, () => review), ...Array.from({ length: 15 }, () => deny)],
      },
    };
    const lines = renderAnnotations(big);
    expect(lines.filter((l) => l.startsWith("::error")).length).toBe(STEP_ANNOTATION_LIMIT);
    expect(lines.filter((l) => l.startsWith("::warning")).length).toBe(STEP_ANNOTATION_LIMIT);
    expect(lines).toContain("::notice title=supply-chain::11 more findings are in the job summary and the supply-chain-report JSON.");
    expect(lines.at(-1)).toStartWith("::error title=supply-chain block-and-escalate::");
  });
});

describe("render command", () => {
  test("renders a saved report with links and refuses anything else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-render-"));
    const reportPath = join(dir, "report.json");
    writeFileSync(reportPath, JSON.stringify(await fixtureReport("postinstall-exfil")));
    const out = join(dir, "comment.md");
    const code = await main(["render", "--report", reportPath, "--out", out, "--repo-slug=onlydole/goodhunch", "--run-id=1234567890", "--number=42", `--head-sha=${HEAD}`], captureIo());
    expect(code).toBe(0);
    expect(readFileSync(out, "utf8")).toStartWith("<!-- goodhunch:supply-chain:v1 pr=onlydole/goodhunch#42 ");

    const other = join(dir, "other.json");
    writeFileSync(other, JSON.stringify({ tool: "@goodhunch/docs-drift", schemaVersion: 1 }));
    expect(await main(["render", "--report", other], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["render"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["render", "--report", reportPath, "--number=abc"], captureIo())).toBe(USAGE_EXIT);
  });

  test("gate writes the rich summary to the step summary with deep links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-gate-summary-"));
    const summary = join(dir, "summary.md");
    const fixture = loadFixtures().find((f) => f.id === "npm-major-chalk")!;
    const pr = join(dir, "pr.diff");
    const pkg = join(dir, "package.diff");
    writeFileSync(pr, fixture.diffTexts.join("\n"));
    writeFileSync(pkg, fixture.packageDiffTexts.join("\n"));
    const root = join(import.meta.dir, "..", "fixtures", "npm-major-chalk");
    const io = captureIo({ GITHUB_STEP_SUMMARY: summary });
    const code = await main(
      ["gate", "--stub", "--tree", join(root, "before"), "--tree", join(root, "after"), "--diff", pr, "--package-diff", pkg, "--repo-slug=onlydole/goodhunch", "--run-id=1234567890", "--number=42", `--head-sha=${HEAD}`],
      io,
    );
    expect(code).toBe(1);
    const md = readFileSync(summary, "utf8");
    expect(md).toContain("## supply-chain needs a maintainer to review this bump");
    expect(md).toContain(`(https://github.com/onlydole/goodhunch/blob/${HEAD}/package.json)`);
  });
});
