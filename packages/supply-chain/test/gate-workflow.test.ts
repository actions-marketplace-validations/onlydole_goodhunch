import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const WORKFLOWS = join(import.meta.dir, "..", "..", "..", ".github", "workflows");

/** The `run: |` body of the named step, with its YAML indentation removed. */
function stepScript(file: string, name: string): string {
  const lines = readFileSync(join(WORKFLOWS, file), "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named ${name} in ${file}`);
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  const body: string[] = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim().length > 0 && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

/**
 * Stands in for the gate CLI. FAKE_SUPPORTS=1 acts like a gate with --annotations-out, and
 * anything else acts like the fcf34a3 gate, which rejects that flag with a usage error.
 */
const FAKE_CLI = `
import { writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const supports = process.env.FAKE_SUPPORTS === "1";
if (argv[0] === "help") {
  process.stdout.write("  --annotations       Print annotations\\n" + (supports ? "  --annotations-out <path>  Write annotations\\n" : ""));
  process.exit(0);
}
if (!supports && argv.includes("--annotations-out")) {
  process.stderr.write("error: Unknown option '--annotations-out'\\n");
  process.exit(64);
}
writeFileSync(argv[argv.indexOf("--json") + 1], JSON.stringify({ exitCode: 1, decision: "human-review", clearedBy: null }));
const line = "::warning title=supply-chain::needs review\\n";
const out = argv.indexOf("--annotations-out");
if (out >= 0) writeFileSync(argv[out + 1], line);
else process.stdout.write(line);
process.stderr.write("::error title=forged::from stderr\\n");
process.exit(1);
`;

function runGateStep(file: string, supports: boolean) {
  const temp = mkdtempSync(join(tmpdir(), "sc-gate-step-"));
  const cli = join(temp, "cli.ts");
  writeFileSync(cli, FAKE_CLI);
  writeFileSync(join(temp, "gaps.txt"), "");
  const output = join(temp, "output");
  writeFileSync(output, "");
  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(file, "Run gate")], {
    cwd: temp,
    encoding: "utf8",
    env: {
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      HOME: temp,
      FAKE_SUPPORTS: supports ? "1" : "0",
      CLI: cli,
      RUNNER_TEMP: temp,
      GITHUB_WORKSPACE: temp,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "onlydole/goodhunch",
      GITHUB_RUN_ID: "42",
      PR_NUMBER: "7",
      MERGE_BASE: "a".repeat(40),
      HEAD_SHA: "b".repeat(40),
      MAINTAINERS: "",
      MAINTAINERS_CSV: "",
      LOW: "",
      HIGH: "",
      TIMEOUT_MS: "",
      PR_TITLE: "::error::title",
      PR_AUTHOR: "dependabot[bot]",
      HEAD_REF: "dependabot/npm/x",
      BASE_REF: "main",
    },
  });
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, outputs: readFileSync(output, "utf8") };
}

/** The lines between the stop-commands marker and its resume marker, and the lines after. */
function disabledWindow(stdout: string): { inside: string[]; after: string[] } {
  const lines = stdout.split("\n");
  const start = lines.findIndex((l) => l.startsWith("::stop-commands::"));
  const token = lines[start]!.slice("::stop-commands::".length);
  const end = lines.indexOf(`::${token}::`);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return { inside: lines.slice(start + 1, end), after: lines.slice(end + 1) };
}

describe("supply-chain gate step", () => {
  test("a base gate without --annotations-out still writes a report and a decision", () => {
    const run = runGateStep("supply-chain.yml", false);
    expect(run.status).toBe(1);
    expect(run.outputs).toContain("decision=human-review");
    expect(run.outputs).not.toContain("decision=unknown");
    expect(run.stdout).not.toContain("wrote no report");
    // The old gate prints its annotations while commands are off, so they stay inert.
    const { inside, after } = disabledWindow(run.stdout);
    expect(inside).toContain("::warning title=supply-chain::needs review");
    expect(after.some((l) => l.startsWith("::warning"))).toBe(false);
  });

  test("a gate with --annotations-out prints its annotations once commands are back on", () => {
    const run = runGateStep("supply-chain.yml", true);
    expect(run.status).toBe(1);
    expect(run.outputs).toContain("decision=human-review");
    const { inside, after } = disabledWindow(run.stdout);
    expect(inside.some((l) => l.startsWith("::warning"))).toBe(false);
    expect(after).toContain("::warning title=supply-chain::needs review");
  });

  for (const file of ["supply-chain.yml", "reusable-supply-chain.yml"]) {
    test(`${file} keeps the gate's stderr inside the disabled window`, () => {
      const run = runGateStep(file, true);
      expect(run.stderr).not.toContain("::");
      expect(disabledWindow(run.stdout).inside).toContain("::error title=forged::from stderr");
    });

    test(`${file} joins stderr to stdout for the whole tarball step`, () => {
      const script = stepScript(file, "Diff pinned package tarballs");
      expect(script.indexOf("exec 2>&1")).toBeGreaterThanOrEqual(0);
      expect(script.indexOf("exec 2>&1")).toBeLessThan(script.indexOf('echo "::stop-commands::'));
    });
  }
});

/** A gh stand-in that logs each call and answers from FAKE_LIVE, FAKE_ARMED, and FAKE_DISABLE. */
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
case "$1 $2" in
  "api repos/o/r/pulls/7") [ "$FAKE_LIVE" = "error" ] && exit 1; echo "$FAKE_LIVE" ;;
  "pr view") [ "$FAKE_ARMED" = "error" ] && exit 1; echo "$FAKE_ARMED" ;;
  "pr merge") [ "$FAKE_DISABLE" = "fail" ] && exit 1; exit 0 ;;
esac
`;

const HEAD = "b".repeat(40);
const VERDICT_STEP = "Check the analysis and turn off auto-merge unless the deterministic layer cleared this head";

interface Verdict {
  author?: string;
  event?: string;
  result?: string;
  decision?: string;
  clear?: string;
  exit?: string;
  analyzed?: string;
  live?: string;
  armed?: string;
  disable?: string;
  headRepo?: string;
}

/** A clean auto-merge-safe analysis of HEAD on a pull_request event, with auto-merge off. */
function runVerdict(v: Verdict = {}) {
  const temp = mkdtempSync(join(tmpdir(), "sc-verdict-"));
  writeFileSync(join(temp, "gh"), FAKE_GH);
  chmodSync(join(temp, "gh"), 0o755);
  const log = join(temp, "gh.log");
  const output = join(temp, "output");
  writeFileSync(output, "");
  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript("supply-chain.yml", VERDICT_STEP)], {
    encoding: "utf8",
    env: {
      PATH: `${temp}:${process.env.PATH ?? ""}`,
      GH_LOG: log,
      GITHUB_OUTPUT: output,
      FAKE_LIVE: v.live ?? HEAD,
      FAKE_ARMED: v.armed ?? "false",
      FAKE_DISABLE: v.disable ?? "ok",
      REPO: "o/r",
      EVENT_NAME: v.event ?? "pull_request",
      PR_NUMBER: "7",
      PR_AUTHOR: v.author ?? "dependabot[bot]",
      HEAD_SHA: HEAD,
      HEAD_REPO: v.headRepo ?? "o/r",
      ANALYSIS_RESULT: v.result ?? "success",
      DECISION: v.decision ?? "auto-merge-safe",
      DETERMINISTIC_CLEAR: v.clear ?? "true",
      EXIT_CODE: v.exit ?? "0",
      ANALYZED_HEAD_SHA: v.analyzed ?? HEAD,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const outputs = readFileSync(output, "utf8");
  return { status: proc.status, stdout: proc.stdout, calls, outputs, disarmed: calls.some((c) => c.includes("--disable-auto")) };
}

describe("supply-chain gate verdict", () => {
  test("auto-merge-safe that the deterministic layer cleared passes, keeps auto-merge, and allows arming", () => {
    const run = runVerdict({ armed: "true" });
    expect(run.status).toBe(0);
    expect(run.disarmed).toBe(false);
    expect(run.calls).toEqual(["api repos/o/r/pulls/7 --jq .head.sha"]);
    expect(run.outputs).toContain("arm=true");
    expect(run.outputs).toContain(`head_sha=${HEAD}`);
  });

  test("auto-merge-safe on a Jev score passes, turns armed auto-merge off, and never allows arming", () => {
    for (const clear of ["false", ""]) {
      const run = runVerdict({ clear, armed: "true" });
      expect(run.status).toBe(0);
      expect(run.calls).toContain("pr merge 7 --repo o/r --disable-auto");
      expect(run.outputs).toContain("arm=false");
    }
  });

  test("human-review passes once a maintainer approves the exact head, and turns auto-merge off", () => {
    const run = runVerdict({ decision: "human-review", clear: "false", armed: "true" });
    expect(run.status).toBe(0);
    expect(run.disarmed).toBe(true);
    expect(run.outputs).toContain("arm=false");
  });

  test("human-review without an approval and block-and-escalate fail, and turn auto-merge off", () => {
    for (const [decision, exit] of [
      ["human-review", "1"],
      ["block-and-escalate", "2"],
    ] as const) {
      const run = runVerdict({ result: "failure", decision, exit, clear: "false", armed: "true" });
      expect(run.status).toBe(1);
      expect(run.disarmed).toBe(true);
      expect(run.stdout).toContain(`::error title=supply-chain::${decision}.`);
      expect(run.outputs).toBe("");
    }
  });

  test("a failed, cancelled, or skipped analysis of a bot pull request fails, even with clear outputs", () => {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      const run = runVerdict({ result, armed: "true", decision: result === "failure" ? "unknown" : "", exit: "" });
      expect(run.status).toBe(1);
      expect(run.disarmed).toBe(true);
    }
  });

  test("a result for another head, or a head that moved, fails and turns auto-merge off", () => {
    for (const v of [{ analyzed: "c".repeat(40) }, { analyzed: "" }, { live: "c".repeat(40) }, { live: "error" }]) {
      const run = runVerdict({ ...v, armed: "true" });
      expect(run.status).toBe(1);
      expect(run.disarmed).toBe(true);
      expect(run.outputs).not.toContain("arm=true");
    }
  });

  test("a passing job without exit 0 or a passing decision fails", () => {
    expect(runVerdict({ exit: "1" }).status).toBe(1);
    expect(runVerdict({ exit: "" }).status).toBe(1);
    expect(runVerdict({ decision: "block-and-escalate" }).status).toBe(1);
    expect(runVerdict({ decision: "unknown" }).status).toBe(1);
  });

  test("nothing is disabled when auto-merge isn't armed", () => {
    const run = runVerdict({ clear: "false" });
    expect(run.status).toBe(0);
    expect(run.disarmed).toBe(false);
  });

  test("a failed read or disable fails the check", () => {
    expect(runVerdict({ clear: "false", armed: "error" }).status).toBe(1);
    expect(runVerdict({ clear: "false", armed: "true", disable: "fail" }).status).toBe(1);
    expect(runVerdict({ result: "failure", decision: "human-review", exit: "1", armed: "error" }).status).toBe(1);
  });

  test("arming needs a pull_request event from a branch in this repository", () => {
    expect(runVerdict({ event: "pull_request_review" }).outputs).toContain("arm=false");
    expect(runVerdict({ headRepo: "fork/r" }).outputs).toContain("arm=false");
  });

  test("pull requests from other authors pass as not-gated without calling GitHub", () => {
    const run = runVerdict({ author: "octocat", result: "skipped", decision: "", clear: "", exit: "", analyzed: "", armed: "true" });
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([]);
    expect(run.stdout).toContain("not-gated");
  });
});

/** The text of one top-level job, from its key to the next job. */
function jobBlock(file: string, job: string): string {
  const text = readFileSync(join(WORKFLOWS, file), "utf8");
  const start = text.indexOf(`\n  ${job}:\n`);
  if (start < 0) throw new Error(`no job ${job} in ${file}`);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z0-9_-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe("supply-chain job layout", () => {
  test("the job that holds the key has a read-only token and a check name that isn't the required one", () => {
    const analyze = jobBlock("supply-chain.yml", "analyze");
    expect(analyze).toContain("    name: analyze\n");
    expect(analyze).toContain("secrets.TYPESAFE_API_KEY");
    expect(analyze).toContain("      contents: read #");
    expect(analyze).toContain("      pull-requests: read #");
    expect(analyze).not.toMatch(/: write/);
    for (const key of ["decision", "deterministic_clear", "exit_code", "head_sha"]) expect(analyze).toContain(`      ${key}: \${{ steps.gate.outputs.${key} }}`);
  });

  test("the required gate check always runs, holds no key, checks out nothing, and has only the write access disarming auto-merge needs", () => {
    const gate = jobBlock("supply-chain.yml", "gate");
    expect(gate).toContain("    name: gate\n");
    expect(gate).toContain("    needs: analyze\n");
    expect(gate).toContain("    if: always()\n");
    expect(gate).not.toContain("secrets.");
    expect(gate).not.toContain("actions/checkout");
    expect(gate).not.toContain("uses:");
    const after = gate.slice(gate.indexOf("    permissions:\n")).split("\n").slice(1);
    const permissions = after.slice(0, after.findIndex((l) => !l.startsWith("      ")));
    expect(permissions.map((l) => l.trim().split(" #")[0])).toEqual(["contents: write", "pull-requests: write"]);
  });

  test("only the gate job carries the required check name", () => {
    const text = readFileSync(join(WORKFLOWS, "supply-chain.yml"), "utf8");
    expect(text.match(/^    name: gate$/gm)?.length).toBe(1);
  });

  test("the disarm step doesn't depend on SUPPLY_CHAIN_AUTOMERGE, and only automerge reads it", () => {
    const text = readFileSync(join(WORKFLOWS, "supply-chain.yml"), "utf8");
    expect(stepScript("supply-chain.yml", VERDICT_STEP)).not.toContain("SUPPLY_CHAIN_AUTOMERGE");
    expect(jobBlock("supply-chain.yml", "gate")).not.toContain("vars.");
    expect(text.match(/vars\.SUPPLY_CHAIN_AUTOMERGE/g)?.length).toBe(1);
    expect(jobBlock("supply-chain.yml", "automerge")).toContain("vars.SUPPLY_CHAIN_AUTOMERGE == 'true'");
  });

  test("automerge arms only the head the gate checked, after the gate passes", () => {
    const automerge = jobBlock("supply-chain.yml", "automerge");
    expect(automerge).toContain("    needs: gate\n");
    expect(automerge).toContain("needs.gate.result == 'success'");
    expect(automerge).toContain("needs.gate.outputs.arm == 'true'");
    expect(automerge).toContain("HEAD_SHA: ${{ needs.gate.outputs.head_sha }}");
    expect(automerge).toContain("--match-head-commit \"$HEAD_SHA\"");
    expect(automerge).not.toContain("actions/checkout");
  });
});

describe("keyed concurrency groups", () => {
  test("every keyed group sits in a namespace no caller group can produce", () => {
    const keyed: string[] = [];
    for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"))) {
      const lines = readFileSync(join(WORKFLOWS, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        const group = line.match(/^(\s*)group: (.*)$/);
        if (group === null) return;
        const isQueued = lines[i + 1]?.trim() === "queue: max";
        if (isQueued) keyed.push(group[2]!);
        else expect(group[2]!).not.toMatch(/^goodhunch-/);
      });
    }
    expect(keyed.length).toBe(5);
    for (const group of keyed) expect(group).toMatch(/goodhunch-keyed-/);
  });
});
