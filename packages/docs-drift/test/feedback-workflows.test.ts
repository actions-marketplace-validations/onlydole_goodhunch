import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

interface Job {
  permissions?: Record<string, string>;
  if?: string;
  steps?: { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> }[];
}

function jobs(file: string): Record<string, Job> {
  return (Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { jobs: Record<string, Job> }).jobs;
}

describe("docs-drift stage 2 permissions", () => {
  for (const file of ["docs-drift-jev.yml", "reusable-docs-drift-jev.yml"]) {
    test(`${file} keeps write scopes off the key-holding job`, () => {
      const j = jobs(file);
      expect(j.prepare!.permissions).toEqual({ contents: "read", "pull-requests": "read", actions: "read" });
      expect(j.jev!.permissions).toEqual({ contents: "read" });
      expect(j.publish!.permissions).toEqual({ contents: "write", "pull-requests": "read", checks: "write" });
      expect(j.comment!.permissions).toEqual({ contents: "read", "pull-requests": "write" });
      // The comment job is opt-in and never sees the API key.
      expect(j.comment!.if).toContain(file === "docs-drift-jev.yml" ? "vars.DOCS_DRIFT_STICKY_COMMENT == 'true'" : "inputs.sticky_comment");
      expect(JSON.stringify(j.comment)).not.toContain("TYPESAFE_API_KEY");
      expect(JSON.stringify(j.publish)).not.toContain("TYPESAFE_API_KEY");
    });

    test(`${file} uploads the private-repo fallback unzipped`, () => {
      const step = jobs(file).publish!.steps!.find((s) => s.name === "Upload the focus cards for a private repository")!;
      expect(step.if).toContain("github.event.repository.visibility != 'public'");
      expect(step.with!.archive).toBe(false);
      expect(String(step.with!.path)).toEndWith("docs-drift-focus-cards.png");
    });
  }
});

describe("docs-drift prune", () => {
  test("the scheduled caller grants only contents write", () => {
    const j = jobs("docs-drift-prune.yml");
    expect(j.prune!.permissions).toEqual({ contents: "write" });
    expect(jobs("reusable-docs-drift-prune.yml").prune!.permissions).toEqual({ contents: "write" });
  });

  function prune(days: string) {
    const dir = mkdtempSync(join(tmpdir(), "docs-drift-prune-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const calls = join(dir, "calls.log");
      const old = "a".repeat(40);
      const fresh = "b".repeat(40);
      const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
case "$*" in
  *"matching-refs/goodhunch/runs/"*)
    printf '%s\\n' "refs/goodhunch/runs/100 ${old}" "refs/goodhunch/runs/200 ${fresh}" "refs/goodhunch/runs/../../heads/main ${old}" "refs/heads/main ${old}" ;;
  *"git/commits/${old}"*) echo "2020-01-01T00:00:00Z" ;;
  *"git/commits/${fresh}"*) echo "${now}" ;;
  *"--method DELETE"*) echo '{}' ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`,
      );
      chmodSync(join(bin, "gh"), 0o755);
      const doc = Bun.YAML.parse(readFileSync(join(WORKFLOWS, "reusable-docs-drift-prune.yml"), "utf8")) as { jobs: Record<string, Job> };
      const script = doc.jobs.prune!.steps![0]!.run!;
      const run = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GH_TOKEN: "x", REPO: "o/r", DAYS: days },
      });
      const log = existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
      return { status: run.status, stdout: run.stdout, log };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("deletes only old run refs and ignores any other ref the listing returns", () => {
    const run = prune("14");
    expect(run.status).toBe(0);
    const deletes = run.log.filter((l) => l.includes("DELETE"));
    expect(deletes).toEqual(["api --method DELETE repos/o/r/git/refs/goodhunch/runs/100"]);
    expect(run.stdout).toContain("deleted refs/goodhunch/runs/100");
  });

  test("rejects a bad retention value before calling the API", () => {
    for (const days of ["0", "abc", "9999", "1; rm"]) {
      const dir = prune(days);
      expect(dir.status).toBe(1);
      expect(dir.log).toEqual([]);
    }
  });
});
