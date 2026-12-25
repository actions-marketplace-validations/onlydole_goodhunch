import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { indexRepo, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { git, gitRepo } from "./helpers.ts";

const SECRET = "export function doNotSend() {}\n";

/** A repository tracking `files`, plus a directory outside it that holds the same names. */
function tracked(files: readonly string[]): { readonly root: string; readonly outside: string } {
  const root = gitRepo();
  const outside = mkdtempSync(join(tmpdir(), "sec-triage-outside-"));
  for (const file of files) {
    for (const [base, text] of [[root, "export const tracked = 1;\n"], [outside, SECRET]] as const) {
      mkdirSync(dirname(join(base, file)), { recursive: true });
      writeFileSync(join(base, file), text);
    }
  }
  git(root, "add", ...files);
  return { root, outside };
}

function moveAway(path: string): void {
  renameSync(path, join(mkdtempSync(join(tmpdir(), "sec-triage-aside-")), "moved"));
}

function expectOpaque(idx: RepoIndex, file: string): void {
  expect(idx.files).not.toContain(file);
  expect(idx.isOpaque(file)).toBe(true);
  expect(idx.read(file)).toBeNull();
  expect(idx.symbolSearchComplete).toBe(false);
}

describe("only a regular file on its own real path is indexed", () => {
  test("a file replaced by a link, inside or outside the repository, is opaque and its siblings aren't", () => {
    const { root, outside } = tracked(["lib/a.ts", "lib/b.ts", "lib/c.ts"]);
    moveAway(join(root, "lib/a.ts"));
    symlinkSync(join(outside, "lib/a.ts"), join(root, "lib/a.ts"));
    moveAway(join(root, "lib/b.ts"));
    symlinkSync("c.ts", join(root, "lib/b.ts"));
    const idx = indexRepo(root);
    expectOpaque(idx, "lib/a.ts");
    expectOpaque(idx, "lib/b.ts");
    expect(idx.read("lib/c.ts")).toContain("tracked");
  });

  test("a linked directory at any depth hides every file under it", () => {
    const { root, outside } = tracked(["pkg/a.ts", "pkg/deep/er/b.ts", "other/c.ts", "other/copy/d.ts"]);
    moveAway(join(root, "pkg"));
    symlinkSync(join(outside, "pkg"), join(root, "pkg"));
    moveAway(join(root, "other/copy"));
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real/d.ts"), SECRET);
    symlinkSync("../real", join(root, "other/copy"));
    const idx = indexRepo(root);
    for (const file of ["pkg/a.ts", "pkg/deep/er/b.ts", "other/copy/d.ts"]) expectOpaque(idx, file);
    expect(idx.files).toContain("other/c.ts");
  });

  test("a missing entry, an entry that is now a directory, and a parent that is now a file are opaque", () => {
    const { root } = tracked(["lib/gone.ts", "lib/dir.ts", "lib/kept.ts", "was/dir/a.ts"]);
    moveAway(join(root, "lib/gone.ts"));
    moveAway(join(root, "lib/dir.ts"));
    mkdirSync(join(root, "lib/dir.ts"));
    writeFileSync(join(root, "lib/dir.ts/inner.ts"), SECRET);
    moveAway(join(root, "was"));
    writeFileSync(join(root, "was"), SECRET);
    const idx = indexRepo(root);
    for (const file of ["lib/gone.ts", "lib/dir.ts", "was/dir/a.ts"]) expectOpaque(idx, file);
    expect(idx.files).toContain("lib/kept.ts");
  });

  test("files under a submodule path stay opaque even when they are on disk", () => {
    const { root } = tracked(["lib/a.ts"]);
    git(root, "update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,sub");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub/a.ts"), SECRET);
    const idx = indexRepo(root);
    expect(idx.opaqueDirs).toEqual(["sub"]);
    expectOpaque(idx, "sub/a.ts");
  });

  test("a name the disk only has in another case isn't the tracked file", () => {
    const { root } = tracked(["lib/Case.ts", "lib/kept.ts"]);
    renameSync(join(root, "lib/Case.ts"), join(root, "lib/case.ts"));
    const idx = indexRepo(root);
    expectOpaque(idx, "lib/Case.ts");
    expect(idx.files).toContain("lib/kept.ts");
  });

  test("a directory that can be listed but not entered is opaque", () => {
    const { root } = tracked(["lib/a.ts"]);
    chmodSync(join(root, "lib"), 0o444);
    try {
      // Root can enter any directory.
      if (existsSync(join(root, "lib/a.ts"))) return;
      expectOpaque(indexRepo(root), "lib/a.ts");
    } finally {
      chmodSync(join(root, "lib"), 0o755);
    }
  });
});

describe("a path that becomes a link after indexing is never read", () => {
  test("the file itself, and a directory above it", () => {
    const { root, outside } = tracked(["lib/a.ts", "pkg/deep/b.ts", "lib/kept.ts"]);
    const idx = indexRepo(root);
    expect(idx.files).toEqual(expect.arrayContaining(["lib/a.ts", "pkg/deep/b.ts"]));
    expect(idx.read("lib/kept.ts")).toContain("tracked");
    moveAway(join(root, "lib/a.ts"));
    symlinkSync(join(outside, "lib/a.ts"), join(root, "lib/a.ts"));
    moveAway(join(root, "pkg"));
    symlinkSync(join(outside, "pkg"), join(root, "pkg"));
    expect(idx.read("lib/a.ts")).toBeNull();
    expect(idx.read("pkg/deep/b.ts")).toBeNull();
    const facts = verifyReport(parseReport("The `doNotSend()` helper leaks.", { id: "x" }), idx, null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["unindexed"]);
  });
});

/** An index over in-memory files that records every read. */
function memoryRepo(contents: Readonly<Record<string, string | null>>) {
  const reads: string[] = [];
  const index: RepoIndex = {
    root: "/repo",
    files: Object.keys(contents).sort(),
    extensions: new Set([".ts"]),
    truncated: false,
    source: "git-tracked",
    symbolSearchComplete: true,
    opaqueFiles: [],
    opaqueDirs: [],
    isOpaque: () => false,
    read(file) {
      reads.push(file);
      return contents[file] ?? null;
    },
  };
  const statuses = (names: readonly string[]) => {
    reads.length = 0;
    const text = names.map((n) => `\`${n}()\` is unsafe.`).join("\n\n");
    const { symbols } = verifyReport(parseReport(text, { id: "x" }), index, null);
    expect(symbols.map((s) => s.name)).toEqual([...names]);
    return Object.fromEntries(symbols.map((s) => [s.name, s.status]));
  };
  return { index, reads, statuses };
}

describe("one pass over the repository answers every symbol", () => {
  test("each file is read at most once however many symbols a report cites", () => {
    const repo = memoryRepo({ "a.ts": "function useAlpha() {}\n", "b.ts": "useAlpha();\n", "conf.ex": "betaTwo\n", "notes.txt": "" });
    const names = ["useAlpha", "betaTwo", ...Array.from({ length: 40 }, (_, i) => `absentName${i}`)];
    const result = repo.statuses(names);
    expect([...repo.reads].sort()).toEqual([...repo.index.files]);
    expect(result.useAlpha).toBe("found");
    expect(result.betaTwo).toBe("unindexed");
    expect(result.absentName39).toBe("missing");
  });

  test("other files aren't read when source files already have every symbol", () => {
    const repo = memoryRepo({ "a.ts": "function useAlpha() {}\n", "conf.ex": "useAlpha\n" });
    expect(repo.statuses(["useAlpha"])).toEqual({ useAlpha: "found" });
    expect(repo.reads).toEqual(["a.ts"]);
  });

  test("an unreadable file keeps every absent symbol unknown, wherever it sorts", () => {
    for (const name of ["0.ts", "z.ts", "0.bin", "z.bin"]) {
      const repo = memoryRepo({ "a.ts": "function useAlpha() {}\n", "m.ex": "", [name]: null });
      expect(repo.statuses(["useAlpha", "absentName"])).toEqual({ useAlpha: "found", absentName: "unindexed" });
    }
    const image = memoryRepo({ "a.ts": "", "logo.png": null });
    expect(image.statuses(["absentName"])).toEqual({ absentName: "missing" });
  });

  test("stopping at the non-source byte limit keeps absent symbols unknown", () => {
    const big = " ".repeat(64_000_001);
    expect(memoryRepo({ "a.ex": big, "b.ex": "" }).statuses(["absentName"])).toEqual({ absentName: "unindexed" });
    expect(memoryRepo({ "a.ts": "", "b.ex": big }).statuses(["absentName"])).toEqual({ absentName: "missing" });
  });

  test("a longer name that contains the symbol doesn't count as the symbol", () => {
    const repo = memoryRepo({ "a.ts": "function parseHeaderLine() {}\n$parseHeader();\n", "b.ex": "reparseHeader\n" });
    expect(repo.statuses(["parseHeader"])).toEqual({ parseHeader: "missing" });
  });
});
