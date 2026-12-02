import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findDefinitionLine, indexRepo, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { isNonProductFile, triageReport } from "../src/triage.ts";
import { answering, git } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

function trackedRepo(files: Record<string, string>): RepoIndex {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-product-"));
  if (git(root, "init", "-q").status !== 0) throw new Error("git init failed in test fixture");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
    git(root, "add", rel);
  }
  return indexRepo(root);
}

describe("definitions with TypeScript type literals and Python docstrings", () => {
  test("a parameter type literal with semicolons still defines the method", () => {
    const content = ["export class Parser {", "  parse(input: { text: string; strict: boolean }) {", "    return input.text;", "  }", "}", ""].join("\n");
    expect(findDefinitionLine(content, "parse", "src/parser.ts")).toBe(2);
    const nested = ["function check(opts: { a: { b: string; c: number }; d: boolean }): boolean {", "  return opts.d;", "}", ""].join("\n");
    expect(findDefinitionLine(nested.replace("function check", "  check"), "check", "src/check.ts")).toBe(1);
  });

  test("a call statement still can't borrow a later block's brace", () => {
    expect(findDefinitionLine(["parse(input);", "if (ok) {", "}", ""].join("\n"), "parse", "src/a.ts")).toBeNull();
    expect(findDefinitionLine(["parse({ text: input });", "{", "}", ""].join("\n"), "parse", "src/a.ts")).toBeNull();
    expect(findDefinitionLine(["parse(a); run(b) {", "}", ""].join("\n"), "parse", "src/a.ts")).toBeNull();
  });

  test.each(['"""', "'''"])("a def inside a %s docstring never defines the name", (quote) => {
    const content = [
      "def handler(raw):",
      `    ${quote}Parse a message.`,
      "",
      "    def parse_message(raw):",
      "        return raw",
      `    ${quote}`,
      "    return raw",
      "",
      "def parse_message(raw):",
      "    return raw.split()",
      "",
    ].join("\n");
    expect(findDefinitionLine(content, "parse_message", "pkg/messages.py")).toBe(9);
    expect(findDefinitionLine(content.split("\n").slice(0, 8).join("\n"), "parse_message", "pkg/messages.py")).toBeNull();
    // A JavaScript file has no triple-quoted strings, so its handling doesn't change.
    expect(findDefinitionLine("function parse_message() {}\n", "parse_message", "src/a.js")).toBe(1);
  });
});

describe("fast track product-code check", () => {
  test("files the project doesn't ship are non-product, and a package named integration is product code", () => {
    expect(isNonProductFile("internal/integration/adapter.go")).toBe(false);
    expect(isNonProductFile("src/server.ts")).toBe(false);
    expect(isNonProductFile("integration/foo_test.go")).toBe(true);
    expect(isNonProductFile("test/server.test.ts")).toBe(true);
    expect(isNonProductFile("docs/example.ts")).toBe(true);
    expect(isNonProductFile("api/service.pb.go")).toBe(true);
    expect(isNonProductFile("vendor/github.com/x/y.go")).toBe(true);
  });

  const report = (file: string, line: number) =>
    parseReport(
      [
        "# Unbounded body read",
        "",
        `\`Adapt()\` in ${file}:${line} reads the whole request body without a limit, so a large request exhausts memory.`,
        "",
        "## Steps to reproduce",
        "",
        "```sh",
        "curl -s -X POST --data-binary @big.bin http://localhost:8080/adapt",
        "```",
        "",
        "Observed output:",
        "",
        "```",
        "fatal error: runtime: out of memory",
        "```",
      ].join("\n"),
      { id: "probe" },
    );
  const goFile = ["package integration", "", "func Adapt(r *http.Request) ([]byte, error) {", "\treturn io.ReadAll(r.Body)", "}", ""].join("\n");

  test("a shipped Go package under internal/integration/ can fast-track", async () => {
    const idx = trackedRepo({ "go.mod": "module example.com/app\n", "internal/integration/adapter.go": goFile });
    const parsed = report("internal/integration/adapter.go", 4);
    const result = await triageReport({ report: parsed, facts: verifyReport(parsed, idx, null), policy: null, repo: idx }, { runner: answering(), mode: "stub" });
    expect(codes(result)).not.toContain("fast-track-needs-product-code");
    expect(result.lane).toBe("fast-track-maintainer");
  });

  test("an explicit Go test file under integration/ is still blocked", async () => {
    const idx = trackedRepo({ "go.mod": "module example.com/app\n", "integration/foo_test.go": goFile });
    const parsed = report("integration/foo_test.go", 4);
    const result = await triageReport({ report: parsed, facts: verifyReport(parsed, idx, null), policy: null, repo: idx }, { runner: answering(), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-product-code");
  });
});
