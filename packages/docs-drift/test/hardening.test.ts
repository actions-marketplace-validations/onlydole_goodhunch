import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { runDocsDrift } from "../src/pipeline.ts";
import { encodePng, MAX_PNG_PIXELS, validatePng } from "../src/png.ts";
import { loadRepoSnapshot, snapshotFromRecord } from "../src/repo.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { CHECK_RUN_MAX_ANNOTATIONS, renderCheckRun } from "../src/report.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { CASES } from "./helpers.ts";

function patchUint32(bytes: Uint8Array, offset: number, value: number) {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, value);
}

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

describe("untrusted checkout hardening", () => {
  test("loadRepoSnapshot never lists or reads symlinked files or directories", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-symlink-"));
    const outside = mkdtempSync(join(tmpdir(), "docs-drift-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "TYPESAFE_API_KEY=should-never-be-read\n");
      mkdirSync(join(outside, "dir"));
      writeFileSync(join(outside, "dir", "inner.md"), "TYPESAFE_API_KEY\n");
      writeFileSync(join(root, "README.md"), "# Real\n");
      symlinkSync(join(outside, "secret.txt"), join(root, "AGENTS.md"));
      symlinkSync(join(outside, "dir"), join(root, "docs"));
      const repo = loadRepoSnapshot(root);
      expect(repo.listFiles()).toEqual(["README.md"]);
      expect(repo.readText("AGENTS.md")).toBeUndefined();
      expect(repo.readBytes("docs/inner.md")).toBeUndefined();
      expect(repo.exists("docs")).toBe(false);
      const diff = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", '-const k = process.env.TYPESAFE_API_KEY;', "+const k = 1;", ""].join("\n");
      const analysis = analyzeDeterministic(diff, repo);
      expect(JSON.stringify(analysis)).not.toContain("should-never-be-read");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("PNGs over the pixel limit are rejected before inflating", () => {
    const png = encodePng({ width: 2, height: 2, data: new Uint8Array(16) });
    patchUint32(png, 16, 100_000);
    patchUint32(png, 20, 100_000);
    expect(100_000 * 100_000).toBeGreaterThan(MAX_PNG_PIXELS);
    expect(() => validatePng(png)).toThrow(/pixel limit/);
  });

  test("an IDAT that inflates past its declared size is rejected as corrupt", () => {
    const png = encodePng({ width: 4, height: 4, data: new Uint8Array(64) });
    const idatStart = 8 + 25;
    const bomb = deflateSync(new Uint8Array(50_000_000));
    const out = new Uint8Array(idatStart + 12 + bomb.length + 12);
    out.set(png.subarray(0, idatStart));
    patchUint32(out, idatStart, bomb.length);
    out.set(new TextEncoder().encode("IDAT"), idatStart + 4);
    out.set(bomb, idatStart + 8);
    const end = idatStart + 12 + bomb.length;
    patchUint32(out, end, 0);
    out.set(new TextEncoder().encode("IEND"), end + 4);
    expect(() => validatePng(out)).toThrow(/corrupt/);
  });

  test("oversized screenshots are skipped before they reach Jev", async () => {
    const big = new Uint8Array(30 * 1024 * 1024);
    big.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const repo = snapshotFromRecord({ "README.md": "![shot](shot.png)\n", "shot.png": encodePng({ width: 1, height: 1, data: new Uint8Array(4) }) });
    const diff = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-const a = 1;", "+const a = 2;", ""].join("\n");
    const report = await runDocsDrift({ diff, repo, mode: "stub", runner: createDocsDriftStubRunner(), freshCaptures: () => big });
    expect(report.visual).toEqual([]);
    expect(report.visualSkipped.map((s) => s.reason)).toEqual(["too-large"]);
  });
});

describe("check run output", () => {
  const run = async (id: string) => {
    const fixture = loadFixtureCase(join(CASES, id));
    return runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
      ...(fixture.fresh ? { freshCaptures: (p: string) => fixture.fresh!.readBytes(p) } : {}),
    });
  };

  test("findings map to neutral with Checks API annotation levels", async () => {
    const check = renderCheckRun(await run("quarry-flag-rename"));
    expect(check.conclusion).toBe("neutral");
    expect(check.output.annotations.length).toBeGreaterThan(0);
    expect(check.output.annotations.length).toBeLessThanOrEqual(CHECK_RUN_MAX_ANNOTATIONS);
    for (const a of check.output.annotations) {
      expect(["failure", "warning", "notice"]).toContain(a.annotation_level);
      expect(a.start_line).toBeGreaterThanOrEqual(1);
      expect(a.path.startsWith("/")).toBe(false);
    }
    expect(check.output.summary).toStartWith("## docs-drift");
  });

  test("a clean PR concludes success", async () => {
    const check = renderCheckRun(await run("tidepool-docs-identical"));
    expect(check.conclusion).toBe("success");
    expect(check.output.annotations).toEqual([]);
  });

  test("annotations past the API limit are counted in the summary", async () => {
    const report = await run("quarry-flag-rename");
    const finding = report.deterministic.findings.find((f) => f.doc !== null)!;
    const many = { ...report, deterministic: { ...report.deterministic, findings: Array.from({ length: 60 }, () => finding) } };
    const check = renderCheckRun(many);
    expect(check.output.annotations).toHaveLength(CHECK_RUN_MAX_ANNOTATIONS);
    expect(check.output.summary).toContain(`${60 + report.text.filter((r) => r.decision.band !== "clear").length + report.visual.filter((r) => r.decision.band !== "clear").length - CHECK_RUN_MAX_ANNOTATIONS} more annotations`);
  });

  test("a truncated check-run summary stays within 65,535 characters", async () => {
    const fixture = loadFixtureCase(join(CASES, "quarry-flag-rename"));
    const report = await runDocsDrift({ diff: fixture.diff, repo: fixture.repo, mode: "stub", runner: createDocsDriftStubRunner() });
    const check = renderCheckRun(report, "x".repeat(100_000));
    expect(check.output.summary.length).toBeLessThanOrEqual(65_535);
    expect(check.output.summary).toContain("Summary truncated");
  });
});

describe("--exclude", () => {
  test("hides excluded files from the snapshot and the diff", async () => {
    const { main } = await import("../src/cli.ts");
    const root = mkdtempSync(join(tmpdir(), "docs-drift-exclude-"));
    try {
      mkdirSync(join(root, "fixtures", "docs"), { recursive: true });
      writeFileSync(join(root, "README.md"), "# Real\n");
      writeFileSync(join(root, "fixtures", "docs", "broken.md"), "![gone](missing.png)\n");
      const diff = ["diff --git a/fixtures/docs/broken.md b/fixtures/docs/broken.md", "new file mode 100644", "--- /dev/null", "+++ b/fixtures/docs/broken.md", "@@ -0,0 +1 @@", "+![gone](missing.png)", ""].join("\n");
      writeFileSync(join(root, "pr.diff"), diff);
      const json = join(root, "with.json");
      const without = join(root, "without.json");
      const silence = process.stderr.write;
      process.stderr.write = () => true;
      try {
        expect(await main(["check", "--deterministic-only", "--repo", root, "--diff", join(root, "pr.diff"), "--json", without])).toBe(0);
        expect(await main(["check", "--deterministic-only", "--repo", root, "--diff", join(root, "pr.diff"), "--json", json, "--exclude", "fixtures/"])).toBe(0);
      } finally {
        process.stderr.write = silence;
      }
      const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
      expect(read(without).summary.deterministicErrors).toBeGreaterThan(0);
      expect(read(json).summary.deterministicErrors).toBe(0);
      expect(read(json).summary.docsScanned).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps a doc moved into an excluded path as a removal", async () => {
    const { main } = await import("../src/cli.ts");
    const root = mkdtempSync(join(tmpdir(), "docs-drift-excluded-move-"));
    try {
      mkdirSync(join(root, "fixtures"), { recursive: true });
      writeFileSync(join(root, "README.md"), "Read [setup](docs/setup.md).\n");
      writeFileSync(join(root, "fixtures", "setup.md"), "# Setup\n");
      const diff = ["diff --git a/docs/setup.md b/fixtures/setup.md", "similarity index 100%", "rename from docs/setup.md", "rename to fixtures/setup.md", ""].join("\n");
      writeFileSync(join(root, "pr.diff"), diff);
      const out = join(root, "r.json");
      const silence = process.stderr.write;
      process.stderr.write = () => true;
      try {
        await main(["check", "--deterministic-only", "--repo", root, "--diff", join(root, "pr.diff"), "--json", out, "--exclude", "fixtures"]);
      } finally {
        process.stderr.write = silence;
      }
      const report = JSON.parse(readFileSync(out, "utf8"));
      expect(report.deterministic.findings.some((f: { doc: string }) => f.doc === "README.md")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file moved out of scope keeps only its removed lines", async () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-out-of-scope-move-"));
    try {
      writeFileSync(join(root, "README.md"), "Pass `--fast` to skip checks.\n");
      const diff = [
        "diff --git a/src/legacy.ts b/fixtures/legacy.ts",
        "similarity index 80%",
        "rename from src/legacy.ts",
        "rename to fixtures/legacy.ts",
        "--- a/src/legacy.ts",
        "+++ b/fixtures/legacy.ts",
        "@@ -1,2 +1,2 @@",
        ' program.option("--fast");',
        '-program.option("--old");',
        '+program.option("--demo-only");',
        "",
      ].join("\n");
      writeFileSync(join(root, "pr.diff"), diff);
      const out = join(root, "r.json");
      await runCheck(["check", "--deterministic-only", "--repo", root, "--diff", join(root, "pr.diff"), "--json", out, "--exclude", "fixtures"]);
      const text = readFileSync(out, "utf8");
      expect(text).not.toContain("demo-only");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("with --base lets git split renames across the boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-base-rename-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: root });
    try {
      git("init", "-q", "-b", "main");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "legacy.ts"), 'program.option("--fast");\nprogram.option("--keep");\n');
      writeFileSync(join(root, "README.md"), "Pass `--fast` to skip checks.\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      mkdirSync(join(root, "fixtures"));
      git("mv", "src/legacy.ts", "fixtures/legacy.ts");
      git("commit", "-qm", "move");
      const out = join(root, "r.json");
      await runCheck(["check", "--deterministic-only", "--repo", root, "--base", "HEAD~1", "--json", out, "--exclude", "fixtures"]);
      const report = JSON.parse(readFileSync(out, "utf8"));
      const kinds = report.deterministic.findings.map((f: { kind: string; doc: string }) => `${f.kind}:${f.doc}`);
      expect(kinds).toContain("removed-identifier-documented:README.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("with --base treats the path literally", async () => {
    const { main } = await import("../src/cli.ts");
    const root = mkdtempSync(join(tmpdir(), "docs-drift-base-literal-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: root });
    try {
      git("init", "-q", "-b", "main");
      writeFileSync(join(root, "a1.ts"), 'program.option("--fast");\n');
      writeFileSync(join(root, "a[1].ts"), "export {};\n");
      writeFileSync(join(root, "README.md"), "Pass `--fast` to skip checks.\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      writeFileSync(join(root, "a1.ts"), "export {};\n");
      git("commit", "-qam", "drop flag");
      const out = join(root, "r.json");
      const silence = process.stderr.write;
      process.stderr.write = () => true;
      try {
        await main(["check", "--deterministic-only", "--repo", root, "--base", "HEAD~1", "--json", out, "--exclude", "a[1].ts"]);
      } finally {
        process.stderr.write = silence;
      }
      const report = JSON.parse(readFileSync(out, "utf8"));
      expect(report.deterministic.findings.map((f: { kind: string }) => f.kind)).toContain("removed-identifier-documented");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
