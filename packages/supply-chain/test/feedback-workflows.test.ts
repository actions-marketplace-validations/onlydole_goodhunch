import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGate } from "../src/gate.ts";
import { loadFixtures } from "../src/replay.ts";
import { createHeuristicStubRunner } from "../src/stub.ts";
import { renderRichSummary } from "../src/summary.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const HEAD = "0123456789abcdef0123456789abcdef01234567";

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  permissions?: Record<string, string>;
  if?: string;
  needs?: string | string[];
  steps?: Step[];
}

function jobs(file: string): Record<string, Job> {
  return (Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { jobs: Record<string, Job> }).jobs;
}

describe("supply-chain sticky comment job", () => {
  for (const file of ["supply-chain.yml", "reusable-supply-chain.yml"]) {
    test(`${file} keeps the key-holding analysis read-only and gives write only to the keyless comment job`, () => {
      const j = jobs(file);
      const analysis = file === "supply-chain.yml" ? "analyze" : "gate";
      expect(j[analysis]!.permissions).toEqual({ contents: "read", "pull-requests": "read" });
      expect(j.comment!.permissions).toEqual({ contents: "read", "pull-requests": "write" });
      expect(j.comment!.needs).toBe(analysis);
      expect(j.comment!.if).toContain(file === "supply-chain.yml" ? "vars.SUPPLY_CHAIN_STICKY_COMMENT == 'true'" : "inputs.sticky_comment");
      // It runs after a failing gate too, but only once the gate produced a real decision.
      expect(j.comment!.if).toContain("always()");
      expect(j.comment!.if).toContain(`needs.${analysis}.outputs.decision`);
      const text = JSON.stringify(j.comment);
      expect(text).not.toContain("TYPESAFE_API_KEY");
      expect(text).not.toContain("bun install");
      const checkout = j.comment!.steps!.find((s) => String(s.uses).startsWith("actions/checkout@"))!;
      expect(checkout.with!["persist-credentials"]).toBe(false);
      expect(String(checkout.with!.ref)).not.toContain("head");
      // The gate step passes run context, so the job summary links findings to the head commit.
      const gate = j[analysis]!.steps!.find((s) => s.name === "Run gate")!;
      for (const flag of ['"--repo-slug=$GITHUB_REPOSITORY"', '"--run-id=$GITHUB_RUN_ID"', '"--number=$PR_NUMBER"', '"--head-sha=$HEAD_SHA"']) {
        expect(gate.run).toContain(flag);
      }
    });
  }

  test("the comment step renders the gate report and edits one comment through gh", async () => {
    const fixture = loadFixtures().find((f) => f.id === "postinstall-exfil")!;
    const report = await runGate({
      diffs: fixture.diffTexts,
      packageDiffs: fixture.packageDiffTexts,
      blobs: fixture.blobs,
      runner: createHeuristicStubRunner(),
      mode: "stub",
      pullRequest: { title: fixture.title, author: fixture.author },
    });
    const temp = mkdtempSync(join(tmpdir(), "sc-comment-"));
    mkdirSync(join(temp, "report"));
    writeFileSync(join(temp, "report", "supply-chain-report.json"), JSON.stringify(report));
    writeFileSync(
      join(temp, "report", "supply-chain-summary.md"),
      `${renderRichSummary(report, { repo: "o/r", runId: "1234567890", number: 42, headSha: HEAD })}\n`,
    );
    const bin = join(temp, "bin");
    mkdirSync(bin);
    const log = join(temp, "gh.log");
    // A fake gh. It lists no existing comments and accepts the create.
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
input=""
if [[ " $* " == *" --input - "* ]]; then input=$(cat); printf '%s\\n' "$input" > "${temp}/body.json"; fi
case "$*" in
  *"--paginate"*) echo '[[]]' ;;
  *"--method POST"*) echo '{"id": 7, "html_url": "https://github.com/o/r/pull/42#issuecomment-7"}' ;;
  *) echo '{}' ;;
esac
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const step = jobs("supply-chain.yml").comment!.steps!.find((s) => s.name === "Create or edit the comment")!;
    const summary = join(temp, "summary.md");
    const result = spawnSync("bash", ["-c", step.run!], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME ?? temp,
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_RUN_ID: "1234567890",
        GH_TOKEN: "fake",
        REPO: "o/r",
        PR_NUMBER: "42",
        HEAD_SHA: HEAD,
        CLI: join(ROOT, "packages", "supply-chain", "src", "cli.ts"),
        COMMENT: join(ROOT, "packages", "core", "src", "comment-cli.ts"),
      },
      encoding: "utf8",
    });
    expect(result.stdout + result.stderr).not.toContain("::warning");
    expect(result.status).toBe(0);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("repos/o/r/issues/42/comments");
    expect(calls).toContain("--method POST");
    const body = (JSON.parse(readFileSync(join(temp, "body.json"), "utf8")) as { body: string }).body;
    expect(body).toStartWith(`<!-- goodhunch:supply-chain:v1 pr=o/r#42 head=${HEAD} decision=block-and-escalate -->`);
    expect(body).toContain("## supply-chain blocked this bump");
    expect(readFileSync(summary, "utf8")).toContain("Updated the supply-chain comment on #42.");
  });

  test("a comment failure warns and leaves the job green", () => {
    const temp = mkdtempSync(join(tmpdir(), "sc-comment-fail-"));
    const step = jobs("reusable-supply-chain.yml").comment!.steps!.find((s) => s.name === "Create or edit the comment")!;
    const result = spawnSync("bash", ["-c", step.run!], {
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
        GITHUB_RUN_ID: "1",
        REPO: "o/r",
        PR_NUMBER: "42",
        HEAD_SHA: HEAD,
        CLI: join(ROOT, "packages", "supply-chain", "src", "cli.ts"),
        COMMENT: join(ROOT, "packages", "core", "src", "comment-cli.ts"),
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::warning title=supply-chain::Couldn't create or edit the sticky comment.");
    expect(existsSync(join(temp, "summary.md"))).toBe(false);
  });
});
