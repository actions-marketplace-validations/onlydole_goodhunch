import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly env?: Record<string, string>;
}

interface ActionMetadata {
  readonly name?: string;
  readonly description?: string;
  readonly author?: string;
  readonly branding?: { readonly icon?: string; readonly color?: string };
  readonly inputs?: Record<string, { readonly description?: string; readonly required?: boolean; readonly default?: unknown }>;
  readonly outputs?: Record<string, { readonly description?: string; readonly value?: string }>;
  readonly runs?: { readonly using?: string; readonly steps?: readonly Step[] };
}

const ROOT_ACTION = join(ROOT, "action.yml");

/** The root action and every sub-path action under actions/. */
function actionFiles(): string[] {
  const subPath = readdirSync(join(ROOT, "actions"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(ROOT, "actions", d.name, "action.yml"));
  return [ROOT_ACTION, ...subPath];
}

const load = (path: string) => Bun.YAML.parse(readFileSync(path, "utf8")) as ActionMetadata;

// From the metadata syntax reference. Marketplace accepts these colors, and leaves these Feather
// icons out of the icon set.
const COLORS = ["white", "black", "yellow", "blue", "green", "orange", "red", "purple", "gray-dark"];
const OMITTED_ICONS = [
  "coffee", "columns", "divide-circle", "divide-square", "divide", "frown", "hexagon", "key", "meh", "mouse-pointer", "smile", "tool", "x-octagon",
];
const PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+@[0-9a-f]{40}$/;

describe("action metadata is ready for GitHub Marketplace", () => {
  const files = actionFiles();

  test("there is one root action and at least one sub-path action", () => {
    expect(files.length).toBeGreaterThan(1);
    expect(readdirSync(ROOT).filter((f) => /^action\.ya?ml$/.test(f))).toEqual(["action.yml"]);
  });

  for (const file of files) {
    const rel = relative(ROOT, file);
    const meta = load(file);
    const text = readFileSync(file, "utf8");

    test(`${rel} has a name, a description, an author, and Marketplace branding`, () => {
      expect(meta.name?.trim()).toBeTruthy();
      expect(meta.description?.trim()).toBeTruthy();
      expect(meta.author?.trim()).toBeTruthy();
      expect(COLORS).toContain(meta.branding?.color ?? "");
      expect(meta.branding?.icon ?? "").toMatch(/^[a-z0-9-]+$/);
      expect(OMITTED_ICONS).not.toContain(meta.branding?.icon ?? "");
    });

    test(`${rel} documents every input and output`, () => {
      for (const [name, input] of Object.entries(meta.inputs ?? {})) {
        expect({ name, description: Boolean(input.description?.trim()) }).toEqual({ name, description: true });
        if (input.required !== true) expect({ name, hasDefault: input.default !== undefined }).toEqual({ name, hasDefault: true });
      }
      for (const [name, output] of Object.entries(meta.outputs ?? {})) {
        expect({ name, description: Boolean(output.description?.trim()) }).toEqual({ name, description: true });
        expect(output.value ?? "").toMatch(/^\$\{\{ steps\.[a-z-]+\.outputs\.[a-z_]+ \}\}$/);
      }
    });

    test(`${rel} is a composite action that pins every uses by full SHA`, () => {
      expect(meta.runs?.using).toBe("composite");
      for (const step of meta.runs?.steps ?? []) {
        if (step.uses === undefined) continue;
        expect(step.uses).toMatch(PINNED_USES);
        expect(text).toMatch(new RegExp(`uses: ${step.uses.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} # v\\d+`));
      }
      expect(text).not.toMatch(/uses: \.\//);
    });

    test(`${rel} passes inputs to shell steps through env, never inline`, () => {
      for (const step of meta.runs?.steps ?? []) {
        if (step.run !== undefined) expect(step.run).not.toContain("${{");
      }
    });
  }

  test("the root action has a GoodHunch name that no sub-path action shares", () => {
    const root = load(ROOT_ACTION);
    expect(root.name).toStartWith("GoodHunch ");
    const names = files.map((f) => load(f).name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("the root action is a backward-compatible superset of docs-drift-deterministic, which stays secretless", () => {
    const root = load(ROOT_ACTION);
    const sub = load(join(ROOT, "actions", "docs-drift-deterministic", "action.yml"));
    for (const [name, input] of Object.entries(sub.inputs ?? {})) {
      expect(root.inputs?.[name]).toBeDefined();
      expect(root.inputs?.[name]?.default).toEqual(input.default);
    }
    for (const name of Object.keys(sub.outputs ?? {})) {
      expect(root.outputs?.[name]).toBeDefined();
    }
    expect(sub.inputs?.["typesafe-api-key"]).toBeUndefined();
    expect(sub.inputs?.["github-token"]).toBeUndefined();
    expect(root.inputs?.["commit-status"]?.default).toBe("auto");
    expect(root.inputs?.["check-run"]?.default).toBe("auto");
    expect(root.inputs?.["inline-comments"]?.default).toBe("false");
  });

  test("every action installs production dependencies from its own path without touching GITHUB_WORKSPACE", () => {
    for (const file of files) {
      const steps = load(file).runs!.steps!;
      const install = steps.find((s) => s.name?.startsWith("Install"))!;
      expect(install.run).toContain("bun install --production --frozen-lockfile --ignore-scripts");
      if (file === ROOT_ACTION) expect(install.run).toContain('cd "$GITHUB_ACTION_PATH"\n');
      else expect(install.run).toContain('cd "$GITHUB_ACTION_PATH/../.."\n');
      for (const step of steps) expect(step.run ?? "").not.toContain("GITHUB_WORKSPACE");
    }
  });

  test("both docs-drift actions run check.sh", () => {
    const root = load(ROOT_ACTION).runs!.steps!;
    const sub = load(join(ROOT, "actions", "docs-drift-deterministic", "action.yml")).runs!.steps!;
    expect(root.find((s) => s.id === "check")?.run?.trim()).toBe('bash "$GITHUB_ACTION_PATH/actions/docs-drift-deterministic/check.sh"');
    expect(sub.find((s) => s.id === "check")?.run?.trim()).toBe('bash "$GITHUB_ACTION_PATH/check.sh"');
  });
});

describe("composite actions execute end to end from their own download", () => {
  test("root action reports a removed flag and publishes commit status, check run, and inline review", () => {
    const repo = mkdtempSync(join(tmpdir(), "goodhunch-root-action-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "src", "cli.ts"), 'program.option("--fast");\nprogram.option("--keep");\n');
      writeFileSync(join(repo, "README.md"), "Pass `--fast` to skip checks.\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "src", "cli.ts"), 'program.option("--keep");\n');
      git("add", "-A");
      git("commit", "-qm", "drop --fast");
      const head = git("rev-parse", "HEAD");

      const temp = join(repo, "runner-temp");
      const bin = join(temp, "bin");
      mkdirSync(bin, { recursive: true });
      const ghLog = join(temp, "gh.log");
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog}"
case "$*" in
  *"api graphql"*) echo '{"data":{"repository":{"pullRequest":{"headRefOid":"${head}","reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}' ;;
  *"check-runs"*) echo '{"id":11,"html_url":"https://github.com/o/r/runs/11"}' ;;
  *"statuses/"*) echo '{"id":22}' ;;
  *"pulls/7/reviews"*) echo '{"id":33}' ;;
  *) echo '{}' ;;
esac
`,
        { mode: 0o755 },
      );

      const check = load(ROOT_ACTION).runs!.steps!.find((s) => s.id === "check")!;
      const output = join(temp, "output.txt");
      const run = spawnSync("bash", ["-c", check.run!], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_ACTION_PATH: ROOT,
          RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_RUN_ID: "99",
          GH_TOKEN: "fake-token",
          CUSTOM_TOKEN: "false",
          REPO_DIR: ".",
          BASE: base,
          PR_HEAD_SHA: head,
          PR_NUMBER: "7",
          MODE: "auto",
          EXCLUDE: "runner-temp\n",
          DOC_GLOBS: "",
          ASSET_PARITY: "",
          EVENT_BASE_SHA: "",
          FAIL_ON: "error",
          COMMIT_STATUS: "auto",
          STATUS_CONTEXT: "goodhunch/docs-drift",
          CHECK_RUN: "auto",
          CHECK_NAME: "GoodHunch / docs-drift",
          INLINE_COMMENTS: "true",
          STICKY_COMMENT: "false",
        },
      });
      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 1, stderr: expect.any(String) });
      expect(readFileSync(output, "utf8")).toContain("has_errors=true");
      const calls = readFileSync(ghLog, "utf8");
      expect(calls).toContain("repos/o/r/check-runs");
      expect(calls).toContain(`repos/o/r/statuses/${head}`);
      expect(calls).toContain("repos/o/r/pulls/7/reviews");
      const report = JSON.parse(readFileSync(join(temp, "docs-drift", "report.json"), "utf8")) as {
        deterministic: { findings: { kind: string; doc: string }[] };
      };
      expect(report.deterministic.findings.map((f) => `${f.kind}:${f.doc}`)).toContain("removed-identifier-documented:README.md");
      expect(readFileSync(join(temp, "summary.md"), "utf8").length).toBeGreaterThan(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("root action materializes PR head tree when run from a synthetic merge commit so inline review lines match PR head", () => {
    const repo = mkdtempSync(join(tmpdir(), "goodhunch-merge-coords-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "README.md"), "# Project\n\nIntro.\n\n## Footer\n");
      git("add", "-A");
      git("commit", "-qm", "ancestor");

      // PR branch adds a broken link at line 6 of README.md.
      git("checkout", "-qb", "pr-branch");
      writeFileSync(join(repo, "README.md"), "# Project\n\nIntro.\n\n## Footer\nSee [missing](./nope.md).\n");
      git("add", "-A");
      git("commit", "-qm", "pr broken link");
      const prHead = git("rev-parse", "HEAD");

      // Main moves ahead by adding 5 lines at the top of README.md, shifting lines in a merge commit.
      git("checkout", "-q", "main");
      writeFileSync(join(repo, "README.md"), "# Project\n\nLine A\nLine B\nLine C\nLine D\nLine E\n\nIntro.\n\n## Footer\n");
      git("add", "-A");
      git("commit", "-qm", "main advance");
      const baseSha = git("rev-parse", "HEAD");

      // Synthetic merge commit like GitHub's refs/pull/<n>/merge (where the broken link sits at line 11).
      git("merge", "--no-ff", "-m", "synthetic merge", "pr-branch");

      const temp = join(repo, "runner-temp");
      const bin = join(temp, "bin");
      mkdirSync(bin, { recursive: true });
      const reviewPayloadFile = join(temp, "review-payload.json");
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
case "$*" in
  *"api graphql"*) echo '{"data":{"repository":{"pullRequest":{"headRefOid":"${prHead}","reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}' ;;
  *"check-runs"*) cat > /dev/null; echo '{"id":11,"html_url":"https://github.com/o/r/runs/11"}' ;;
  *"statuses/"*) cat > /dev/null; echo '{"id":22}' ;;
  *"pulls/7/reviews"*) cat > "${reviewPayloadFile}"; echo '{"id":33}' ;;
  *) echo '{}' ;;
esac
`,
        { mode: 0o755 },
      );

      const check = load(ROOT_ACTION).runs!.steps!.find((s) => s.id === "check")!;
      const run = spawnSync("bash", ["-c", check.run!], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_ACTION_PATH: ROOT,
          RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
          GITHUB_OUTPUT: join(temp, "output.txt"),
          GITHUB_REPOSITORY: "o/r",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_RUN_ID: "99",
          GH_TOKEN: "fake-token",
          CUSTOM_TOKEN: "false",
          REPO_DIR: ".",
          BASE: baseSha,
          PR_HEAD_SHA: prHead,
          PR_NUMBER: "7",
          MODE: "deterministic",
          EXCLUDE: "runner-temp\n",
          DOC_GLOBS: "",
          ASSET_PARITY: "",
          EVENT_BASE_SHA: baseSha,
          FAIL_ON: "never",
          COMMIT_STATUS: "auto",
          STATUS_CONTEXT: "goodhunch/docs-drift",
          CHECK_RUN: "auto",
          CHECK_NAME: "GoodHunch / docs-drift",
          INLINE_COMMENTS: "true",
          STICKY_COMMENT: "false",
        },
      });
      expect(run.status).toBe(0);
      const posted = JSON.parse(readFileSync(reviewPayloadFile, "utf8")) as {
        commit_id: string;
        comments: { path: string; line: number; side: string }[];
      };
      expect(posted.commit_id).toBe(prHead);
      // Must anchor on PR head line 6, NOT synthetic merge commit line 11.
      expect(posted.comments).toHaveLength(1);
      expect(posted.comments[0]).toMatchObject({ path: "README.md", line: 6, side: "RIGHT" });

      // F14: when PR_HEAD_SHA isn't in the checkout, suppress mismatched check-run annotations and inline reviews.
      const missingSha = "f".repeat(40);
      const checkRunPayloadFile = join(temp, "missing-head-check-run.json");
      const missingReviewFile = join(temp, "missing-head-review.json");
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
case "$*" in
  *"check-runs"*) cat > "${checkRunPayloadFile}"; echo '{"id":12,"html_url":"https://github.com/o/r/runs/12"}' ;;
  *"statuses/"*) cat > /dev/null; echo '{"id":23}' ;;
  *"pulls/7/reviews"*) cat > "${missingReviewFile}"; echo '{"id":34}' ;;
  *) echo '{}' ;;
esac
`,
        { mode: 0o755 },
      );
      const fallbackRun = spawnSync("bash", ["-c", check.run!], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_ACTION_PATH: ROOT,
          RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: join(temp, "fallback-summary.md"),
          GITHUB_OUTPUT: join(temp, "fallback-output.txt"),
          GITHUB_REPOSITORY: "o/r",
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_RUN_ID: "99",
          GH_TOKEN: "fake-token",
          CUSTOM_TOKEN: "false",
          REPO_DIR: ".",
          BASE: baseSha,
          PR_HEAD_SHA: missingSha,
          PR_NUMBER: "7",
          MODE: "deterministic",
          EXCLUDE: "runner-temp\n",
          DOC_GLOBS: "",
          ASSET_PARITY: "",
          EVENT_BASE_SHA: baseSha,
          FAIL_ON: "never",
          COMMIT_STATUS: "auto",
          STATUS_CONTEXT: "goodhunch/docs-drift",
          CHECK_RUN: "auto",
          CHECK_NAME: "GoodHunch / docs-drift",
          INLINE_COMMENTS: "true",
          STICKY_COMMENT: "false",
        },
      });
      expect(fallbackRun.status).toBe(0);
      const checkRunPosted = JSON.parse(readFileSync(checkRunPayloadFile, "utf8")) as {
        output: { summary: string; annotations: unknown[] };
      };
      expect(checkRunPosted.output.annotations).toEqual([]);
      expect(checkRunPosted.output.summary.length).toBeGreaterThan(0);
      expect(existsSync(missingReviewFile)).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("supply-chain action refuses pull_request_target and passes human PRs as not-gated", () => {
    const temp = mkdtempSync(join(tmpdir(), "goodhunch-sc-action-"));
    try {
      const step = load(join(ROOT, "actions", "supply-chain", "action.yml")).runs!.steps!.find((s) => s.id === "gate")!;
      const baseEnv = {
        ...process.env,
        GITHUB_ACTION_PATH: join(ROOT, "actions", "supply-chain"),
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
        GITHUB_OUTPUT: join(temp, "output.txt"),
        BASE_SHA: "a".repeat(40),
        HEAD_SHA: "b".repeat(40),
        PR_NUMBER: "5",
        BOT_LOGINS: "dependabot[bot],renovate[bot]",
      };
      const bad = spawnSync("bash", ["-c", step.run!], {
        encoding: "utf8",
        env: { ...baseEnv, EVENT_NAME: "pull_request_target", PR_AUTHOR: "dependabot[bot]" },
      });
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain("only runs on pull_request and pull_request_review");

      const human = spawnSync("bash", ["-c", step.run!], {
        encoding: "utf8",
        env: { ...baseEnv, EVENT_NAME: "pull_request", PR_AUTHOR: "octocat" },
      });
      expect(human.status).toBe(0);
      expect(readFileSync(join(temp, "output.txt"), "utf8")).toContain("decision=not-gated");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test("sec-triage action fails closed to escalate-deep-review when TYPESAFE_API_KEY is missing", () => {
    const repo = mkdtempSync(join(tmpdir(), "goodhunch-sec-action-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      writeFileSync(join(repo, "report.md"), "# Bug\n\nDetails.\n");
      git("add", "-A");
      git("commit", "-qm", "add report");
      const temp = join(repo, "runner-temp");
      mkdirSync(temp);
      const output = join(temp, "output.txt");
      const step = load(join(ROOT, "actions", "sec-triage", "action.yml")).runs!.steps!.find((s) => s.id === "triage")!;
      const run = spawnSync("bash", ["-c", step.run!], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          TYPESAFE_API_KEY: "",
          GITHUB_ACTION_PATH: join(ROOT, "actions", "sec-triage"),
          RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          REPO_DIR: ".",
          REPORT_PATH: "report.md",
          ISSUE_NUMBER: "",
          POST_COMMENT: "false",
          STEP_SUMMARY: "private",
          REPO_PRIVATE: "false",
          GH_TOKEN: "",
        },
      });
      expect(run.status).toBe(1);
      expect(readFileSync(output, "utf8")).toContain("lane=escalate-deep-review");
      const summary = readFileSync(join(temp, "summary.md"), "utf8");
      expect(summary).toContain("escalate-deep-review");
      expect(summary).toContain("stays on the runner");
      expect(summary).not.toContain("Details.");
      expect(run.stdout).not.toContain("TYPESAFE_API_KEY is not set");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
