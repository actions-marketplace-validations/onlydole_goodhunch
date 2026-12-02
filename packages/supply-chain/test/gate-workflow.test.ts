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

/** A gh stand-in that logs each call and answers from FAKE_ARMED and FAKE_DISABLE. */
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
case "$1 $2" in
  "pr view") [ "$FAKE_ARMED" = "error" ] && exit 1; echo "$FAKE_ARMED" ;;
  "pr merge") [ "$FAKE_DISABLE" = "fail" ] && exit 1; exit 0 ;;
esac
`;

function runDisarm(env: { clear: string; armed: string; disable?: string }) {
  const temp = mkdtempSync(join(tmpdir(), "sc-disarm-"));
  writeFileSync(join(temp, "gh"), FAKE_GH);
  chmodSync(join(temp, "gh"), 0o755);
  const log = join(temp, "gh.log");
  const name = "Turn off auto-merge unless the deterministic layer cleared this head";
  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript("supply-chain.yml", name)], {
    encoding: "utf8",
    env: {
      PATH: `${temp}:${process.env.PATH ?? ""}`,
      GH_LOG: log,
      FAKE_ARMED: env.armed,
      FAKE_DISABLE: env.disable ?? "ok",
      REPO: "o/r",
      PR_NUMBER: "7",
      DETERMINISTIC_CLEAR: env.clear,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { status: proc.status, calls };
}

describe("supply-chain auto-merge disarm", () => {
  test("a head the deterministic layer cleared keeps auto-merge", () => {
    expect(runDisarm({ clear: "true", armed: "true" })).toEqual({ status: 0, calls: [] });
  });

  test("any other head turns armed auto-merge off", () => {
    for (const clear of ["false", ""]) {
      const run = runDisarm({ clear, armed: "true" });
      expect(run.status).toBe(0);
      expect(run.calls).toContain("pr merge 7 --repo o/r --disable-auto");
    }
  });

  test("nothing is disabled when auto-merge isn't armed", () => {
    const run = runDisarm({ clear: "false", armed: "false" });
    expect(run.status).toBe(0);
    expect(run.calls.some((c) => c.includes("--disable-auto"))).toBe(false);
  });

  test("a failed read or disable fails the gate check", () => {
    expect(runDisarm({ clear: "false", armed: "error" }).status).not.toBe(0);
    expect(runDisarm({ clear: "false", armed: "true", disable: "fail" }).status).not.toBe(0);
  });

  test("the disarm runs inside the gate job, after the gate, on every outcome", () => {
    const text = readFileSync(join(WORKFLOWS, "supply-chain.yml"), "utf8");
    const step = text.indexOf("- name: Turn off auto-merge unless the deterministic layer cleared this head");
    expect(step).toBeGreaterThan(text.indexOf("- name: Run gate"));
    expect(step).toBeLessThan(text.indexOf("\n  automerge:"));
    expect(text.slice(step).split("\n")[1]).toContain("if: always()");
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
