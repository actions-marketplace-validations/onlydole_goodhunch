import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const STAGE2 = ["docs-drift-jev.yml", "reusable-docs-drift-jev.yml"] as const;

interface Step {
  name?: string;
  run?: string;
}

function stepScript(file: string, job: string, name: string): string {
  const doc = Bun.YAML.parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  const run = doc.jobs[job]?.steps.find((s) => s.name === name)?.run;
  if (!run) throw new Error(`${file}: no run script for ${job} / ${name}`);
  return run;
}

function withTmp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "docs-drift-stage2-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function gitIn(root: string) {
  return (...a: string[]) =>
    execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8" }).trim();
}

function nulList(path: string): string[] {
  return readFileSync(path, "utf8").split("\0").filter((p) => p !== "");
}

async function quietMain(argv: string[]): Promise<{ code: number; stderr: string }> {
  const errors: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    errors.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await main(argv), stderr: errors.join("") };
  } finally {
    process.stderr.write = original;
  }
}

describe("stage 2 reports symlinked docs it leaves out of the bundle", () => {
  for (const file of STAGE2) {
    test(`${file} lists dropped symlinks by path, never by target`, () => {
      withTmp((dir) => {
        const pr = join(dir, "pr");
        mkdirSync(join(pr, "docs"), { recursive: true });
        const git = gitIn(pr);
        git("init", "-q", "-b", "main");
        writeFileSync(join(pr, "docs", "real.html"), "<p>real</p>\n");
        symlinkSync("/etc/hosts", join(pr, "docs", "guide.html"));
        git("add", "-A");
        git("commit", "-qm", "add a symlinked doc");

        const script = stepScript(file, "prepare", "Build the diff and the file bundle");
        const loop = /^git -C pr ls-tree[\s\S]*?^done .*$/m.exec(script)?.[0];
        expect(loop).toBeDefined();
        const temp = join(dir, "runner-temp");
        const run = spawnSync("bash", ["-eo", "pipefail", "-c", `bundle="$RUNNER_TEMP/bundle"\nmkdir -p "$bundle"\n${loop}`], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, RUNNER_TEMP: temp },
        });
        expect(run.stderr).toBe("");
        expect(nulList(join(temp, "files.list"))).toEqual(["docs/real.html"]);
        const symlinks = join(temp, "bundle", "symlinks.list");
        expect(existsSync(symlinks)).toBe(true);
        expect(nulList(symlinks)).toEqual(["docs/guide.html"]);
        expect(readFileSync(symlinks, "utf8")).not.toContain("/etc/hosts");
      });
    });

    test(`${file} passes the symlink list to the check`, () => {
      withTmp((dir) => {
        const temp = join(dir, "runner-temp");
        const bundle = join(temp, "bundle");
        mkdirSync(bundle, { recursive: true });
        writeFileSync(join(bundle, "symlinks.list"), "docs/guide.html\0");
        const bin = join(dir, "bin");
        mkdirSync(bin);
        const argsLog = join(dir, "args.txt");
        writeFileSync(
          join(bin, "bun"),
          `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsLog}"\nmkdir -p "$RUNNER_TEMP/docs-drift"\necho report > "$RUNNER_TEMP/docs-drift/report.md"\n`,
        );
        chmodSync(join(bin, "bun"), 0o755);
        const script = stepScript(file, "jev", "Run Jev checks");
        const run = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: temp,
            GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
            DOCS_DRIFT_EXCLUDE: "",
            DOCS_DRIFT_DOC_GLOBS: "",
            DOCS_DRIFT_ASSET_PARITY: "",
            MAX_CANDIDATES: "25",
            LOW: "",
            HIGH: "",
          },
        });
        expect(run.status).toBe(0);
        const args = readFileSync(argsLog, "utf8").split("\n");
        const at = args.indexOf("--symlinks");
        expect(at).toBeGreaterThan(-1);
        expect(args[at + 1]).toBe(join(bundle, "symlinks.list"));
      });
    });
  }

  test("the check reports listed symlinks under doc paths as skipped, and the run is neutral", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-drift-symlinks-"));
    try {
      const repo = join(dir, "repo");
      mkdirSync(join(repo, "docs"), { recursive: true });
      writeFileSync(join(repo, "docs", "real.html"), "<p>real</p>\n");
      writeFileSync(join(dir, "pr.diff"), "");
      writeFileSync(join(dir, "symlinks.list"), "docs/guide.html\0src/link.ts\0");
      const out = (name: string) => join(dir, name);
      const { code } = await quietMain([
        "check",
        "--deterministic-only",
        "--repo",
        repo,
        "--diff",
        out("pr.diff"),
        "--symlinks",
        out("symlinks.list"),
        "--json",
        out("report.json"),
        "--check-run",
        out("check-run.json"),
      ]);
      expect(code).toBe(0);
      const report = JSON.parse(readFileSync(out("report.json"), "utf8"));
      expect(report.deterministic.skippedDocs).toEqual([{ path: "docs/guide.html", reason: "symlink" }]);
      expect(JSON.parse(readFileSync(out("check-run.json"), "utf8")).conclusion).toBe("neutral");

      writeFileSync(out("bad.list"), "../outside.html\0");
      const bad = await quietMain(["check", "--deterministic-only", "--repo", repo, "--diff", out("pr.diff"), "--symlinks", out("bad.list")]);
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("--symlinks");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("docs-drift-jev.yml publishes only with the parity rules jev used", () => {
  const REPO = "owner/repo";
  const NUMBER = "7";
  const PARITY = ".github/docs-drift-asset-parity.json";

  function publish(analyzedParity: (manifestSha: string) => string) {
    return withTmp((dir) => {
      const pr = join(dir, "pr");
      mkdirSync(join(pr, ".github"), { recursive: true });
      mkdirSync(join(pr, "docs"));
      const git = gitIn(pr);
      git("init", "-q", "-b", "main");
      const manifest = JSON.stringify({ copies: [{ source: "demo/a.png", target: "docs/a.png" }] });
      writeFileSync(join(pr, PARITY), manifest);
      writeFileSync(join(pr, "docs", "guide.md"), "# Guide\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const tip = git("rev-parse", "HEAD");
      git("checkout", "-qb", "pr");
      writeFileSync(join(pr, "docs", "guide.md"), "# Guide\n\nMore.\n");
      git("commit", "-qam", "edit the guide");
      const head = git("rev-parse", "HEAD");
      symlinkSync(ROOT, join(dir, "tool"));

      const temp = join(dir, "runner-temp");
      mkdirSync(join(temp, "docs-drift"), { recursive: true });
      writeFileSync(join(temp, "docs-drift", "check-run.json"), JSON.stringify({ conclusion: "success", output: { title: "t", summary: "s" } }));
      const analyzedDiff = join(dir, "analyzed.diff");
      execFileSync(join(ROOT, ".github", "scripts", "docs-drift-diff.sh"), ["pr", tip, head, "packages/docs-drift/fixtures", analyzedDiff], { cwd: dir });
      const sha = (path: string) => execFileSync("shasum", ["-a", "256", path], { encoding: "utf8" }).split(" ")[0]!;

      const bin = join(dir, "bin");
      mkdirSync(bin);
      const calls = join(dir, "calls.log");
      writeFileSync(
        join(bin, "gh"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
args="$*"
case "$args" in
  *"--method POST"*) echo "https://github.com/${REPO}/runs/1" ;;
  *"--paginate"*) echo '[[{"number":${NUMBER},"head":{"sha":"${head}"}}]]' ;;
  *"repos/${REPO}/pulls/${NUMBER}"*) echo "open false ${head} main" ;;
  *"repos/${REPO}/git/ref/heads/main"*) echo "${tip}" ;;
  *) echo "unexpected gh $args" >&2; exit 2 ;;
esac
`,
      );
      chmodSync(join(bin, "gh"), 0o755);
      const script = stepScript("docs-drift-jev.yml", "publish", "Confirm the diff is unchanged and publish");
      const run = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: temp,
          GH_TOKEN: "x",
          REPO,
          HEAD_SHA: head,
          NUMBER,
          BASE_REF: "main",
          ANALYZED: sha(analyzedDiff),
          ANALYZED_PARITY: analyzedParity(sha(join(pr, PARITY))),
          DOCS_DRIFT_EXCLUDE: "packages/docs-drift/fixtures",
        },
      });
      const posted = readFileSync(calls, "utf8").includes("--method POST");
      return { status: run.status, stdout: run.stdout, stderr: run.stderr, posted };
    });
  }

  test("publishes when the base tip still holds the analyzed manifest", () => {
    const run = publish((sha) => sha);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.posted).toBe(true);
  });

  test("skips publishing when the manifest changed or prepare saw none", () => {
    for (const analyzed of ["0".repeat(64), "none", ""]) {
      const run = publish(() => analyzed);
      expect(run.status).toBe(0);
      expect(run.posted).toBe(false);
      expect(run.stdout).toContain("asset parity manifest");
    }
  });
});
