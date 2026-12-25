import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { main } from "../src/cli.ts";
import { DOWNLOAD_LIMITS, type DownloadLimits } from "../src/npm-download.ts";

const root = mkdtempSync(join(tmpdir(), "sc-npm-download-"));
const oldPath = process.env.PATH;
const packed: Record<string, string> = {};

const FAKE_NPM = `#!/bin/bash
echo "$$ timeout=\${npm_config_fetch_timeout-unset} $*" >> "$FAKE_NPM_DIR/calls"
if [ "$1" = config ]; then cat "$FAKE_NPM_DIR/config" 2>/dev/null; exit 0; fi
dest="$5"; spec="$6"; name="\${spec%@*}"
case "$name" in
  stalls) exec sleep 30 ;;
  drops-once) if mkdir "$FAKE_NPM_DIR/dropped-$spec" 2>/dev/null; then echo "npm error code ECONNRESET" >&2; exit 1; fi ;;
  drops) echo "npm error code ECONNRESET" >&2; exit 1 ;;
  missing) echo "npm error code E404" >&2; exit 1 ;;
  truncated) head -c 100 "$FAKE_NPM_DIR/$spec.tgz" > "$dest/$name.tgz"; exit 0 ;;
  silent) exit 0 ;;
esac
cp "$FAKE_NPM_DIR/$spec.tgz" "$dest/"
`;

beforeAll(() => {
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "npm"), FAKE_NPM);
  chmodSync(join(root, "bin", "npm"), 0o755);
  process.env.PATH = `${join(root, "bin")}:${oldPath}`;
  for (const name of ["healthy", "stalls", "drops-once", "drops", "missing", "truncated", "silent"]) {
    for (const version of ["1.0.0", "1.0.1"]) {
      const base = join(root, "src", `${name}-${version}`);
      mkdirSync(join(base, "package"), { recursive: true });
      writeFileSync(join(base, "package", "package.json"), `${JSON.stringify({ name, version })}\n`);
      const tgz = join(root, `${name}@${version}.tgz`);
      expect(spawnSync("tar", ["-czf", tgz, "-C", base, "package"]).status).toBe(0);
      packed[`${name}@${version}`] = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
    }
  }
});

afterAll(() => {
  process.env.PATH = oldPath;
  delete process.env.FAKE_NPM_DIR;
  rmSync(root, { recursive: true, force: true });
});

// Whole lockfiles, so nothing but the download can send the bump to a person.
function lockfileDiff(dir: string, names: readonly string[]): string {
  for (const [side, version] of [["a", "1.0.0"], ["b", "1.0.1"]] as const) {
    mkdirSync(join(dir, "tree", side), { recursive: true });
    const range = Object.fromEntries(names.map((name) => [name, "^1.0.0"]));
    const packages: Record<string, unknown> = { "": { name: "app", version: "1.0.0", dependencies: range } };
    for (const name of names) {
      const resolved = `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
      packages[`node_modules/${name}`] = { version, resolved, integrity: packed[`${name}@${version}`] };
    }
    const lock = { name: "app", version: "1.0.0", lockfileVersion: 3, requires: true, packages };
    writeFileSync(join(dir, "tree", side, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  }
  const args = ["diff", "--no-index", "--full-index", "--no-prefix", "a/package-lock.json", "b/package-lock.json"];
  return spawnSync("git", args, { cwd: join(dir, "tree"), encoding: "utf8" }).stdout;
}

async function diffBumps(names: readonly string[], limits: Partial<DownloadLimits> = {}, options: { config?: string; concurrency?: number } = {}) {
  const dir = mkdtempSync(join(root, "run-"));
  for (const spec of Object.keys(packed)) writeFileSync(join(dir, `${spec}.tgz`), readFileSync(join(root, `${spec}.tgz`)));
  if (options.config !== undefined) writeFileSync(join(dir, "config"), options.config);
  process.env.FAKE_NPM_DIR = dir;
  const file = (name: string) => join(dir, name);
  writeFileSync(file("pr.diff"), lockfileDiff(dir, names));
  const exit = await main(
    ["diff-bumps", "--diff", file("pr.diff"), "--out", file("out"), "--evidence", file("evidence"), "--gaps", file("gaps"), "--concurrency", String(options.concurrency ?? 6)],
    { stdout: () => {}, stderr: () => {}, env: {}, stdin: () => "", downloadLimits: { ...DOWNLOAD_LIMITS, ...limits } },
  );
  const gate = async (gaps: readonly string[]) => {
    const args = ["gate", "--stub", "--diff", file("pr.diff"), "--package-diff", file("out"), "--evidence", file("evidence"), "--tree", file("tree"), "--json", file("report")];
    const code = await main([...args, ...gaps.map((gap) => `--incomplete=${gap}`)], { stdout: () => {}, stderr: () => {}, env: {}, stdin: () => "" });
    const report = JSON.parse(readFileSync(file("report"), "utf8"));
    return { code, decision: report.decision as string, reasons: report.reasons as string[] };
  };
  const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8").split("\n").filter(Boolean) : []);
  const calls = read("calls");
  return {
    exit,
    gate,
    gaps: read("gaps"),
    diff: read("out").join("\n"),
    evidence: read("evidence").map((line) => JSON.parse(line).name as string),
    calls,
    packs: (name: string) => calls.filter((c) => c.includes(` pack `) && c.includes(` ${name}@`)).length,
  };
}

async function expectPerson(run: Awaited<ReturnType<typeof diffBumps>>, gap: string) {
  expect({ exit: run.exit, gaps: run.gaps, diff: run.diff, evidence: run.evidence }).toEqual({ exit: 0, gaps: [gap], diff: "", evidence: [] });
  const { code, decision, reasons } = await run.gate(run.gaps);
  expect([gap, code, decision]).toEqual([gap, 1, "human-review"]);
  expect(reasons).toContain(`input:incomplete:${gap}`);
  // Even a lost gap list can't clear the bump, because its evidence record is missing too.
  expect((await run.gate([])).decision).toBe("human-review");
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("diff-bumps download limits", () => {
  test("a stalled download is killed, recorded as a gap, and leaves the other bump verified", async () => {
    const run = await diffBumps(["stalls", "healthy"], { tarballMs: 1500 });
    expect(run.exit).toBe(0);
    expect(run.gaps).toEqual(["npm-pack:stalls@1.0.1"]);
    expect(run.evidence).toEqual(["healthy"]);
    expect(run.packs("stalls")).toBe(2);
    const pids = run.calls.filter((c) => c.includes(" stalls@")).map((c) => Number(c.split(" ")[0]));
    expect(pids.filter(alive)).toEqual([]);
  });

  test("an expired command deadline gaps every bump it cut off and starts no more downloads", async () => {
    const run = await diffBumps(["stalls", "healthy"], { commandMs: 1500 }, { concurrency: 1 });
    expect(run.exit).toBe(0);
    expect(run.gaps).toEqual(["npm-pack:stalls@1.0.1", "npm-pack:healthy@1.0.1"]);
    expect(run.evidence).toEqual([]);
    expect(run.packs("healthy")).toBe(0);
  });

  test("a tarball dropped mid-body is tried once more, and a missing one is not", async () => {
    const run = await diffBumps(["drops-once", "drops", "missing"]);
    expect(run.gaps).toEqual(["npm-pack:drops@1.0.1", "npm-pack:missing@1.0.1"]);
    expect(run.evidence).toEqual(["drops-once"]);
    expect([run.packs("drops-once"), run.packs("drops"), run.packs("missing")]).toEqual([4, 4, 2]);
  });

  test("a healthy bump clears the gate, and one npm could not deliver always goes to a person", async () => {
    const healthy = await diffBumps(["healthy"]);
    expect(await healthy.gate(healthy.gaps)).toMatchObject({ code: 0, decision: "auto-merge-safe" });
    for (const [name, gap] of [["stalls", "npm-pack"], ["drops", "npm-pack"], ["missing", "npm-pack"], ["silent", "npm-pack"], ["truncated", "integrity"]] as const) {
      await expectPerson(await diffBumps([name], { tarballMs: 1500 }), `${gap}:${name}@1.0.1`);
    }
  }, 30_000);

  test("sets npm's fetch timeout only when no npmrc or environment variable did", async () => {
    const timeouts = (calls: readonly string[]) => new Set(calls.filter((c) => c.includes(" pack ")).map((c) => c.split(" ")[1]));
    expect(timeouts((await diffBumps(["healthy"])).calls)).toEqual(new Set(["timeout=60000"]));
    const configured = await diffBumps(["healthy"], {}, { config: '; "user" config from /home/x/.npmrc\n\nfetch-timeout = 5000\n' });
    expect(timeouts(configured.calls)).toEqual(new Set(["timeout=unset"]));
    expect(configured.calls.filter((c) => c.includes(" config ls")).length).toBe(1);
  });
});
