import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../src/cli.ts";
import { parseUnifiedDiff, type DiffFile } from "../src/diff.ts";
import { gitBlobSource, gitRevisionBinding, loadSnapshot } from "../src/structure.ts";

// Dozens of git calls per test take a while on a busy machine.
setDefaultTimeout(60_000);

const realGit = Bun.which("git")!;
const realPath = process.env.PATH;
const root = mkdtempSync(join(tmpdir(), "sc-batch-"));
const repo = join(root, "repo");
const log = join(root, "git.log");
const ZERO = "0".repeat(40);
const WF = ".github/workflows/ci.yml";
const workflow = (note: string) => `# ${note}\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`;
let base = "";
let head = "";
let files: DiffFile[] = [];

function git(...args: string[]): string {
  const r = spawnSync(realGit, ["-C", repo, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t.example", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Puts a `git` on PATH that logs each call's mode, filters batch replies, and can break the per-object calls. */
function useGit(filter = "cat", broken: "" | "blob" | "path" = ""): void {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/bash\necho "$3 $4" >> '${log}'\nif [ "$4" = --batch ] || [ "$4" = --batch-check ]; then '${realGit}' "$@" | ${filter}; exit "\${PIPESTATUS[1]}"; fi\nif [ '${broken}' = blob ] && [ "$4" = blob ]; then exit 128; fi\nif [ '${broken}' = path ] && [[ "$6" == *:* ]]; then exit 128; fi\nexec '${realGit}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${realPath}`;
  writeFileSync(log, "");
}
const calls = (mode: string) => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith(mode)).length;

const ids = (list: readonly DiffFile[]) => list.flatMap((f) => [f.oldBlob, f.newBlob]);
/** Every answer for every file, from lookups told what to expect or from today's one call per object. */
function answers(list: readonly DiffFile[], batched: boolean, revs: readonly [string, string] = [base, head]) {
  const bind = batched ? gitRevisionBinding(repo, ...revs, list) : gitRevisionBinding(repo, ...revs);
  const source = batched ? gitBlobSource(repo, ids(list)) : gitBlobSource(repo);
  return list.map((f) => ({ path: f.path, bound: bind(f), snapshot: loadSnapshot(f, source) }));
}

beforeAll(() => {
  mkdirSync(repo);
  git("init", "-q");
  const write = (path: string, text: string | Uint8Array) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const paths = ["package.json", "a b/c d.json", " lead.json", "co:lon.json", "new\nline.json", "tab\t.json", 'quo"te.json', "back\\slash.json", "caf\u00e9.json", "cafe\u0301-nfd.json", "-dash.json", "HEAD", "blob 12", "empty.json"];
  for (const p of paths) write(p, p === "empty.json" ? "" : `old ${p}\n`);
  write(WF, workflow("old"));
  write("gone.json", "gone\n");
  write("invalid.json", new Uint8Array([0xff, 0xfe, 0x0a]));
  symlinkSync("package.json", join(repo, "link.json"));
  git("add", "-A");
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  git("commit", "-q", "-m", "a");
  base = git("rev-parse", "HEAD");
  for (const p of paths) write(p, `new ${p}\n\n`);
  write(WF, workflow("new"));
  write("added.json", "added\n");
  write("invalid.json", new Uint8Array([0xff, 0xff, 0x0a]));
  rmSync(join(repo, "gone.json"));
  rmSync(join(repo, "link.json"));
  symlinkSync("added.json", join(repo, "link.json"));
  git("add", "-A");
  git("update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},sub`);
  git("commit", "-q", "-m", "b");
  head = git("rev-parse", "HEAD");
  files = parseUnifiedDiff(git("diff", "--full-index", "--no-renames", base, head));
});
afterEach(() => {
  process.env.PATH = realPath;
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("batched git lookups", () => {
  test("give the same answer as one call per object for every kind of path", () => {
    const byPath = new Map(files.map((f) => [f.path, f]));
    const file = byPath.get("package.json")!;
    const other = byPath.get("a b/c d.json")!;
    const forged: DiffFile[] = [
      { ...file, oldBlob: other.oldBlob },
      { ...file, newBlob: other.newBlob },
      { ...file, oldBlob: ZERO },
      { ...file, oldBlob: "3".repeat(40) },
      { ...file, oldBlob: file.oldBlob!.slice(0, 10) },
      { ...file, oldBlob: null },
      { ...file, path: "missing.json", oldPath: null },
      { ...file, path: "a b", oldPath: "a b" },
      { ...file, path: "./package.json", oldPath: "./package.json" },
      { ...file, path: "", oldPath: "" },
      { ...file, oldBlob: base, newBlob: git("rev-parse", `${head}^{tree}`) },
    ];
    const list = [...files, ...forged];
    const got = answers(list, true);
    expect(got).toEqual(answers(list, false));
    const ok = got.slice(0, files.length).filter((a) => a.bound === null && a.snapshot.ok).map((a) => a.path);
    expect(ok).toContain("new\nline.json");
    expect(ok).toContain("co:lon.json");
    expect(ok).toContain("empty.json");
    expect(ok).not.toContain("sub");
    expect(ok).not.toContain("invalid.json");
    // Every forged entry is refused except "./package.json", which git resolves to the real file.
    expect(got.slice(files.length).filter((a) => a.bound === null).map((a) => a.path)).toEqual(["./package.json"]);
    for (const revs of [["HEAD~1", "HEAD"], [base, "f".repeat(40)], [`${base}\n${base}`, head]] as const) {
      expect(answers([file, other], true, revs)).toEqual(answers([file, other], false, revs));
    }
  });

  test("ordinary files take a fixed number of git calls", () => {
    const plain = files.filter((f) => /^[\x20-\x7e]+$/.test(f.path) && !["sub", "added.json", "gone.json"].includes(f.path));
    expect(plain.length).toBeGreaterThan(8);
    useGit();
    expect(answers(plain, true).every((a) => a.bound === null)).toBe(true);
    expect([calls("rev-parse"), calls("cat-file --batch-check"), calls("cat-file --batch"), calls("cat-file blob")]).toEqual([2, 2, 3, 0]);
  });

  test.each([
    ["cut short", "head -c 150"],
    ["empty", "head -c 0"],
    ["with an extra line", "(cat; echo extra)"],
    ["in another order", "sort -r"],
    ["with another size", "sed -E 's/ blob ([0-9]+)$/ blob 1\\1/'"],
    ["from a failing git", "(cat; exit 3)"],
  ])("a batch reply %s falls back to one call per object", (_name, filter) => {
    const some = files.filter((f) => ["package.json", "co:lon.json", "a b/c d.json"].includes(f.path));
    useGit(filter);
    const got = answers(some, true);
    expect(got.map((a) => [a.bound, a.snapshot.ok])).toEqual([[null, true], [null, true], [null, true]]);
    process.env.PATH = realPath;
    expect(got).toEqual(answers(some, false));
    expect(calls("cat-file blob")).toBeGreaterThan(0);
  });

  test("a batch reply with changed contents fails the hash check", () => {
    useGit("LC_ALL=C sed 's/^new package/bad package/'");
    const file = files.find((f) => f.path === "package.json")!;
    expect(loadSnapshot(file, gitBlobSource(repo, ids(files)))).toEqual({ ok: false, reason: `blob ${file.newBlob} does not hash to its id` });
  });

  test("a blob over the size cap is still refused, and doesn't stop the others", () => {
    const big = join(root, "big");
    writeFileSync(big, new Uint8Array(33 * 1024 * 1024).fill(0x61));
    const hash = git("hash-object", "-w", big);
    const file = files.find((f) => f.path === "package.json")!;
    const list = [{ ...file, oldBlob: hash }, file];
    useGit();
    const got = answers(list, true).map((a) => a.snapshot);
    expect(got[0]).toEqual({ ok: false, reason: `blob ${hash} is not available from git ${repo}` });
    expect(got[1]!.ok).toBe(true);
    expect(got).toEqual(answers(list, false).map((a) => a.snapshot));
  });

  /** Gate exit code and rules for a workflow comment change, which clears when its blobs are verified. */
  async function gate(): Promise<{ code: number; decision: string; rules: string[] }> {
    const diff = join(root, "pr.diff");
    const out = join(root, "out.json");
    writeFileSync(diff, `${git("diff", "--full-index", base, head, "--", WF)}\n`);
    const args = ["gate", "--diff", diff, "--repo", repo, "--base-rev", base, "--head-rev", head, "--stub", "--json", out];
    const code = await main(args, { stdout: () => {}, stderr: () => {}, stdin: () => "", env: {} } as never);
    const report = JSON.parse(readFileSync(out, "utf8")) as { decision: string; deterministic: { findings: { rule: string }[] } };
    return { code, decision: report.decision, rules: report.deterministic.findings.map((f) => f.rule) };
  }
  const CLEAR = { code: 0, decision: "auto-merge-safe", rules: [] };
  const TO_A_PERSON = { code: 1, decision: "human-review", rules: ["SC021"] };

  test("the gate command batches a pull request's blobs", async () => {
    useGit();
    expect(await gate()).toEqual(CLEAR);
    expect([calls("rev-parse"), calls("cat-file blob")]).toEqual([2, 0]);
    expect(calls("cat-file --batch")).toBe(3);
  });

  test.each([
    ["failed", "(cat; exit 3)"],
    ["short", "head -c 60"],
    ["malformed", "sed 's/ blob / blbo /'"],
  ])("a %s batch reply clears a pull request only if the per-object calls verify it", async (_name, filter) => {
    useGit(filter);
    expect(await gate()).toEqual(CLEAR);
    expect(calls("cat-file blob")).toBe(2);
    useGit(filter, "blob");
    expect(await gate()).toEqual(TO_A_PERSON);
    useGit(filter, "path");
    expect(await gate()).toEqual(TO_A_PERSON);
  });

  test("well-formed batch replies with the wrong bytes send the pull request to a person", async () => {
    useGit("sed 's/^on: push$/on: pull/'");
    expect(await gate()).toEqual(TO_A_PERSON);
  });
});
