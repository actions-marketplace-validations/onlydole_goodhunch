import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_MARKDOWN_LIMIT } from "@goodhunch/core";
import { main } from "../src/cli.ts";
import { createFactsStubRunner } from "../src/stub.ts";
import { harmScores, renderMaintainerSummary } from "../src/summary.ts";
import { triageReport, type TriageResult } from "../src/triage.ts";
import { FIXTURES, fromText, load, replacing } from "./helpers.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const CTX = { repo: "onlydole/goodhunch", headSha: HEAD, runId: "1234567890", number: 17, workflowFile: "sec-triage.yml" };
const ROOT = join(import.meta.dir, "..", "..", "..");

async function triage(file: string) {
  const input = load(file);
  const result = await triageReport(input, { runner: createFactsStubRunner(), mode: "stub" });
  return { result, facts: input.facts };
}

describe("maintainer summary", () => {
  test("a fast-track report links the advisory form and each code window at the checked commit", async () => {
    const { result, facts } = await triage("01-static-path-traversal.md");
    expect(result.lane).toBe("fast-track-maintainer");
    const md = renderMaintainerSummary(result, facts, CTX);
    expect(md.split("\n")[0]).toBe("<!-- goodhunch:sec-triage:v1 issue=onlydole/goodhunch#17 report=01-static-path-traversal lane=fast-track-maintainer -->");
    expect(md).toContain("## sec-triage routed this report to a maintainer for fast track");
    expect(md).toContain("> [!IMPORTANT]");
    expect(md).toContain("[Open a private security advisory](https://github.com/onlydole/goodhunch/security/advisories/new)");
    expect(md).toContain(`(https://github.com/onlydole/goodhunch/blob/${HEAD}/src/static.ts#L1-L15)`);
    expect(md).toContain("| Label applied | `sec-triage:fast-track-maintainer` |");
    expect(md).toContain("- [x] `src/static.ts` exists and cited line 6 is within the file.");
    expect(md).toContain("[the sec-triage workflow](https://github.com/onlydole/goodhunch/actions/workflows/sec-triage.yml) with `issue_number` set to `17`");
    expect(md).toContain("Fixed template. No model-written text.");
  });

  test("the reporter lane says where the reply is and that posting is opt-in", async () => {
    const { result, facts } = await triage("07-missing-frame-options.md");
    expect(result.lane).toBe("request-repro-template");
    const md = renderMaintainerSummary(result, facts, CTX);
    expect(md).toContain("> [!NOTE]");
    expect(md).toContain("It is posted only when the repository variable `SEC_TRIAGE_POST_COMMENT` is `true`.");
    expect(md).toContain("<summary>Possible SECURITY.md out-of-scope matches</summary>");
  });

  test("deep review leads with the first reason that isn't a band", async () => {
    const { result, facts } = await triage("09-user-repository-sqli.md");
    expect(result.lane).toBe("escalate-deep-review");
    const md = renderMaintainerSummary(result, facts, CTX);
    expect(md).toContain("> [!WARNING]");
    expect(md).toContain("> No code window showed the code the report describes, so there is no support score.");
    expect(md).toContain("| Citations | 4 cited · 0 verified · 4 absent from this repository |");
  });

  test("a Jev failure is a caution that names the failure and stays fail closed", async () => {
    const input = load("10-header-crlf-injection.md");
    const result = await triageReport(input, { runner: replacing("shown", { type: "score", score: 0.4, confidence: 0.6 }), mode: "stub" });
    expect(result.decidedBy).toBe("fail-closed");
    const md = renderMaintainerSummary(result, input.facts, CTX);
    expect(md).toContain("## sec-triage failed closed and sent this report to deep review");
    expect(md).toContain("> [!CAUTION]");
    expect(md).toContain("Re-run sec-triage once the API is reachable, or triage by hand.");
  });

  test("reporter text stays inert", async () => {
    const input = fromText("# @octocat <img src=x onerror=alert(1)> | `x` #12\n\nThe bug is in src/static.ts:6 and lets anyone read files. @octocat please fix.");
    const result = await triageReport(input, { runner: createFactsStubRunner(), mode: "stub" });
    const md = renderMaintainerSummary(result, input.facts, CTX);
    const live = md.replace(/``[^\n]*?``|`[^`\n]*`/g, "").replace(/\]\(https:[^)\s]*\)/g, "]");
    expect(live).not.toContain("<img");
    expect(live).not.toContain("@octocat");
    expect(live).not.toContain("#12");
    const titleRow = md.split("\n").find((l) => l.startsWith("| Reported title |"))!;
    expect(titleRow.split(/(?<!\\)\|/).length).toBe(4);
  });

  test("a hostile report id and workflow file never reach the marker or a link", async () => {
    const { result, facts } = await triage("01-static-path-traversal.md");
    const md = renderMaintainerSummary({ ...result, reportId: "x --> <b>" }, facts, { ...CTX, workflowFile: "../../evil" });
    expect(md.split("\n")[0]).toBe("<!-- goodhunch:sec-triage:v1 issue=onlydole/goodhunch#17 lane=fast-track-maintainer -->");
    expect(md).not.toContain("actions/workflows/");
    expect(md).toContain("from the sec-triage workflow with `issue_number`");
  });

  test("stays inside GitHub's size limit", async () => {
    const { result, facts } = await triage("01-static-path-traversal.md");
    const reasons = Array.from({ length: 3000 }, () => result.reasons[0]!);
    const big: TriageResult = { ...result, reasons };
    const md = renderMaintainerSummary(big, facts, CTX);
    expect(md.length).toBeLessThanOrEqual(GITHUB_MARKDOWN_LIMIT);
    expect(md).toContain("Summary truncated. See the [JSON result](https://github.com/onlydole/goodhunch/actions/runs/1234567890#artifacts).");
  });

  test("harm scores take the best supporting window for each stated harm", async () => {
    const { result } = await triage("01-static-path-traversal.md");
    expect(harmScores(result)).toEqual([0.8]);
    expect(harmScores({ ...result, jev: null })).toEqual([]);
  });
});

describe("cli --summary-out", () => {
  test("triage writes the maintainer summary with run links and refuses a bad issue number", async () => {
    const dir = mkdtempSync(join(tmpdir(), "st-summary-"));
    const out = join(dir, "summary.md");
    const io = { stdout: () => {}, stderr: () => {} };
    const args = ["triage", join(FIXTURES, "reports", "01-static-path-traversal.md"), "--stub", "--repo", join(FIXTURES, "repo"), "--format", "summary", "--summary-out", out];
    const code = await main([...args, "--repo-slug=onlydole/goodhunch", "--run-id=1234567890", "--number=17", `--head-sha=${HEAD}`, "--workflow-file=sec-triage.yml"], {}, io);
    expect(code).toBe(0);
    expect(readFileSync(out, "utf8")).toContain(`(https://github.com/onlydole/goodhunch/tree/${HEAD})`);
    expect(await main([...args, "--number=abc"], {}, io)).toBe(2);
  });
});

describe("sec-triage job summary step", () => {
  test("sec-triage.yml delegates to reusable-sec-triage.yml", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "sec-triage.yml"), "utf8")) as {
      jobs: Record<string, { uses?: string }>;
    };
    expect(workflow.jobs.triage?.uses).toBe("./.github/workflows/reusable-sec-triage.yml");
  });

  test("reusable-sec-triage.yml writes the maintainer summary and collapses the reporter reply", () => {
    const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "reusable-sec-triage.yml"), "utf8")) as {
      jobs: Record<string, { steps?: { name?: string; run?: string; with?: Record<string, string> }[] }>;
    };
    const steps = Object.values(workflow.jobs).flatMap((j) => j.steps ?? []);
    const step = steps.find((s) => s.name === "Write job summary")!;
    const temp = mkdtempSync(join(tmpdir(), "st-step-"));
    const work = join(temp, "sec-triage");
    spawnSync("mkdir", ["-p", work]);
    writeFileSync(join(work, "summary.md"), "## sec-triage routed this report back to the reporter for a reproduction\n");
    writeFileSync(join(work, "reply.md"), "Thanks for the report.\n");
    writeFileSync(join(work, "triage.json"), JSON.stringify({ result: { lane: "request-repro-template" }, template: { audience: "reporter" } }));
    const summary = join(temp, "step-summary.md");
    const run = spawnSync("bash", ["-c", step.run!], {
      env: { PATH: process.env.PATH, RUNNER_TEMP: temp, WORK_DIR: work, GITHUB_STEP_SUMMARY: summary, LANE: "request-repro-template" },
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    const text = readFileSync(summary, "utf8");
    expect(text).toStartWith("## sec-triage routed this report back to the reporter for a reproduction");
    expect(text).toContain("<details><summary>Fixed-template reply for the reporter (reply.md)</summary>\n\nThanks for the report.");
    expect(text).toContain("<summary>Structured result</summary>");
    const upload = steps.find((s) => s.name === "Upload triage artifacts")!;
    expect(upload.with!.path).toContain("sec-triage/summary.md");
    const triageStep = steps.find((s) => s.name === "Triage report")!;
    expect(triageStep.run).toContain('--summary-out "$WORK_DIR/summary.md"');
  });
});
