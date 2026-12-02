import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { extractIdentifiers } from "../src/diff.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { fileDiff } from "./helpers.ts";

const names = (line: string) => extractIdentifiers(line, { flags: "definitions" }).map((i) => i.name);

describe("removed shell flags in docs", () => {
  test("removing a quoted or spaced shell case arm still flags docs that name it", () => {
    for (const arm of ['  "--dry-run") DRY=1 ;;', "  --dry-run ) DRY=1 ;;", "  '--dry-run'|-n) DRY=1 ;;"]) {
      const repo = snapshotFromRecord({ "scripts/run.sh": 'case "$1" in\nesac\n', "README.md": "Pass `--dry-run` to preview.\n" });
      const diff = fileDiff("scripts/run.sh", [arm], []);
      const kinds = analyzeDeterministic(diff, repo).findings.map((f) => f.kind);
      expect(kinds).toContain("removed-identifier-documented");
    }
  });

  test("removing a positional comparison still flags the README", () => {
    const repo = snapshotFromRecord({ "scripts/run.sh": "echo hi\n", "README.md": "Pass `--dry-run` to preview.\n" });
    const diff = fileDiff("scripts/run.sh", ['if [ "$1" = "--dry-run" ]; then DRY=1; fi'], []);
    expect(analyzeDeterministic(diff, repo).findings.map((f) => f.kind)).toContain("removed-identifier-documented");
  });

  test("dropping a tool flag from a workflow doesn't flag docs that use the tool", () => {
    const repo = snapshotFromRecord({ ".github/workflows/ci.yml": "      - run: git diff\n", "README.md": "Run `git diff --no-ext-diff` to see changes.\n" });
    const diff = fileDiff(".github/workflows/ci.yml", ["      - run: git diff --no-ext-diff"], ["      - run: git diff"]);
    expect(analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "removed-identifier-documented")).toEqual([]);
  });
});

describe("shell flag definitions", () => {
  test("a flag at the end of a command substitution is not a definition", () => {
    const ids = extractIdentifiers('out=$(git diff --no-ext-diff)', { flags: "definitions" });
    expect(ids.filter((i) => i.kind === "flag")).toEqual([]);
    expect(extractIdentifiers('  "--dry-run" | -n ) x ;;', { flags: "definitions" }).map((i) => i.name)).toContain("--dry-run");
  });

  test("mixed and inline case arms define flags", () => {
    expect(extractIdentifiers("  --color|color) C=1 ;;", { flags: "definitions" }).map((i) => i.name)).toContain("--color");
    expect(extractIdentifiers('case "$1" in --dry-run) DRY=1 ;;', { flags: "definitions" }).map((i) => i.name)).toContain("--dry-run");
  });

  test("positional comparisons and glob case arms define flags", () => {
    const names = (line: string) => extractIdentifiers(line, { flags: "definitions" }).map((i) => i.name);
    expect(names('if [ "$1" = "--dry-run" ]; then')).toContain("--dry-run");
    expect(names('[[ $arg == --verbose ]] && V=1')).toContain("--verbose");
    expect(names('case "$1" in --color|colour*) C=1 ;;')).toContain("--color");
    expect(names("git diff --no-ext-diff")).toEqual([]);
  });

  test("case arms take only complete literal flags", () => {
    expect(names("  --color[0-9]) C=1 ;;")).toEqual([]);
    expect(names("  --color|colour*) C=1 ;;")).toEqual(["--color"]);
  });

  test("only real shell tests against a complete flag count", () => {
    expect(names("printf '%s\\n' '$arg == --dry-run'")).toEqual([]);
    expect(names('[ "$1" = "--dry-run_mode" ]')).toEqual([]);
    expect(names('test "$opt" != --quiet')).toContain("--quiet");
  });

  test("every comparison in a compound test counts", () => {
    expect(names('if [[ "$1" == --dry-run || "$1" == --preview ]]; then')).toEqual(["--dry-run", "--preview"]);
  });

  test("flags with uppercase letters keep their spelling", () => {
    expect(names('[ "$1" = --noColor ]')).toEqual(["--noColor"]);
    expect(names("  --noColor) C=0 ;;")).toEqual(["--noColor"]);
  });

  test("a single-quoted flag operand still counts", () => {
    expect(names(`[ "$1" = '--dry-run' ]`)).toEqual(["--dry-run"]);
  });

  test("comparisons outside the test, such as in a comment, don't count", () => {
    expect(names('[ "$1" = --dry-run ] # $arg == --preview')).toEqual(["--dry-run"]);
    expect(names('[ "$1" = --dry-run ] && echo "$arg == --preview"')).toEqual(["--dry-run"]);
    expect(names("echo '[[ $1 == --fake ]]'")).toEqual([]);
  });

  test("a single-quoted left side is a literal, not an argument", () => {
    expect(names(`[[ '$arg' == --preview ]]`)).toEqual([]);
  });

  test("escaped quotes don't throw off the rest of the line", () => {
    expect(names(`printf '%s\\n' "\\""; [ "$1" = --dry-run ]`)).toEqual(["--dry-run"]);
  });

  test("a pipe inside [[ ]] doesn't end the test", () => {
    expect(names('[[ $arg =~ ^(on|off)$ && "$1" == --dry-run ]]')).toEqual(["--dry-run"]);
  });

  test("escaped brackets aren't test delimiters", () => {
    expect(names(`printf '%s\\n' \\[\\[ "$arg" == --preview \\]\\]`)).toEqual([]);
    expect(names(`[[ "$arg" == \\]\\] || "$1" == --dry-run ]]`)).toEqual(["--dry-run"]);
  });

  test("a test must start a command", () => {
    expect(names(`printf '%s\\n' [[ | printf '%s\\n' "$arg" == --preview`)).toEqual([]);
    expect(names('if [[ "$1" == --dry-run ]]; then')).toEqual(["--dry-run"]);
    expect(names('x=1; [ "$1" = --a ] && [ "$2" = --b ]')).toEqual(["--a", "--b"]);
    expect(names('! test "$opt" = --quiet')).toEqual(["--quiet"]);
  });

  test("an escaped dollar on the left doesn't expand", () => {
    expect(names("[[ $\\arg == --preview ]]")).toEqual([]);
  });

  test("tests after a case pattern or a command prefix still count", () => {
    expect(names('  compat) [ "$1" = --dry-run ] && dry_run=1 ;;')).toEqual(["--dry-run"]);
    expect(names('if command test "$1" = --dry-run; then')).toEqual(["--dry-run"]);
  });
});

describe("shell flag parsing stays linear", () => {
  test("long variable names don't backtrack", () => {
    const line = `$${"arg".repeat(40_000)}`;
    const start = performance.now();
    names(line);
    expect(performance.now() - start).toBeLessThan(200);
  });

  test("long argument tests under the line cap stay fast", () => {
    const line = `[ "$${"arg".repeat(1_300)}" = --dry-run ]`;
    const start = performance.now();
    expect(names(line)).toEqual(["--dry-run"]);
    expect(performance.now() - start).toBeLessThan(50);
  });

  test("whitespace runs near case arms stay linear", () => {
    for (const line of [" ".repeat(3990) + "x", `case "$1" in${" ".repeat(3970)}x`]) {
      const start = performance.now();
      for (let i = 0; i < 20; i++) names(line);
      expect((performance.now() - start) / 20).toBeLessThan(2);
    }
  });

  test("a long line of shell tokens stays linear", () => {
    const line = "[[ " + '"$1" == --a || '.repeat(240) + "]]";
    const start = performance.now();
    for (let i = 0; i < 20; i++) names(line);
    expect((performance.now() - start) / 20).toBeLessThan(2);
  });
});
