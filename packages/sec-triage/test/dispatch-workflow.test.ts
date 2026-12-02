import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitRepo } from "./helpers.ts";

// The in-repo sec-triage.yml calls this reusable workflow, so its Collect report step is the one that runs.
const WORKFLOW = join(import.meta.dir, "..", "..", "..", ".github", "workflows", "reusable-sec-triage.yml");

function collectStepScript(): string {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "- name: Collect report");
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  const body: string[] = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim().length > 0 && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

function dispatch(root: string, reportPath: string) {
  const temp = mkdtempSync(join(tmpdir(), "sec-triage-dispatch-"));
  // The reusable workflow checks the reported repository out at $GITHUB_WORKSPACE/repo.
  const workspace = join(temp, "workspace");
  mkdirSync(workspace);
  symlinkSync(realpathSync(root), join(workspace, "repo"));
  const envFile = join(temp, "env");
  writeFileSync(envFile, "");
  const proc = spawnSync("bash", ["-eo", "pipefail", "-c", collectStepScript()], {
    cwd: workspace,
    encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp, GITHUB_ENV: envFile, REPORT_PATH: reportPath, ISSUE_NUMBER: "" },
  });
  const workDir = join(temp, "sec-triage");
  const copied = ["report.md", "report.json"].map((f) => join(workDir, f)).filter((f) => existsSync(f));
  return { status: proc.status, copied };
}

describe("dispatch report_path reads the Git index by exact literal path", () => {
  test("a glob path can't pull in an ignored file", () => {
    const root = gitRepo();
    mkdirSync(join(root, "reports"));
    writeFileSync(join(root, "reports", "demo.md"), "# tracked\n");
    git(root, "add", "reports/demo.md");
    writeFileSync(join(root, "reports", "*"), "ignored secret\n");
    const run = dispatch(root, "reports/*");
    expect(run.status).not.toBe(0);
    expect(run.copied).toEqual([]);
  });

  test("a dot-dot path through a symlinked directory is refused", () => {
    const root = gitRepo();
    writeFileSync(join(root, "report.md"), "# tracked\n");
    git(root, "add", "report.md");
    mkdirSync(join(root, "actual", "subdir"), { recursive: true });
    writeFileSync(join(root, "actual", "report.md"), "ignored secret\n");
    symlinkSync("actual/subdir", join(root, "alias"));
    const run = dispatch(root, "alias/../report.md");
    expect(run.status).not.toBe(0);
    expect(run.copied).toEqual([]);
  });

  test("a tracked symlink is refused and a tracked regular file is copied from its blob", () => {
    const root = gitRepo();
    mkdirSync(join(root, "reports"));
    writeFileSync(join(root, "reports", "demo.md"), "# tracked\n");
    symlinkSync("demo.md", join(root, "reports", "link.md"));
    git(root, "add", "reports/demo.md", "reports/link.md");
    expect(dispatch(root, "reports/link.md").status).not.toBe(0);
    writeFileSync(join(root, "reports", "demo.md"), "# edited after staging\n");
    const ok = dispatch(root, "reports/demo.md");
    expect(ok.status).toBe(0);
    expect(ok.copied.length).toBe(1);
    expect(readFileSync(ok.copied[0] ?? "", "utf8")).toBe("# tracked\n");
  });
});

function resolveLaneScript(): string {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "- name: Resolve the lane");
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  const body: string[] = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim().length > 0 && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

function resolveLane(issueNumber: string, reportPath: string) {
  const temp = mkdtempSync(join(tmpdir(), "sec-triage-label-"));
  const output = join(temp, "output");
  writeFileSync(output, "");
  const proc = spawnSync("bash", ["-eo", "pipefail", "-c", resolveLaneScript()], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: output, ISSUE_NUMBER: issueNumber, REPORT_PATH: reportPath, TRIAGE_RESULT: "failure", TRIAGE_LANE: "" },
  });
  return { status: proc.status, output: readFileSync(output, "utf8") };
}

describe("the label job refuses a dispatch that names an issue and a report file", () => {
  test("both inputs stop the job before any label is chosen", () => {
    const run = resolveLane("12", "reports/demo.md");
    expect(run.status).not.toBe(0);
    expect(run.output).toBe("");
  });

  test("an issue alone still escalates a failed triage", () => {
    const run = resolveLane("12", "");
    expect(run.status).toBe(0);
    expect(run.output).toBe("lane=escalate-deep-review\n");
  });
});
