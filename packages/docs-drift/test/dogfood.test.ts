import { describe, expect, test } from "bun:test";
import { analyzeDeterministic, isTestPath } from "../src/deterministic.ts";
import type { DocsDriftReport } from "../src/pipeline.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { renderMarkdown } from "../src/report.ts";

function added(path: string, lines: string[]): string {
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ""].join("\n");
}

describe("first hosted run", () => {
  test("flags passed to other tools in workflows and scripts are not new flags", () => {
    const repo = snapshotFromRecord({ "README.md": "# Tool\n" });
    const diff =
      added(".github/workflows/ci.yml", ["      - run: tar -xf a.tar --no-same-owner", "        env:", "          DOCS_DRIFT_EXCLUDE: fixtures"]) +
      added("scripts/run.sh", ["git diff --no-ext-diff --find-renames", 'case "$1" in', "  --dry-run) DRY=1 ;;", "esac"]) +
      added("Dockerfile", ["RUN apt-get install --no-install-recommends curl"]);
    const findings = analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "new-identifier-undocumented");
    expect(findings.map((f) => f.subject).sort()).toEqual(["--dry-run"]);
  });

  test("PR-derived text can't inject Markdown into the checklist", () => {
    const report = {
      mode: "deterministic-only",
      models: [],
      thresholds: { low: 0.3, high: 0.7 },
      summary: { deterministicErrors: 1, deterministicNotices: 0, flagged: 0, uncertain: 0, clear: 0, failedOpen: 0, candidates: 0, docsScanned: 1, screenshotPairs: 0 },
      deterministic: {
        findings: [{ kind: "missing-link-target", severity: "error", doc: "docs/a`b.md", line: 1, subject: "x``` ![p](https://evil.example/p.png)", context: {} }],
        candidates: [],
      },
      text: [],
      textSkipped: [],
      visual: [],
      visualSkipped: [],
      log: ["text docs/x.md failed open: boom\n## Fake heading [click](https://evil.example)"],
      cost: { calls: 0, callsWithUsage: 0, reportedInputTokens: 0, reportedCostUsd: 0, xrayCalls: 0, xrayCostUsd: 0, projectedTextInputTokens: 0, projectedTextCostUsd: 0, usdPerMillionInputTokens: 0.042 },
    } as unknown as DocsDriftReport;
    const md = renderMarkdown(report);
    expect(md).not.toMatch(/^## Fake heading/m);
    expect(md).toContain("- `text docs/x.md failed open: boom ## Fake heading [click](https://evil.example)`");
    const finding = md.split("\n").find((l) => l.includes("ERROR"))!;
    expect(finding).toContain("```` x``` ![p](https://evil.example/p.png) ````");
  });
});

describe("test files", () => {
  test("identifiers that only appear in tests are not reported as undocumented", () => {
    const repo = snapshotFromRecord({ "README.md": "# Tool\n" });
    const diff =
      added("test/cli.test.ts", ['run(["--fixture-flag"]);', "process.env.FIXTURE_ENV;"]) +
      added("src/app_test.go", ['flag.String("go-test-flag", "", "")']) +
      added("src/cli.ts", ['program.option("--real-flag");']);
    const findings = analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "new-identifier-undocumented");
    expect(findings.map((f) => f.subject)).toEqual(["--real-flag"]);
  });

  test("shipped code under spec, fixtures, or testdata-like src dirs is not a test", () => {
    expect(isTestPath("src/spec/cli.ts")).toBe(false);
    expect(isTestPath("src/fixtures/cli.ts")).toBe(false);
    expect(isTestPath("spec/cli_spec.rb")).toBe(true);
    expect(isTestPath("packages/a/test/fixtures/x.ts")).toBe(true);
    expect(isTestPath("pkg/parse/testdata/x.go")).toBe(true);
    expect(isTestPath("packages/docs-drift/test/cli.test.ts")).toBe(true);
  });
});
