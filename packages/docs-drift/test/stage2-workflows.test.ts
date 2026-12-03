import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { addSymlinks, snapshotFromRecord } from "../src/repo.ts";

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
          `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsLog}"\nmkdir -p "$RUNNER_TEMP/docs-drift"\necho report > "$RUNNER_TEMP/docs-drift/report.md"\necho summary > "$RUNNER_TEMP/docs-drift/summary.md"\n`,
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
            FAIL_ON: "never",
            HEAD_SHA: "a".repeat(40),
            NUMBER: "7",
            STAGE1_RUN_ID: "1",
            GITHUB_RUN_ID: "2",
            GITHUB_REPOSITORY: "owner/repo",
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

  test("the check reports each listed symlink that could be a doc as skipped, and the run is neutral", async () => {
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

    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Runs the check against a repo with one real doc and the given symlink list. */
  async function checkWithSymlinks(list: string, extra: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "docs-drift-symlinks-"));
    try {
      const repo = join(dir, "repo");
      mkdirSync(join(repo, "content"), { recursive: true });
      writeFileSync(join(repo, "content", "real.md"), "# Real\n");
      writeFileSync(join(dir, "pr.diff"), "");
      writeFileSync(join(dir, "symlinks.list"), list);
      const run = await quietMain([
        "check",
        "--deterministic-only",
        "--repo",
        repo,
        "--diff",
        join(dir, "pr.diff"),
        "--symlinks",
        join(dir, "symlinks.list"),
        "--json",
        join(dir, "report.json"),
        "--check-run",
        join(dir, "check-run.json"),
        ...extra,
      ]);
      const read = (name: string) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), "utf8")) : null);
      return { ...run, report: read("report.json"), conclusion: read("check-run.json")?.conclusion as string | undefined };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a valid POSIX name with a colon is a symlink path, never a usage error", async () => {
    const run = await checkWithSymlinks("a:guide-link\0c:/docs/guide.md\0docs/guide.html\0");
    expect(run.code).toBe(0);
    expect(run.report.deterministic.skippedDocs).toEqual([
      { path: "a:guide-link", reason: "symlink" },
      { path: "c:/docs/guide.md", reason: "symlink" },
      { path: "docs/guide.html", reason: "symlink" },
    ]);
    expect(run.conclusion).toBe("neutral");
  });

  test("an invalid symlink entry is logged escaped, counts as skipped, and the check still runs", async () => {
    const run = await checkWithSymlinks("../outside.html\0/etc/docs/x.md\0docs/../x.md\0docs/guide.html\0");
    expect(run.code).toBe(0);
    expect(run.stderr).toContain('--symlinks entry "../outside.html" is absolute or has a .. segment');
    expect(run.stderr).toContain('--symlinks entry "/etc/docs/x.md" is absolute or has a .. segment');
    expect(run.stderr).toContain('--symlinks entry "docs/../x.md" is absolute or has a .. segment');
    expect(run.report.deterministic.skippedDocs).toEqual([
      { path: "../outside.html", reason: "invalid-symlink-entry" },
      { path: "/etc/docs/x.md", reason: "invalid-symlink-entry" },
      { path: "docs/../x.md", reason: "invalid-symlink-entry" },
      { path: "docs/guide.html", reason: "symlink" },
    ]);
    expect(run.conclusion).toBe("neutral");
  });

  test("a list of only invalid entries still makes the run neutral", async () => {
    const run = await checkWithSymlinks("../docs\0/abs/site\0");
    expect(run.code).toBe(0);
    expect(run.report.deterministic.skippedDocs.map((d: { reason: string }) => d.reason)).toEqual(["invalid-symlink-entry", "invalid-symlink-entry"]);
    expect(run.conclusion).toBe("neutral");
  });

  test("an invalid entry's log line escapes control characters and workflow command markers", async () => {
    const run = await checkWithSymlinks("../x\n::error::y##[group]\0");
    expect(run.stderr).toContain(String.raw`"../x\n`);
    expect(run.stderr).not.toContain("::error::");
    expect(run.stderr).not.toContain("##[group]");
    expect(run.conclusion).toBe("neutral");
  });

  test("a symlink without a known code, config, or image extension is a skipped doc, so the check goes neutral", async () => {
    const links = ["docs", "Docs", "documentation", "site", "./website", ".github", "testdata/docs", "guide.MD", "a/page.htm", "notes.markdown", "guides.v2", "docs.d", "notes.txt", "site/pages/x.ts"];
    for (const link of links) {
      const run = await checkWithSymlinks(`${link}\0`, ["--doc-glob", "site/pages/**/*.ts"]);
      expect(run.code).toBe(0);
      expect(run.report.deterministic.skippedDocs).toEqual([{ path: link, reason: "symlink" }]);
      expect(run.conclusion).toBe("neutral");
    }
  });

  test("a symlink with a known code, config, or image extension doesn't make the check neutral", async () => {
    for (const link of ["src/link.ts", "docs/img/logo.png", "bin/tool.sh", "config/app.json", "Cargo.LOCK"]) {
      const run = await checkWithSymlinks(`${link}\0`);
      expect(run.code).toBe(0);
      expect(run.report.deterministic.skippedDocs).toEqual([]);
      expect(run.conclusion).toBe("success");
    }
  });

  test("--exclude drops a listed symlink", async () => {
    const run = await checkWithSymlinks("vendor/docs\0docs\0", ["--exclude", "vendor"]);
    expect(run.report.deterministic.skippedDocs).toEqual([{ path: "docs", reason: "symlink" }]);
    expect(run.conclusion).toBe("neutral");
    const excluded = await checkWithSymlinks("vendor/docs\0", ["--exclude", "vendor"]);
    expect(excluded.report.deterministic.skippedDocs).toEqual([]);
    expect(excluded.conclusion).toBe("success");
  });

  test("thousands of symlinks are classified in linear time", () => {
    // 8,000 site configs and 8,000 links. Comparing every link with every site root took seconds.
    const links = Array.from({ length: 8000 }, (_, i) => `d${i}/link`);
    const record: Record<string, string> = {};
    for (let i = 0; i < 8000; i++) record[`s${i}/mkdocs.yml`] = "site_name: x\n";
    const repo = addSymlinks(snapshotFromRecord(record), links);
    const started = performance.now();
    const analysis = analyzeDeterministic("", repo);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(analysis.skippedDocs.filter((d) => d.reason === "symlink")).toHaveLength(8000);
  });
});

describe("docs-drift-jev.yml publishes only with the parity rules jev used", () => {
  const REPO = "owner/repo";
  const NUMBER = "7";
  const PARITY = ".github/docs-drift-asset-parity.json";

  function publish(analyzedParity: (manifestSha: string) => string, extra: { reportDir?: string; visibility?: string } = {}) {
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
      if (extra.reportDir !== undefined) execFileSync("cp", ["-R", `${extra.reportDir}/.`, join(temp, "docs-drift")]);
      else writeFileSync(join(temp, "docs-drift", "check-run.json"), JSON.stringify({ conclusion: "success", output: { title: "t", summary: "s" } }));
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
  *"/git/blobs"*|*"/git/trees"*|*"/git/commits"*|*"/git/refs"*) cat > /dev/null; echo '{"sha":"${"c".repeat(40)}"}' ;;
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
          RUN_ID: "555",
          STAGE1_RUN_ID: "554",
          VISIBILITY: extra.visibility ?? "",
          FALLBACK_URL: "",
          STICKY: "true",
        },
      });
      const log = readFileSync(calls, "utf8");
      const posted = log.includes("check-runs");
      const payloadPath = join(temp, "check-run-payload.json");
      const payload = existsSync(payloadPath) ? (JSON.parse(readFileSync(payloadPath, "utf8")) as { name: string; head_sha: string; output: { summary: string } }) : null;
      const comment = existsSync(join(temp, "publish", "comment", "comment.md")) ? readFileSync(join(temp, "publish", "comment", "comment.md"), "utf8") : null;
      return { status: run.status, stdout: run.stdout, stderr: run.stderr, posted, payload, log, comment, head };
    });
  }

  test("publishes when the base tip still holds the analyzed manifest", () => {
    const run = publish((sha) => sha);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.posted).toBe(true);
  });

  test("on a public repo, hosts the screenshots on the run ref and posts the rich check run", async () => {
    const reportDir = mkdtempSync(join(tmpdir(), "docs-drift-report-"));
    try {
      const cases = join(ROOT, "packages", "docs-drift", "fixtures", "cases", "lantern-settings-label");
      const { code } = await quietMain([
        "check", "--stub", "--repo", join(cases, "repo"), "--diff", join(cases, "pr.diff"), "--fresh", join(cases, "fresh"),
        "--json", join(reportDir, "report.json"), "--check-run", join(reportDir, "check-run.json"), "--overlays", join(reportDir, "overlays"), "--png",
      ]);
      expect(code).toBe(0);
      const run = publish((sha) => sha, { reportDir, visibility: "public" });
      expect(run.status).toBe(0);
      expect(run.log).toContain("--method POST repos/owner/repo/git/refs");
      expect(run.payload!.name).toBe("docs-drift / jev");
      expect(run.payload!.head_sha).toBe(run.head);
      const summary = run.payload!.output.summary;
      expect(summary).toStartWith(`<!-- goodhunch:docs-drift:v1 pr=owner/repo#7 head=${run.head} `);
      expect(summary).toContain(`<img src="https://raw.githubusercontent.com/owner/repo/${"c".repeat(40)}/`);
      expect(summary).toContain("https://github.com/owner/repo/actions/runs/554#artifacts");
      expect(run.comment).toContain("goodhunch:docs-drift:v1 pr=owner/repo#7");
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("on a private repo, pushes no ref and still posts the rich check run", async () => {
    const reportDir = mkdtempSync(join(tmpdir(), "docs-drift-report-"));
    try {
      const cases = join(ROOT, "packages", "docs-drift", "fixtures", "cases", "lantern-settings-label");
      await quietMain([
        "check", "--stub", "--repo", join(cases, "repo"), "--diff", join(cases, "pr.diff"), "--fresh", join(cases, "fresh"),
        "--json", join(reportDir, "report.json"), "--check-run", join(reportDir, "check-run.json"), "--overlays", join(reportDir, "overlays"), "--png",
      ]);
      const run = publish((sha) => sha, { reportDir, visibility: "private" });
      expect(run.status).toBe(0);
      expect(run.log).not.toMatch(/git\/(blobs|trees|commits|refs)/);
      expect(run.payload!.output.summary).toContain("## docs-drift found");
      expect(run.payload!.output.summary).not.toContain("raw.githubusercontent.com");
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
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
