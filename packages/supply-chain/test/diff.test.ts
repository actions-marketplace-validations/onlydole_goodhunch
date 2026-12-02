import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addedLines, hunkPatchText, parseUnifiedDiff } from "../src/diff.ts";
import { DEFAULT_FIXTURE_DIR } from "../src/replay.ts";

describe("parseUnifiedDiff", () => {
  test("parses git diffs with line numbers on both sides", () => {
    const diff = [
      "diff --git a/src/a.js b/src/a.js",
      "index 1111111..2222222 100644",
      "--- a/src/a.js",
      "+++ b/src/a.js",
      "@@ -10,3 +10,4 @@ function a() {",
      " const x = 1",
      "-const y = 2",
      "+const y = 3",
      "+const z = 4",
      " return x",
      "",
    ].join("\n");
    const [file] = parseUnifiedDiff(diff);
    expect(file?.path).toBe("src/a.js");
    expect(file?.status).toBe("modified");
    expect(file?.hunks).toHaveLength(1);
    const hunk = file?.hunks[0];
    expect(hunk?.id).toBe("src/a.js#1");
    expect(hunk?.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["ctx", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["ctx", 12, 13],
    ]);
    expect(hunkPatchText(hunk!)).toContain("+const z = 4");
  });

  test("parses the package-diff fixture generated from the real ms tarballs", () => {
    const text = readFileSync(join(DEFAULT_FIXTURE_DIR, "npm-patch-ms", "package.diff"), "utf8");
    const files = parseUnifiedDiff(text, "package");
    expect(files.map((f) => f.path)).toEqual([
      "node_modules/ms/index.js",
      "node_modules/ms/license.md",
      "node_modules/ms/package.json",
      "node_modules/ms/readme.md",
    ]);
    expect(files[2]?.hunks).toHaveLength(2);
    expect(files.every((f) => !f.incomplete)).toBe(true);
  });

  test("parses npm diff style index lines", () => {
    const diff = [
      "diff --git a/node_modules/ms/index.js b/node_modules/ms/index.js",
      "index v2.1.2..v2.1.3 100644",
      "--- a/node_modules/ms/index.js",
      "+++ b/node_modules/ms/index.js",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect(parseUnifiedDiff(diff).map((f) => [f.path, f.hunks.length])).toEqual([["node_modules/ms/index.js", 1]]);
  });

  test("tracks added, deleted, renamed, and binary files", () => {
    const diff = [
      "diff --git a/new.js b/new.js",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.js",
      "@@ -0,0 +1 @@",
      "+console.log(1)",
      "diff --git a/old.js b/old.js",
      "deleted file mode 100644",
      "--- a/old.js",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone()",
      "diff --git a/a.txt b/b.txt",
      "similarity index 100%",
      "rename from a.txt",
      "rename to b.txt",
      "diff --git a/addon.node b/addon.node",
      "new file mode 100644",
      "Binary files /dev/null and b/addon.node differ",
      "",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => [f.path, f.status, f.binary])).toEqual([
      ["new.js", "added", false],
      ["old.js", "deleted", false],
      ["b.txt", "renamed", false],
      ["addon.node", "added", true],
    ]);
    expect(files[2]?.oldPath).toBe("a.txt");
  });

  test("consumes hunk bodies by count so header-looking content stays content", () => {
    const diff = [
      "diff --git a/notes.md b/notes.md",
      "--- a/notes.md",
      "+++ b/notes.md",
      "@@ -1,1 +1,3 @@",
      " intro",
      "+diff --git a/evil b/evil",
      "++++ b/evil",
      "",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files).toHaveLength(1);
    expect(addedLines(files[0]!).map((l) => l.text)).toEqual(["diff --git a/evil b/evil", "+++ b/evil"]);
  });

  test("handles plain diff -u output without git headers and CRLF input", () => {
    const diff = "--- a/x.txt\t2024-01-01\r\n+++ b/x.txt\t2024-01-02\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n--- a/y.txt\r\n+++ b/y.txt\r\n@@ -1 +1 @@\r\n-c\r\n+d\r\n";
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => f.path)).toEqual(["x.txt", "y.txt"]);
    expect(addedLines(files[1]!)[0]?.text).toBe("d");
  });

  test("skips no-newline markers", () => {
    const diff = ["--- a/z", "+++ b/z", "@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file", ""].join("\n");
    const [file] = parseUnifiedDiff(diff);
    expect(file?.hunks[0]?.lines.map((l) => l.text)).toEqual(["a", "b"]);
  });

  test("decodes Git-quoted paths and tags provenance", () => {
    const diff = ['diff --git "a/caf\\303\\251 x.js" "b/caf\\303\\251 x.js"', '--- "a/caf\\303\\251 x.js"', '+++ "b/caf\\303\\251 x.js"', "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
    const [file] = parseUnifiedDiff(diff, "package");
    expect(file?.path).toBe("caf\u00e9 x.js");
    expect(file?.source).toBe("package");
    expect(file?.incomplete).toBe(false);
  });

  test("marks hunks whose line counts are not satisfied", () => {
    const [file] = parseUnifiedDiff(["--- a/x", "+++ b/x", "@@ -1,3 +1,3 @@", " a", "-b", ""].join("\n"));
    expect(file?.incomplete).toBe(true);
  });

  test("returns no files for empty input", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
  });
});
