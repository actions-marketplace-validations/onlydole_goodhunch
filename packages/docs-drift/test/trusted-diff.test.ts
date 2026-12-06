import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = join(import.meta.dir, "..", "..", "..", ".github", "scripts", "docs-drift-diff.sh");
const ACTION = join(import.meta.dir, "..", "..", "..", "actions", "docs-drift-deterministic", "action.yml");

async function runCheck(args: string[]): Promise<number> {
  const { main } = await import("../src/cli.ts");
  const silence = process.stderr.write;
  process.stderr.write = () => true;
  try {
    return await main(args);
  } finally {
    process.stderr.write = silence;
  }
}

function gitIn(root: string) {
  return (...a: string[]) =>
    execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8" }).trim();
}

function runHelper(args: string[]) {
  return spawnSync("bash", [HELPER, ...args], { encoding: "utf8" });
}

/** A base commit that documents `--fast`, and a PR head that drops it and marks the CLI binary. */
function hiddenFlagRemoval(root: string) {
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "cli.ts"), 'program.option("--fast");\nprogram.option("--keep");\n');
  writeFileSync(join(root, "README.md"), "Pass `--fast` to skip checks.\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(root, "src", "cli.ts"), 'program.option("--keep");\n');
  writeFileSync(join(root, ".gitattributes"), "src/cli.ts -diff\n");
  git("add", "-A");
  git("commit", "-qm", "drop --fast and hide it");
  const head = git("rev-parse", "HEAD");
  return { base, head };
}

function findingKinds(path: string): string[] {
  const report = JSON.parse(readFileSync(path, "utf8"));
  return report.deterministic.findings.map((f: { kind: string; doc: string }) => `${f.kind}:${f.doc}`);
}

describe("trusted docs-drift diff helper", () => {
  test("a PR-side .gitattributes can't hide a removed flag", async () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-attr-"));
    try {
      const { base, head } = hiddenFlagRemoval(root);

      // The PR's own attributes turn the CLI change into a binary stub when git trusts them.
      const naive = gitIn(root)("diff", "--no-ext-diff", "--no-textconv", `${base}...${head}`);
      expect(naive).toContain("Binary files");
      const naiveOut = join(root, "naive.json");
      await runCheck(["check", "--deterministic-only", "--repo", root, "--base", base, "--json", naiveOut]);
      expect(findingKinds(naiveOut)).not.toContain("removed-identifier-documented:README.md");

      // The helper reads attributes from the base commit, so the flag removal shows as text.
      const diffPath = join(root, "pr.diff");
      const result = runHelper([root, base, head, "", diffPath]);
      expect(result.status).toBe(0);
      const diff = readFileSync(diffPath, "utf8");
      expect(diff).not.toContain("Binary files");
      expect(diff).toContain('-program.option("--fast");');
      const out = join(root, "r.json");
      await runCheck(["check", "--deterministic-only", "--repo", root, "--diff", diffPath, "--json", out]);
      expect(findingKinds(out)).toContain("removed-identifier-documented:README.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps every literal exclude path out of rename detection", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-excludes-"));
    const git = gitIn(root);
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "legacy.ts"), 'program.option("--fast");\nprogram.option("--keep");\n');
      writeFileSync(join(root, "a[1].ts"), "export const one = 1;\n");
      writeFileSync(join(root, "README.md"), "Pass `--fast` to skip checks.\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      mkdirSync(join(root, "fixtures"));
      git("mv", "src/legacy.ts", "fixtures/legacy.ts");
      writeFileSync(join(root, "a[1].ts"), "export const one = 2;\n");
      git("add", "-A");
      git("commit", "-qm", "move and edit");
      const head = git("rev-parse", "HEAD");

      const diffPath = join(root, "pr.diff");
      const result = runHelper([root, base, head, "fixtures/", diffPath, "a[1].ts"]);
      expect(result.status).toBe(0);
      const diff = readFileSync(diffPath, "utf8");
      expect(diff).toContain("deleted file mode");
      expect(diff).toContain("src/legacy.ts");
      expect(diff).not.toContain("rename from");
      expect(diff).not.toContain("fixtures/legacy.ts");
      expect(diff).not.toContain("a[1].ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a ref that isn't a full SHA and a multiline exclude", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-args-"));
    try {
      const { base, head } = hiddenFlagRemoval(root);
      const out = join(root, "pr.diff");
      expect(runHelper([root, "HEAD~1", head, "", out]).status).toBe(1);
      expect(runHelper([root, base, "--output=/tmp/x", "", out]).status).toBe(1);
      expect(runHelper([root, base, head, "", out, "a\nb"]).status).toBe(1);
      expect(runHelper([root, base, head, ""]).status).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the deterministic action reports a flag removal that the PR marked binary", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-action-"));
    try {
      const { base } = hiddenFlagRemoval(root);
      const action = Bun.YAML.parse(readFileSync(ACTION, "utf8")) as { runs: { steps: { id?: string; run?: string }[] } };
      const script = action.runs.steps.find((s) => s.id === "check")?.run;
      expect(script).toBeDefined();
      const temp = join(root, "runner-temp");
      mkdirSync(temp);
      const summary = join(temp, "summary.md");
      const output = join(temp, "output.txt");
      const run = spawnSync("bash", ["-c", script!], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_ACTION_PATH: join(ACTION, ".."),
          RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_OUTPUT: output,
          REPO_DIR: ".",
          BASE: base,
          EXCLUDE: "runner-temp\n",
          FAIL_ON: "never",
        },
      });
      expect(run.status).toBe(0);
      expect(readFileSync(output, "utf8")).toContain("has_errors=");
      expect(findingKinds(join(temp, "docs-drift", "report.json"))).toContain("removed-identifier-documented:README.md");
      expect(readFileSync(join(temp, "docs-drift", "pr.diff"), "utf8")).not.toContain("Binary files");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A PR that drops the parity rule in one commit and leaves the copy stale in the next, so HEAD^1
  // of a plain head checkout is a commit the PR owns and holds no rules.
  function parityRepo(root: string, withManifest = true) {
    const git = gitIn(root);
    git("init", "-q", "-b", "main");
    mkdirSync(join(root, "demo"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "demo", "shot.png"), "capture v1\n");
    writeFileSync(join(root, "docs", "shot.png"), "capture v1\n");
    writeFileSync(join(root, "docs", "index.html"), '<!doctype html>\n<img src="shot.png" alt="Shot">\n');
    if (withManifest) writeFileSync(join(root, "parity.json"), JSON.stringify({ copies: [{ source: "demo/shot.png", target: "docs/shot.png" }] }));
    writeFileSync(join(root, "README.md"), "# Shots\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "pr");
    if (withManifest) {
      writeFileSync(join(root, "parity.json"), JSON.stringify({ copies: [] }));
      git("add", "-A");
      git("commit", "-qm", "drop the parity rule");
    }
    writeFileSync(join(root, "demo", "shot.png"), "capture v2\n");
    git("add", "-A");
    git("commit", "-qm", "update the capture and leave the copy stale");
    const prHead = git("rev-parse", "HEAD");
    return { git, base, prHead };
  }

  function runAction(root: string, env: Record<string, string>) {
    const action = Bun.YAML.parse(readFileSync(ACTION, "utf8")) as { runs: { steps: { id?: string; run?: string }[] } };
    const script = action.runs.steps.find((s) => s.id === "check")?.run;
    const temp = join(root, "runner-temp");
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp);
    const output = join(temp, "output.txt");
    const run = spawnSync("bash", ["-c", script!], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTION_PATH: join(ACTION, ".."),
        RUNNER_TEMP: temp,
        GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
        GITHUB_OUTPUT: output,
        REPO_DIR: ".",
        EXCLUDE: "runner-temp\n",
        ASSET_PARITY: "parity.json",
        DOC_GLOBS: "",
        EVENT_BASE_SHA: "",
        FAIL_ON: "error",
        ...env,
      },
    });
    const reportPath = join(temp, "docs-drift", "report.json");
    const report = run.status === 0 || run.status === 1 ? (JSON.parse(readFileSync(reportPath, "utf8")) as { assetParity?: unknown }) : null;
    return { status: run.status, stdout: run.stdout, report, kinds: report === null ? [] : findingKinds(reportPath) };
  }

  test("the deterministic action reads asset parity rules from the event's base SHA, not the PR", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-parity-"));
    try {
      const { base } = parityRepo(root);
      // A head checkout, where HEAD^1 is the PR commit that dropped the rule.
      const run = runAction(root, { BASE: "HEAD^1", EVENT_BASE_SHA: base });
      expect(run.status).toBe(1);
      expect(run.kinds).toContain("stale-copied-asset:docs/index.html");
      expect(run.report?.assetParity).toEqual({ status: "checked", rules: 1 });

      const traversal = runAction(root, { BASE: base, EVENT_BASE_SHA: base, ASSET_PARITY: "../parity.json", FAIL_ON: "never" });
      expect(traversal.status).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without an event base, the action never trusts HEAD^1, even on a merge commit", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-parity-merge-"));
    try {
      const { git } = parityRepo(root);
      // A plain head checkout has no trusted base, so parity is reported as not checked.
      const head = runAction(root, { BASE: "HEAD^1" });
      expect(head.status).toBe(0);
      expect(head.kinds).not.toContain("stale-copied-asset:docs/index.html");
      expect(head.report?.assetParity).toEqual({ status: "skipped", reason: "unverified-base" });
      expect(head.stdout).toContain("No trusted base commit to read the asset-parity manifest from");

      // A PR author can make HEAD a merge commit too, by merging the base into the PR branch.
      // HEAD^1 is then the PR commit that dropped the rule, so a merge commit proves nothing.
      git("checkout", "-q", "main");
      writeFileSync(join(root, "README.md"), "# Shots\n\nMore.\n");
      git("commit", "-qam", "unrelated change on main");
      git("checkout", "-q", "pr");
      git("merge", "-q", "--no-ff", "-m", "merge main into pr", "main");
      expect(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length).toBe(3);
      const authorMerge = runAction(root, { BASE: "HEAD^1" });
      expect(authorMerge.status).toBe(0);
      expect(authorMerge.report?.assetParity).toEqual({ status: "skipped", reason: "unverified-base" });

      // Even the merge commit actions/checkout makes is only trusted through the event's base SHA.
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-ff", "-m", "merge pr", "pr");
      const merged = runAction(root, { BASE: "HEAD^1" });
      expect(merged.status).toBe(0);
      expect(merged.report?.assetParity).toEqual({ status: "skipped", reason: "unverified-base" });
      const withEvent = runAction(root, { BASE: "HEAD^1", EVENT_BASE_SHA: git("rev-parse", "HEAD^1") });
      expect(withEvent.status).toBe(1);
      expect(withEvent.kinds).toContain("stale-copied-asset:docs/index.html");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a manifest missing from the trusted base is reported, not silently skipped", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-parity-missing-"));
    try {
      const { base } = parityRepo(root, false);
      const run = runAction(root, { BASE: base, EVENT_BASE_SHA: base, FAIL_ON: "never" });
      expect(run.status).toBe(0);
      expect(run.report?.assetParity).toEqual({ status: "skipped", reason: "missing-from-base" });
      expect(readFileSync(join(root, "runner-temp", "docs-drift", "report.md"), "utf8")).toContain("### Asset parity not checked");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the deterministic action builds its diff with the trusted helper", () => {
    const action = readFileSync(join(ACTION, "..", "check.sh"), "utf8");
    expect(action).toContain('"$tool/.github/scripts/docs-drift-diff.sh" "$checkout" "$base_sha" "$analysis_head"');
    expect(action).toContain('--diff "$out/pr.diff"');
    expect(action).not.toContain("--base=");
  });
});
