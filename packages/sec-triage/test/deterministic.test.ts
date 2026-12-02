import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyCodeBlock,
  indexRepo,
  isCountedSymbol,
  jsonReportToMarkdown,
  loadSecurityPolicy,
  parseReport,
  parseSecurityPolicy,
  readReportFile,
  safeResolve,
  verifyReport,
} from "../src/deterministic.ts";
import { strongAbsenceEvidence } from "../src/triage.ts";

const FIXTURES = join(import.meta.dir, "..", "fixtures");
const repo = indexRepo(join(FIXTURES, "repo"));
const policy = loadSecurityPolicy(repo);

function factsFor(file: string) {
  const report = readReportFile(join(FIXTURES, "reports", file));
  return { report, facts: verifyReport(report, repo, policy) };
}

describe("parseReport extraction", () => {
  test("extracts inline paths, line suffixes, GitHub blob URLs, and prose line references", () => {
    const report = parseReport(
      [
        "# Bug",
        "See src/static.ts:6 and `src/query.ts#L29-L33`.",
        "Also https://github.com/acme/tinyserve/blob/main/src/headers.ts#L3 and line 13 of src/server.ts.",
        "Not a path: https://example.com/foo.js",
      ].join("\n"),
      { id: "x" },
    );
    const byPath = Object.fromEntries(report.citedPaths.map((p) => [`${p.path}@${p.source}`, p]));
    expect(byPath["src/static.ts@prose"]?.line).toBe(6);
    expect(byPath["src/query.ts@prose"]?.line).toBe(29);
    expect(byPath["src/query.ts@prose"]?.lineEnd).toBe(33);
    expect(byPath["src/headers.ts@github-url"]?.line).toBe(3);
    expect(byPath["src/server.ts@prose"]?.line).toBe(13);
    expect(report.citedPaths.some((p) => p.path.includes("foo.js"))).toBe(false);
  });

  test("extracts symbols from prose and stack frames but not from repro code", () => {
    const report = parseReport(
      [
        "The `resolveStaticPath()` helper and mergePrefs() are involved, plus `UserRepository.findByName`.",
        "```sh",
        "curl http://localhost/ && notAReportedSymbol()",
        "```",
        "```",
        "==1==ERROR: AddressSanitizer: heap-buffer-overflow",
        "    #0 0x4f2a1b in parse_http_header src/http_parser.c:212",
        "    #1 0x4f3c77 in handle_conn src/conn.c:88",
        "```",
      ].join("\n"),
      { id: "x" },
    );
    const names = report.symbols.map((s) => s.name);
    expect(names).toContain("resolveStaticPath");
    expect(names).toContain("mergePrefs");
    expect(names).toContain("UserRepository.findByName");
    expect(names).toContain("parse_http_header");
    expect(names).not.toContain("notAReportedSymbol");
    expect(report.citedPaths.filter((p) => p.source === "stack-frame").map((p) => p.path)).toEqual([
      "src/http_parser.c",
      "src/conn.c",
    ]);
  });

  test("classifies repro blocks and rejects placeholder payloads as concrete", () => {
    expect(classifyCodeBlock({ lang: "sh", content: "curl -s http://localhost:8080/x" }).concrete).toBe(true);
    expect(classifyCodeBlock({ lang: null, content: "GET /static/..%2f HTTP/1.1\nHost: x" }).kind).toBe("http-request");
    expect(classifyCodeBlock({ lang: "sh", content: "curl https://<TARGET_ENDPOINT>/api" }).concrete).toBe(false);
    expect(classifyCodeBlock({ lang: null, content: "name=' OR '1'='1' --" }).concrete).toBe(false);
    expect(classifyCodeBlock({ lang: "ts", content: "import { x } from './a.ts';\nx();" }).kind).toBe("script");
  });

  test("normalizes JSON exports into Markdown sections", () => {
    const md = jsonReportToMarkdown(
      JSON.stringify({ title: "T", severity: "high", description: "D", steps_to_reproduce: "S", cvss_score: 9.8 }),
    );
    expect(md).toContain("# T");
    expect(md).toContain("Severity: high");
    expect(md).toContain("CVSS: 9.8");
    expect(md).toContain("## Steps to reproduce\n\nS");
    expect(() => jsonReportToMarkdown("[1,2]")).toThrow();
  });

  test("records severity claims, CVSS, CWE, and speculative phrasing", () => {
    const { report } = factsFor("08-http-parser-overflow.md");
    expect(report.claims.severity).toBe("critical");
    expect(report.claims.cvss).toBe(9.8);
    expect(report.speculativePhrases).toContain("could potentially");
  });
});

describe("verifyReport against the fixture repo", () => {
  test("verifies every citation in a genuine report", () => {
    const { facts } = factsFor("01-static-path-traversal.md");
    expect(facts.summary.allCitationsVerified).toBe(true);
    expect(facts.repro.concrete).toBe(true);
    expect(facts.paths.find((p) => p.line === 6)?.lineInRange).toBe(true);
    expect(facts.symbols.find((s) => s.name === "resolveStaticPath")?.definedIn).toEqual(["src/static.ts"]);
  });

  test("flags C files in a TypeScript repo, missing stack frames, and severity without repro", () => {
    const { facts } = factsFor("08-http-parser-overflow.md");
    const codes = facts.signals.map((s) => s.code);
    expect(facts.summary.allCitationsMissing).toBe(true);
    expect(codes).toContain("foreign-language");
    expect(codes).toContain("stack-frame-missing");
    expect(codes).toContain("severity-without-repro");
  });

  test("catches a real file cited with an invented helper and an impossible line", () => {
    const { facts } = factsFor("10-header-crlf-injection.md");
    expect(facts.paths.find((p) => p.line === 388)?.lineInRange).toBe(false);
    expect(facts.symbols.find((s) => s.name === "validateHeaderInjection")?.status).toBe("missing");
    expect(facts.symbols.find((s) => s.name === "negotiateLanguage")?.status).toBe("found");
    expect(facts.summary.allCitationsMissing).toBe(false);
  });

  test("treats language builtins as external instead of missing", () => {
    const { facts } = factsFor("03-prefs-prototype-pollution.json");
    expect(facts.symbols.find((s) => s.name === "__proto__")?.status).toBe("external");
    expect(facts.summary.allCitationsVerified).toBe(true);
  });

  test("matches reports against SECURITY.md out-of-scope items", () => {
    expect(factsFor("06-request-flood-dos.md").facts.threatModel.outOfScopeMatches.length).toBe(1);
    expect(factsFor("07-missing-frame-options.md").facts.threatModel.outOfScopeMatches.length).toBe(1);
    expect(factsFor("01-static-path-traversal.md").facts.threatModel.outOfScopeMatches.length).toBe(0);
    expect(factsFor("02-accept-language-redos.md").facts.threatModel.outOfScopeMatches.length).toBe(0);
  });

  test("detects placeholder endpoints in prose-only repro steps", () => {
    const { facts } = factsFor("12-jwt-alg-none.json");
    expect(facts.signals.find((s) => s.code === "placeholder-repro")?.detail).toContain("<TARGET_ENDPOINT>");
  });
});

describe("path bounds", () => {
  test("rejects traversal, absolute, and symlink escapes", () => {
    const root = mkdtempSync(join(tmpdir(), "sec-triage-"));
    const outside = mkdtempSync(join(tmpdir(), "sec-triage-outside-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
    symlinkSync(join(outside, "secret.ts"), join(root, "src", "leak.ts"));
    const idx = indexRepo(root);
    expect(idx.files).toEqual(["src/a.ts"]);
    expect(safeResolve(idx.root, "../x.ts")).toBeNull();
    expect(safeResolve(idx.root, "/etc/passwd")).toBeNull();
    expect(safeResolve(idx.root, "src/leak.ts")).toBeNull();
    expect(idx.read("src/leak.ts")).toBeNull();
    const realTmp = realpathSync(tmpdir());
    expect(safeResolve("/", realTmp.slice(1))).toBe(realTmp);

    const report = parseReport("See ../../etc/shadow.ts and src/leak.ts and src/a.ts:1", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths.find((p) => p.path.includes("shadow"))?.status).toBe("out-of-bounds");
    expect(facts.paths.find((p) => p.path === "src/leak.ts")?.status).toBe("unindexed");
    expect(facts.paths.find((p) => p.path === "src/a.ts")?.status).toBe("found");
  });

  test("resolves absolute container paths by unique suffix", () => {
    const report = parseReport("Crash at /usr/src/app/src/static.ts:6", { id: "x" });
    const facts = verifyReport(report, repo, null);
    expect(facts.paths[0]?.status).toBe("found");
    expect(facts.paths[0]?.resolution).toBe("suffix");
    expect(facts.paths[0]?.resolvedPath).toBe("src/static.ts");
  });
});

describe("what a Git checkout can hide from the symbol search", () => {
  const ABSENT = "Overflow in `ghostHelper()` at lib/missing.ts:3 and /srv/app/lib/missing.ts";

  function trackedRepo(extra: (root: string) => string[] = () => []): string {
    const root = mkdtempSync(join(tmpdir(), "sec-triage-tracked-"));
    const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    if (git("init", "-q").status !== 0) throw new Error("git init failed in test fixture");
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "build"));
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "src", "app.ts"), "export function handle() {}\n");
    writeFileSync(join(root, "build", "release.ts"), "export function publishRelease() {}\n");
    writeFileSync(join(root, "build", "scratch.ts"), "export function ghostHelper() {}\n");
    writeFileSync(join(root, "dist", "bundle.ts"), "export function ghostHelper() {}\n");
    if (git("add", "src/app.ts", "build/release.ts", ...extra(root)).status !== 0) throw new Error("git add failed in test fixture");
    return root;
  }

  test("Git-tracked files are indexed whatever their directory is called", () => {
    const idx = indexRepo(trackedRepo());
    expect(idx.files).toEqual(["build/release.ts", "src/app.ts"]);
    expect(idx.opaqueDirs).toEqual([]);
    const cited = verifyReport(parseReport("See `publishRelease()` in build/release.ts:1", { id: "x" }), idx, null);
    expect(cited.paths[0]?.status).toBe("found");
    expect(cited.symbols[0]?.status).toBe("found");
  });

  test("a tracked build directory leaves absent citations missing, and untracked output stays unread", () => {
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(trackedRepo()), null);
    expect(facts.paths.map((p) => p.status)).toEqual(["missing", "missing"]);
    expect(facts.symbols.map((s) => s.status)).toEqual(["missing"]);
  });

  test("tracked symlinks, design files, and binary lockfiles don't hide symbols", () => {
    const root = trackedRepo((dir) => {
      symlinkSync("src", join(dir, "current"));
      writeFileSync(join(dir, "logo.pxm"), Buffer.from([0x50, 0x58, 0x4d, 0x00, 0x01]));
      writeFileSync(join(dir, "bun.lockb"), Buffer.from([0x23, 0x21, 0x00, 0x02]));
      return ["current", "logo.pxm", "bun.lockb"];
    });
    const idx = indexRepo(root);
    expect(idx.opaqueFiles).toEqual(["current"]);
    const facts = verifyReport(parseReport("Overflow in `ghostHelper()` reached from current/app.ts:1", { id: "x" }), idx, null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["missing"]);
    expect(facts.paths.map((p) => p.status)).toEqual(["unindexed"]);
  });

  test("a tracked symlink to anything but tracked content keeps absent symbols unknown", () => {
    const symbolStatus = (root: string) =>
      verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null).symbols.map((s) => s.status);

    // The sibling's name starts with the root's name, and the root tracks the same relative path.
    const outside = trackedRepo((dir) => {
      mkdirSync(join(dir, "app", "shared"), { recursive: true });
      mkdirSync(join(dir, "app-shared"));
      writeFileSync(join(dir, "app", "shared", "util.ts"), "export const local = 1;\n");
      writeFileSync(join(dir, "app-shared", "util.ts"), "export function ghostHelper() {}\n");
      symlinkSync("../app-shared/util.ts", join(dir, "app", "util.ts"));
      return ["app/shared/util.ts", "app-shared/util.ts", "app/util.ts"];
    });
    expect(symbolStatus(join(outside, "app"))).toEqual(["unindexed"]);

    const dangling = trackedRepo((dir) => {
      symlinkSync("generated/api.ts", join(dir, "api.ts"));
      return ["api.ts"];
    });
    expect(symbolStatus(dangling)).toEqual(["unindexed"]);

    const untracked = trackedRepo((dir) => {
      symlinkSync("dist/bundle.ts", join(dir, "bundle.ts"));
      return ["bundle.ts"];
    });
    expect(symbolStatus(untracked)).toEqual(["unindexed"]);

    // The link's own name says nothing about its target, so an asset name can't excuse it.
    const assetNamed = trackedRepo((dir) => {
      symlinkSync("dist/bundle.ts", join(dir, "design.fig"));
      return ["design.fig"];
    });
    expect(symbolStatus(assetNamed)).toEqual(["unindexed"]);

    // The target is tracked, but its asset name means an unreadable copy is never held against
    // the search, so a link that calls it source can't lean on it.
    const sourceNamed = trackedRepo((dir) => {
      writeFileSync(join(dir, "workspace.fig"), "export function ghostHelper() {}\n".padEnd(1_000_001, " "));
      symlinkSync("workspace.fig", join(dir, "generated.ts"));
      return ["workspace.fig", "generated.ts"];
    });
    expect(symbolStatus(sourceNamed)).toEqual(["unindexed"]);
  });

  test("an oversized Illustrator file keeps absent symbols unknown, because PostScript is code", () => {
    const root = trackedRepo((dir) => {
      writeFileSync(join(dir, "logo.ai"), "%!PS\n/ghostHelper { } def\n".padEnd(1_000_001, " "));
      return ["logo.ai"];
    });
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["unindexed"]);
  });

  test("a link to a tracked file or a tracked directory leaves absent symbols missing", () => {
    const root = trackedRepo((dir) => {
      symlinkSync("src/app.ts", join(dir, "entry.ts"));
      symlinkSync("entry.ts", join(dir, "main.ts"));
      symlinkSync("src", join(dir, "current"));
      return ["entry.ts", "main.ts", "current"];
    });
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["missing"]);
  });

  test("a type change between the index and the working tree keeps absent symbols unknown", () => {
    const symbolStatus = (root: string) =>
      verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null).symbols.map((s) => s.status);

    const fileBecameLink = trackedRepo((dir) => {
      writeFileSync(join(dir, "gen.ts"), "export const g = 1;\n");
      return ["gen.ts"];
    });
    rmSync(join(fileBecameLink, "gen.ts"));
    symlinkSync("src/app.ts", join(fileBecameLink, "gen.ts"));
    expect(symbolStatus(fileBecameLink)).toEqual(["unindexed"]);

    const linkBecameDir = trackedRepo((dir) => {
      symlinkSync("src", join(dir, "current"));
      return ["current"];
    });
    rmSync(join(linkBecameDir, "current"));
    mkdirSync(join(linkBecameDir, "current"));
    writeFileSync(join(linkBecameDir, "current", "gen.ts"), "export function ghostHelper() {}\n");
    expect(symbolStatus(linkBecameDir)).toEqual(["unindexed"]);

    // The link itself is intact, but what it points at changed type under it.
    const dirTargetBecameFile = trackedRepo((dir) => {
      mkdirSync(join(dir, "assets"));
      writeFileSync(join(dir, "assets", "image.fig"), "fig");
      symlinkSync("assets", join(dir, "generated.ts"));
      return ["assets/image.fig", "generated.ts"];
    });
    rmSync(join(dirTargetBecameFile, "assets"), { recursive: true });
    writeFileSync(join(dirTargetBecameFile, "assets"), "export function ghostHelper() {}\n");
    expect(symbolStatus(dirTargetBecameFile)).toEqual(["unindexed"]);

    const fileTargetBecameDir = trackedRepo((dir) => {
      writeFileSync(join(dir, "assets.fig"), "fig");
      symlinkSync("assets.fig", join(dir, "alias.fig"));
      return ["assets.fig", "alias.fig"];
    });
    rmSync(join(fileTargetBecameDir, "assets.fig"));
    mkdirSync(join(fileTargetBecameDir, "assets.fig"));
    writeFileSync(join(fileTargetBecameDir, "assets.fig", "gen.ts"), "export function ghostHelper() {}\n");
    expect(symbolStatus(fileTargetBecameDir)).toEqual(["unindexed"]);

    // The index calls it an image, but the working tree has a link to untracked code there.
    const assetBecameLink = trackedRepo((dir) => {
      writeFileSync(join(dir, "design.fig"), "fig");
      return ["design.fig"];
    });
    rmSync(join(assetBecameLink, "design.fig"));
    symlinkSync("dist/bundle.ts", join(assetBecameLink, "design.fig"));
    expect(symbolStatus(assetBecameLink)).toEqual(["unindexed"]);

    const assetBecameDir = trackedRepo((dir) => {
      writeFileSync(join(dir, "logo.png"), "png");
      return ["logo.png"];
    });
    rmSync(join(assetBecameDir, "logo.png"));
    mkdirSync(join(assetBecameDir, "logo.png"));
    expect(symbolStatus(assetBecameDir)).toEqual(["unindexed"]);

    // A deleted asset hides nothing, so its name still excuses it.
    const assetDeleted = trackedRepo((dir) => {
      writeFileSync(join(dir, "logo.png"), "png");
      return ["logo.png"];
    });
    rmSync(join(assetDeleted, "logo.png"));
    expect(symbolStatus(assetDeleted)).toEqual(["missing"]);

    // With core.symlinks off, Git writes a link out as a plain file holding the target path.
    const linkBecameFile = trackedRepo((dir) => {
      symlinkSync("src/ghostHelper.ts", join(dir, "entry.ts"));
      return ["entry.ts"];
    });
    rmSync(join(linkBecameFile, "entry.ts"));
    writeFileSync(join(linkBecameFile, "entry.ts"), "src/ghostHelper.ts");
    const idx = indexRepo(linkBecameFile);
    expect(idx.files).not.toContain("entry.ts");
    const facts = verifyReport(parseReport("See `ghostHelper()` in entry.ts:1", { id: "x" }), idx, null);
    expect(facts.paths.map((p) => p.status)).toEqual(["unindexed"]);
    expect(facts.symbols.map((s) => s.status)).toEqual(["unindexed"]);
  });

  test("an absolute path that runs through a nested symlink stays unknown", () => {
    const linked = (extra: string[]) =>
      trackedRepo((dir) => {
        mkdirSync(join(dir, "packages", "web"), { recursive: true });
        symlinkSync("../../src", join(dir, "packages", "web", "shared"));
        mkdirSync(join(dir, "shared"));
        writeFileSync(join(dir, "shared", "crypto.ts"), "export const c = 1;\n");
        return ["packages/web/shared", ...extra];
      });
    const report = parseReport("The bug is in /app/shared/crypto.ts:1", { id: "x" });
    expect(verifyReport(report, indexRepo(linked([])), null).paths.map((p) => p.status)).toEqual(["unindexed"]);
    // An unrelated tracked file with the same tail doesn't settle which file the report means.
    expect(verifyReport(report, indexRepo(linked(["shared/crypto.ts"])), null).paths.map((p) => p.status)).toEqual(["unindexed"]);
  });

  test("an absolute path under the checkout root resolves exactly, with no suffix guess", () => {
    const root = trackedRepo();
    mkdirSync(join(root, "build", "src"));
    writeFileSync(join(root, "build", "src", "app.ts"), "export const untracked = 1;\n");
    const idx = indexRepo(root);
    const at = (text: string) => verifyReport(parseReport(text, { id: "x" }), idx, null).paths.map((p) => [p.status, p.resolvedPath]);
    expect(at(`Crash at ${idx.root}/build/src/app.ts:1`)).toEqual([["missing", null]]);
    expect(at("Crash at build/src/app.ts:1")).toEqual([["missing", null]]);
    expect(at(`Crash at ${idx.root}/src/app.ts:1`)).toEqual([["found", "src/app.ts"]]);
    expect(at("Crash at /usr/src/app/src/app.ts:1")).toEqual([["found", "src/app.ts"]]);
  });

  test("a root given through a symlink resolves paths written with that spelling exactly", () => {
    const root = trackedRepo();
    mkdirSync(join(root, "build", "src"));
    writeFileSync(join(root, "build", "src", "app.ts"), "export const untracked = 1;\n");
    const alias = `${root}-alias`;
    symlinkSync(root, alias);
    const idx = indexRepo(alias);
    const at = (text: string) => verifyReport(parseReport(text, { id: "x" }), idx, null).paths.map((p) => [p.status, p.resolvedPath]);
    expect(at(`Crash at ${alias}/build/src/app.ts:1`)).toEqual([["missing", null]]);
    expect(at(`Crash at ${alias}/src/app.ts:1`)).toEqual([["found", "src/app.ts"]]);
    expect(at(`Crash at ${idx.root}/build/src/app.ts:1`)).toEqual([["missing", null]]);
  });

  test("a citation that names the root directory itself is out of bounds", () => {
    const top = mkdtempSync(join(tmpdir(), "sec-triage-rootname-"));
    const root = join(top, "parent", "project.ts");
    mkdirSync(join(root, "parent"), { recursive: true });
    writeFileSync(join(root, "parent", "project.ts"), "export const p = 1;\n");
    const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    if (git("init", "-q").status !== 0 || git("add", "parent/project.ts").status !== 0) throw new Error("git failed in test fixture");
    const idx = indexRepo(root);
    expect(idx.files).toEqual(["parent/project.ts"]);
    const report = parseReport(`Crash at ${idx.root}:1`, { id: "x" });
    expect(verifyReport(report, idx, null).paths.map((p) => p.status)).toEqual(["out-of-bounds"]);
    const capped = indexRepo(root, { maxFiles: 0 });
    expect(capped.truncated).toBe(true);
    expect(verifyReport(report, capped, null).paths.map((p) => p.status)).toEqual(["out-of-bounds"]);
  });

  test("with a checkout at the filesystem root, every absolute path resolves exactly", () => {
    const idx = {
      root: "/",
      files: ["project/src/app.ts"],
      extensions: new Set([".ts"]),
      truncated: false,
      source: "directory-walk" as const,
      symbolSearchComplete: true,
      opaqueFiles: [],
      opaqueDirs: [],
      isOpaque: () => false,
      read: () => null,
    };
    const at = (text: string) => verifyReport(parseReport(text, { id: "x" }), idx, null).paths.map((p) => [p.status, p.resolvedPath]);
    expect(at("Crash at /project/src/app.ts:1")).toEqual([["found", "project/src/app.ts"]]);
    expect(at("Crash at /sec-triage-no-such-dir/project/src/app.ts:1")).toEqual([["missing", null]]);
  });

  test("the file cap drops tracked build directories before the project's own source", () => {
    const idx = indexRepo(trackedRepo(), { maxFiles: 1 });
    expect(idx.files).toEqual(["src/app.ts"]);
    expect(idx.truncated).toBe(true);
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), idx, null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["unindexed"]);
    expect(facts.paths.map((p) => p.status)).toEqual(["unindexed", "unindexed"]);
  });

  test("a file that is only named like a build directory keeps its place under the cap", () => {
    const root = trackedRepo((dir) => {
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin", "build"), "#!/bin/sh\n");
      return ["bin/build"];
    });
    expect(indexRepo(root, { maxFiles: 1 }).files).toEqual(["bin/build"]);
  });

  test("an oversized package-lock.json doesn't hide symbols", () => {
    const root = trackedRepo((dir) => {
      writeFileSync(join(dir, "package-lock.json"), "x".repeat(1_000_001));
      return ["package-lock.json"];
    });
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["missing"]);
  });

  test("a tracked binary that can hold code keeps absent symbols unknown", () => {
    const root = trackedRepo((dir) => {
      writeFileSync(join(dir, "native.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      return ["native.wasm"];
    });
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["unindexed"]);
  });

  test("a tracked file missing from the working tree keeps absent symbols unknown", () => {
    const root = trackedRepo();
    rmSync(join(root, "build", "release.ts"));
    const facts = verifyReport(parseReport(ABSENT, { id: "x" }), indexRepo(root), null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["unindexed"]);
  });
});

describe("parseSecurityPolicy", () => {
  test("collects in-scope and out-of-scope bullets", () => {
    const p = parseSecurityPolicy(
      "# Policy\n## In scope\n- network input\n## Out of scope\n- operator config\n  continued line\n- floods\n## Other\n- ignored",
      "SECURITY.md",
    );
    expect(p.inScope).toEqual(["network input"]);
    expect(p.outOfScope).toEqual(["operator config continued line", "floods"]);
  });
});

describe("Markdown escapes, hostnames, and dotted names in extracted citations", () => {
  test("a Markdown-escaped underscore stays part of the file name", () => {
    const report = parseReport("Run exploit\\_server.py and launch\\_attack.sh, then read src/net\\_util.c:12.", { id: "x" });
    const paths = report.citedPaths.map((p) => p.path);
    expect(paths).toContain("exploit_server.py");
    expect(paths).toContain("launch_attack.sh");
    expect(report.citedPaths.find((p) => p.path === "src/net_util.c")?.line).toBe(12);
    expect(paths.some((p) => p.includes("/_"))).toBe(false);
  });

  test("a backslash inside a code span stays literal", () => {
    const report = parseReport("The loader reads `lib\\_gen\\load.c` on Windows.", { id: "x" });
    expect(report.citedPaths.map((p) => p.path)).toEqual(["lib/_gen/load.c"]);
  });

  test("escaped reporter file names give no strong absence evidence", () => {
    const report = parseReport(
      "# Remote code execution\n\nSave the listener as exploit\\_server.py and run launch\\_attack.sh against src/server.ts:3.",
      { id: "x" },
    );
    const facts = verifyReport(report, repo, policy);
    expect(facts.paths.some((p) => p.path.includes("/_"))).toBe(false);
    expect(strongAbsenceEvidence(facts, report)).toEqual([]);
  });

  test("hostnames are never code symbols, in a code span or inside a URL", () => {
    const report = parseReport(
      [
        "Point `gerrit.example` at `attacker.example`, then try `api.example.com`, `host.test`, `svc.invalid`, and `dev.localhost`.",
        "The URL https://attacker.example*@gerrit.example/a/b and `https://attacker.example*@gerrit.example/a/b` both pass the check.",
      ].join("\n"),
      { id: "x" },
    );
    expect(report.symbols).toEqual([]);
  });

  test("a call on a name that ends like a reserved domain is still a code symbol", () => {
    const report = parseReport("The guard calls `pattern.test()` on the raw header.", { id: "x" });
    expect(report.symbols).toEqual([{ name: "pattern.test", source: "prose" }]);
  });

  test("a dotted lowercase name in a code span is a weak symbol that is never absence evidence", () => {
    const report = parseReport("Deleting needs `catalog.location.delete`, but `req.query.get()` and `parseQuery.cache` skip it.", { id: "x" });
    expect(report.symbols).toContainEqual({ name: "catalog.location.delete", source: "prose", weak: true });
    expect(report.symbols).toContainEqual({ name: "req.query.get", source: "prose" });
    expect(report.symbols).toContainEqual({ name: "parseQuery.cache", source: "prose" });
    expect(parseReport("Hooks load from `server.config.json`.", { id: "w" }).symbols).toEqual([]);
    const facts = verifyReport(parseReport("Deleting needs `catalog.location.delete`.", { id: "y" }), repo, policy);
    expect(facts.symbols[0]?.status).toBe("missing");
    expect(isCountedSymbol(facts.symbols[0]!)).toBe(false);
    expect(facts.summary.absent).toBe(0);
    const found = verifyReport(parseReport("The root is joined with `path.join`.", { id: "z" }), repo, policy).symbols[0];
    expect(found?.weak).toBe(true);
    expect(found?.status).toBe("found");
    expect(isCountedSymbol(found!)).toBe(true);
  });
});
