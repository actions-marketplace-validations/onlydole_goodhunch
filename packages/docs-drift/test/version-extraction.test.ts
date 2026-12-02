import { describe, expect, test } from "bun:test";
import { extractVersionChanges, parseUnifiedDiff } from "../src/diff.ts";

describe("extractVersionChanges", () => {
  test("ignores inline dependency-group requires-python in pyproject.toml", () => {
    const diff = [
      "diff --git a/pyproject.toml b/pyproject.toml",
      "--- a/pyproject.toml",
      "+++ b/pyproject.toml",
      "@@ -194,3 +195,3 @@",
      ' docs = { requires-python = ">=3.12" }',
      ' docker = { requires-python = ">=3.12" }',
      '-release = { requires-python = ">=3.12" }',
      '+release = { requires-python = ">=3.14" }',
      "",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(extractVersionChanges(files[0]!)).toEqual([]);
  });

  test("ignores requires-python under non-project TOML tables", () => {
    const diff = [
      "diff --git a/pyproject.toml b/pyproject.toml",
      "--- a/pyproject.toml",
      "+++ b/pyproject.toml",
      "@@ -10,3 +10,3 @@",
      " [tool.uv.release]",
      '-requires-python = ">=3.12"',
      '+requires-python = ">=3.14"',
      "",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(extractVersionChanges(files[0]!)).toEqual([]);
  });

  test("extracts top-level project requires-python changes in pyproject.toml", () => {
    const diff = [
      "diff --git a/pyproject.toml b/pyproject.toml",
      "--- a/pyproject.toml",
      "+++ b/pyproject.toml",
      "@@ -5,3 +5,3 @@",
      " [project]",
      '-requires-python = ">=3.10"',
      '+requires-python = ">=3.11"',
      "",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(extractVersionChanges(files[0]!)).toEqual([
      {
        file: "pyproject.toml",
        key: "python",
        from: ">=3.10",
        to: ">=3.11",
        staleNumbers: ["3.10"],
      },
    ]);
  });
});
