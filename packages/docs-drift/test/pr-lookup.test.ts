import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORKFLOWS = join(import.meta.dir, "..", "..", "..", ".github", "workflows");
const REPO = "owner/repo";
const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const NUMBER = 7;

interface Step {
  name?: string;
  run?: string;
}

function stepScript(file: string, job: string, name: string): string {
  const doc = Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), "utf8")) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  const run = doc.jobs[job]?.steps.find((s) => s.name === name)?.run;
  if (!run) throw new Error(`${file}: no run script for ${job} / ${name}`);
  return run;
}

function helperOf(script: string): string {
  const match = /^only_pr_at_head\(\) \{\n[\s\S]*?^\}$/m.exec(script);
  if (!match) throw new Error("only_pr_at_head isn't defined in this step");
  return match[0];
}

const pr = (number: number, sha: string, extra: Record<string, unknown> = {}) => ({
  number,
  draft: false,
  head: { sha, repo: { full_name: REPO } },
  base: { ref: "main" },
  ...extra,
});

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_GH_DIR/calls.log"
args="$*"
case "$args" in
  *"repos/$REPO/actions/runs/"*) cat "$FAKE_GH_DIR/run.json" ;;
  *"--paginate"*)
    [[ "$args" == *"repos/$REPO/pulls"* && "$args" == *"state=open"* && "$args" != *"head="* ]] || exit 3
    [ -f "$FAKE_GH_DIR/open-pages.json" ] || exit 1
    cat "$FAKE_GH_DIR/open-pages.json" ;;
  *"head="*) cat "$FAKE_GH_DIR/head-prs.json" ;;
  *) echo "unexpected gh $args" >&2; exit 2 ;;
esac
`;

/** Open PR pages as gh api --paginate --slurp prints them, or null for a failed listing. */
type Pages = unknown[][] | null;

function fakeGh(pages: Pages): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "docs-drift-pr-lookup-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, FAKE_GH);
  chmodSync(gh, 0o755);
  writeFileSync(join(dir, "head-prs.json"), JSON.stringify([pr(NUMBER, HEAD_SHA)]));
  if (pages) writeFileSync(join(dir, "open-pages.json"), JSON.stringify(pages));
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      head_sha: HEAD_SHA,
      path: ".github/workflows/docs-drift.yml",
      event: "pull_request",
      conclusion: "success",
      head_branch: "feature",
      head_repository: { full_name: REPO, owner: { login: "owner" } },
      pull_requests: [],
    }),
  );
  writeFileSync(join(dir, "out"), "");
  // The step writes run.json under RUNNER_TEMP, so keep it apart from the fixtures.
  const temp = join(dir, "runner-temp");
  mkdirSync(temp);
  return {
    dir,
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_GH_DIR: dir,
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: join(dir, "out"),
      REPO,
      HEAD_SHA,
      GH_TOKEN: "unused",
    },
  };
}

function runPrepare(file: string, pages: Pages) {
  const { dir, env } = fakeGh(pages);
  const script = stepScript(file, "prepare", "Find the open PR for this head");
  const proc = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8",
    env: {
      ...env,
      // docs-drift-jev.yml reads the stage 1 run from the event.
      HEAD_REPO: REPO,
      HEAD_OWNER: "owner",
      HEAD_BRANCH: "feature",
      RUN_PRS: "[]",
      // reusable-docs-drift-jev.yml reads it from the API.
      RUN_ID: "42",
      STAGE1_PATH: ".github/workflows/docs-drift.yml",
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(join(dir, "out"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=", 2) as [string, string]),
  );
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, outputs, calls: readFileSync(join(dir, "calls.log"), "utf8") };
}

function runPublishHelper(file: string, pages: Pages) {
  const { env } = fakeGh(pages);
  const helper = helperOf(stepScript(file, "publish", "Confirm the diff is unchanged and publish"));
  const proc = spawnSync("bash", ["-e", "-c", `${helper}\nonly_pr_at_head "$NUMBER"`], {
    encoding: "utf8",
    env: { ...env, NUMBER: String(NUMBER) },
  });
  return proc.status;
}

const CASES: Array<{ name: string; pages: Pages; ready: boolean }> = [
  { name: "no open PR has the head in the full listing", pages: [[pr(3, OTHER_SHA)], []], ready: false },
  {
    name: "exactly the selected PR has the head, found on the second page",
    pages: [Array.from({ length: 100 }, (_, i) => pr(100 + i, OTHER_SHA)), [pr(NUMBER, HEAD_SHA)]],
    ready: true,
  },
  {
    name: "a draft PR from another fork shares the head",
    pages: [
      [pr(NUMBER, HEAD_SHA)],
      [pr(9, HEAD_SHA, { draft: true, head: { sha: HEAD_SHA, repo: { full_name: "fork/repo" } } })],
    ],
    ready: false,
  },
  { name: "the open PR listing fails", pages: null, ready: false },
];

for (const file of ["docs-drift-jev.yml", "reusable-docs-drift-jev.yml"]) {
  describe(`${file} runs Jev only when the selected PR is the only open PR at the head`, () => {
    for (const c of CASES) {
      test(`prepare, ${c.name}`, () => {
        const run = runPrepare(file, c.pages);
        expect(run.status).toBe(0);
        expect(run.outputs.ready).toBe(String(c.ready));
        if (c.ready) expect(run.outputs.number).toBe(String(NUMBER));
        expect(run.calls).toContain(`repos/${REPO}/pulls -f state=open -f per_page=100`);
        expect(run.calls).not.toContain("/commits/");
      });

      test(`publish, ${c.name}`, () => {
        expect(runPublishHelper(file, c.pages) === 0).toBe(c.ready);
      });
    }

    test("publish skips unless the helper confirms the selected PR", () => {
      const script = stepScript(file, "publish", "Confirm the diff is unchanged and publish");
      expect(script).toContain('if ! only_pr_at_head "$NUMBER"; then');
      expect(script).not.toContain("/commits/");
    });
  });
}

test("both workflows share one open PR helper in prepare and publish", () => {
  const helpers = ["docs-drift-jev.yml", "reusable-docs-drift-jev.yml"].flatMap((file) => [
    helperOf(stepScript(file, "prepare", "Find the open PR for this head")),
    helperOf(stepScript(file, "publish", "Confirm the diff is unchanged and publish")),
  ]);
  expect(new Set(helpers).size).toBe(1);
});
