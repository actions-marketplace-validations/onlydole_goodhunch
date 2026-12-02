import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexRepo, parseReport, verifyReport } from "../src/deterministic.ts";
import { renderTemplate } from "../src/templates.ts";
import { fromText, git, gitRepo, repo } from "./helpers.ts";

describe("paths must match what the report cites", () => {
  test("relative paths need an exact match and the extension must end the token", () => {
    const { facts, report } = fromText("See absent-directory/src/query.ts and src/query.ts.backup here.");
    expect(facts.paths.find((p) => p.path === "absent-directory/src/query.ts")?.status).toBe("missing");
    expect(report.citedPaths.some((p) => p.path === "src/query.ts")).toBe(false);
  });
});

describe("cited lines must be checked to count as verified", () => {
  test("an unreadable file with a cited line is not verified", () => {
    const unreadable = { ...repo, read: (p: string) => (p === "src/query.ts" ? null : repo.read(p)) };
    const report = parseReport("Bug at src/query.ts:3", { id: "x" });
    const facts = verifyReport(report, unreadable, null);
    expect(facts.summary.allCitationsVerified).toBe(false);
    expect(facts.signals.map((s) => s.code)).toContain("line-unchecked");
  });

  test("a valid line and an impossible range on the same file are both kept", () => {
    const { facts, policy: p } = fromText("Bug at src/query.ts:1 and again at src/query.ts:1-999.");
    expect(facts.paths.filter((c) => c.path === "src/query.ts")).toHaveLength(2);
    expect(facts.summary.allCitationsVerified).toBe(false);
    const md = renderTemplate(
      {
        schemaVersion: 2,
        reportId: "x",
        mode: "stub",
        lane: "request-repro-template",
        decidedBy: "jev",
        band: "clear",
        bandReason: null,
        thresholds: { low: 0.35, high: 0.7 },
        reasons: [],
        jev: null,
        failure: null,
        context: null,
        cost: { model: null, latencyMs: null, inputTokens: null, outputTokens: null, estimatedCostUsd: null, tokenSource: "none", requestId: null, calls: 0 },
        xray: null,
      },
      facts,
      p,
    ).markdown;
    expect(md).toContain("line 1-999 is past the end of the file");
  });
});

describe("qualified symbols need every segment", () => {
  test("UnknownNamespace.parseQuery is missing even though parseQuery exists", () => {
    const { facts } = fromText("The `UnknownNamespace.parseQuery()` call is unsafe.");
    expect(facts.symbols.find((s) => s.name === "UnknownNamespace.parseQuery")?.status).toBe("missing");
  });
});

describe("JSON fields and single stack frames keep their evidence", () => {
  test("summary and description both survive, and array steps become a list", () => {
    const report = parseReport(
      JSON.stringify({ title: "T", summary: "short summary", description: "see src/static.ts:6", steps_to_reproduce: ["curl one", "curl two"] }),
      { id: "x", format: "json" },
    );
    expect(report.text).toContain("short summary");
    expect(report.text).toContain("see src/static.ts:6");
    expect(report.text).toContain("1. curl one\n2. curl two");
    expect(report.citedPaths.some((p) => p.path === "src/static.ts")).toBe(true);
  });

  test("a single Node frame in a log block is extracted", () => {
    const report = parseReport("Crash\n\n```\nRangeError: x\n    at assignPath (src/query.ts:24:3)\n```", { id: "x" });
    expect(report.citedPaths.map((p) => p.path)).toContain("src/query.ts");
    expect(report.symbols.map((s) => s.name)).toContain("assignPath");
  });
});

describe("backticked paths with spaces", () => {
  test("keeps the full path", () => {
    const report = parseReport("See `pkg/spaced name.ts:1` for the bug.", { id: "x" });
    expect(report.citedPaths.map((p) => p.path)).toEqual(["pkg/spaced name.ts"]);
    expect(report.citedPaths[0]?.line).toBe(1);
  });
});

describe("backticked spaced paths keep columns and absolute prefixes", () => {
  test("line and column suffix", () => {
    const report = parseReport("See `pkg/spaced name.ts:12:9`.", { id: "x" });
    expect(report.citedPaths.map((p) => [p.path, p.line])).toEqual([["pkg/spaced name.ts", 12]]);
  });

  test("absolute spaced path", () => {
    const report = parseReport("See `/srv/my app/pkg/spaced name.ts#L4`.", { id: "x" });
    expect(report.citedPaths.map((p) => [p.path, p.line])).toEqual([["/srv/my app/pkg/spaced name.ts", 4]]);
  });
});

describe("backticked ordinary paths keep nearby line ranges", () => {
  test("`pkg/app.ts` at lines 12-15", () => {
    const report = parseReport("See `pkg/app.ts` at lines 12-15.", { id: "x" });
    expect(report.citedPaths.map((p) => [p.path, p.line, p.lineEnd])).toEqual([["pkg/app.ts", 12, 15]]);
  });
});

describe("absolute citations to root-level files", () => {
  test("a basename-only match is unknown, never verified and never absent", () => {
    const root = gitRepo();
    writeFileSync(join(root, "server.ts"), "export const s = 1;\n");
    git(root, "add", "server.ts");
    const facts = verifyReport(parseReport("Crash at /workspace/server.ts:1", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]?.status).toBe("unindexed");
    expect(facts.summary.allCitationsVerified).toBe(false);
    expect(facts.summary.allCitationsMissing).toBe(false);
  });

  test("two matching trailing segments still verify", () => {
    const root = gitRepo();
    const facts = verifyReport(parseReport("Crash at /workspace/src/app.ts:1", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]?.status).toBe("found");
    expect(facts.paths[0]?.resolvedPath).toBe("src/app.ts");
  });

  test("an ambiguous basename is unindexed, never missing", () => {
    const root = gitRepo();
    writeFileSync(join(root, "app.ts"), "export const a = 1;\n");
    git(root, "add", "app.ts");
    const facts = verifyReport(parseReport("Crash at /workspace/other/app.ts:1", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]?.status).toBe("unindexed");
  });

  test("Windows drive paths count as absolute", () => {
    const root = gitRepo();
    writeFileSync(join(root, "server.ts"), "export const s = 1;\n");
    git(root, "add", "server.ts");
    const report = parseReport("Crash at `C:\\build\\server.ts:1`", { id: "x" });
    const facts = verifyReport(report, indexRepo(root), null);
    expect(report.citedPaths[0]?.path).toBe("/build/server.ts");
    expect(facts.paths[0]?.status).toBe("unindexed");
  });
});

describe("absolute suffix matching counts opaque candidates", () => {
  test("an opaque tracked file with the matching suffix keeps the citation unknown", () => {
    const root = gitRepo();
    mkdirSync(join(root, "src", "native"));
    writeFileSync(join(root, "src", "native", "demo.ts"), "export const d = 1;\n");
    git(root, "add", "src/native/demo.ts");
    rmSync(join(root, "src", "native", "demo.ts"));
    const report = parseReport("Crash at /build/native/demo.ts:1", { id: "x" });
    expect(verifyReport(report, indexRepo(root), null).paths[0]?.status).toBe("unindexed");
    mkdirSync(join(root, "other", "native"), { recursive: true });
    writeFileSync(join(root, "other", "native", "demo.ts"), "export const o = 1;\n");
    git(root, "add", "other/native/demo.ts");
    expect(verifyReport(report, indexRepo(root), null).paths[0]?.status).toBe("unindexed");
  });

  test("a gitlink hides content, so an unmatched absolute citation is unknown", () => {
    const root = gitRepo();
    const sha = git(root, "hash-object", "-w", "--stdin").stdout.trim() || "0".repeat(40);
    git(root, "update-index", "--add", "--cacheinfo", `160000,${sha},vendored`);
    const report = parseReport("Crash at /build/deep/nowhere.ts:1", { id: "x" });
    expect(verifyReport(report, indexRepo(root), null).paths[0]?.status).toBe("unindexed");
  });
});

describe("unquoted Windows paths keep their directories", () => {
  test("C:\\build\\server.ts stays absolute and basename-only", () => {
    const root = gitRepo();
    writeFileSync(join(root, "server.ts"), "export const s = 1;\n");
    git(root, "add", "server.ts");
    const report = parseReport("Crash at C:\\build\\server.ts:1", { id: "x" });
    expect(report.citedPaths.map((p) => p.path)).toEqual(["/build/server.ts"]);
    expect(verifyReport(report, indexRepo(root), null).paths[0]?.status).toBe("unindexed");
  });

  test("relative backslash paths resolve", () => {
    const root = gitRepo();
    const report = parseReport("See src\\app.ts:1 for the handler.", { id: "x" });
    expect(report.citedPaths.map((p) => [p.path, p.line])).toEqual([["src/app.ts", 1]]);
    expect(verifyReport(report, indexRepo(root), null).paths[0]?.status).toBe("found");
  });
});

function cRepo(files: Record<string, string>, origin?: string): string {
  const root = gitRepo();
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
    git(root, "add", path);
  }
  if (origin !== undefined) git(root, "remote", "add", "origin", origin);
  return root;
}

describe("eval bug 1: bare file names resolve to a unique tracked file", () => {
  test("`url.c:3` resolves to lib/url.c and its line is checked", () => {
    const root = cRepo({ "lib/url.c": "int a;\nint b;\nstatic int parseurl(void) { return 0; }\n" });
    const facts = verifyReport(parseReport("In `url.c:3`, parseurl() trusts the host.", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]).toMatchObject({ status: "found", resolvedPath: "lib/url.c", resolution: "basename", lineInRange: true });
  });

  test("a name many files share, like Chart.yaml, is ambiguous, never missing", () => {
    const root = cRepo({ "a/Chart.yaml": "name: a\n", "b/Chart.yaml": "name: b\n" });
    const facts = verifyReport(parseReport("A malicious `Chart.yaml` sets the name.", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]).toMatchObject({ status: "ambiguous", candidates: 2 });
    expect(facts.summary.absent).toBe(0);
    expect(facts.summary.allCitationsMissing).toBe(false);
  });

  test("a partial path resolves when it is the unique tail of a tracked file", () => {
    const root = cRepo({ "packages/server/src/streamable.ts": "export const s = 1;\n" });
    const facts = verifyReport(parseReport("See src/streamable.ts for the bug.", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]).toMatchObject({ status: "found", resolvedPath: "packages/server/src/streamable.ts", resolution: "suffix" });
  });
});

describe("eval bug 2: a call is not a file", () => {
  test("`express.json()` is a symbol, not the path express.json", () => {
    const report = parseReport("A body parser such as `express.json()` does not protect you, and neither does express.json() here.", { id: "x" });
    expect(report.citedPaths).toEqual([]);
    expect(report.symbols.map((s) => s.name)).toContain("express.json");
  });
});

describe("eval bug 3: a backticked command is not a path", () => {
  test("`python redirect_server.py` yields no spaced path, and its script is the reporter's file", () => {
    const report = parseReport("1. Start the server: `python redirect_server.py`\n2. Then see redirect_server.py output.", { id: "x" });
    expect(report.citedPaths.map((p) => p.path)).toEqual(["redirect_server.py"]);
    expect(report.reporterFiles).toContain("redirect_server.py");
    const facts = verifyReport(report, repo, null);
    expect(facts.paths[0]?.status).toBe("reporter-file");
  });
});

describe("eval bug 4: diff headers, system includes, and repo-name prefixes", () => {
  test("a/ and b/ diff prefixes are dropped, in prose and in a diff fence", () => {
    const prose = parseReport("Diff:\n\n--- a/lib/http2.c\n+++ b/lib/http2.c\n", { id: "x" });
    expect(prose.citedPaths.map((p) => p.path)).toEqual(["lib/http2.c"]);
    const fenced = parseReport("```diff\ndiff --git a/lib/ws.c b/lib/ws.c\n--- a/lib/ws.c\n+++ b/lib/ws.c\n```", { id: "x" });
    expect(fenced.citedPaths.map((p) => p.path)).toEqual(["lib/ws.c"]);
  });

  test("an unfenced #include <stdio.h> is not a repository citation", () => {
    const report = parseReport('#include <stdio.h>\n#include <string.h>\n#include "urldata.h"\nstatic char *wssl_strerror(void) {}', { id: "x" });
    expect(report.citedPaths.map((p) => p.path)).toEqual(["urldata.h"]);
  });

  test("a leading project name from the origin URL is dropped", () => {
    const root = cRepo({ "packages/OS400/os400sys.c": "int x;\n" }, "https://github.com/curl/curl.git");
    const facts = verifyReport(parseReport("File: curl/packages/OS400/os400sys.c", { id: "x" }), indexRepo(root), null);
    expect(facts.paths[0]).toMatchObject({ status: "found", resolvedPath: "packages/OS400/os400sys.c", resolution: "repo-prefix" });
  });
});

describe("eval bug 5: the reporter's own files are not missing repository files", () => {
  test("a compiled PoC, a script, and an attached patch never count as citations", () => {
    const text = [
      "Save the following as `poc.c` and compile it with `gcc poc.c -o poc`.",
      "",
      "## Attachments",
      "",
      "1. `rogue_ldap.py` - fake LDAP server",
      "2. `fix_cookie_uaf.patch` - Security patch",
    ].join("\n");
    const report = parseReport(text, { id: "x" });
    expect(report.symbols.map((s) => s.name)).not.toContain("fix_cookie_uaf.patch");
    const facts = verifyReport(report, repo, null);
    for (const name of ["poc.c", "rogue_ldap.py"]) expect(facts.paths.find((p) => p.path === name)?.status).toBe("reporter-file");
    expect(facts.summary.citations).toBe(0);
    expect(facts.summary.absent).toBe(0);
  });
});

describe("eval bug 6: Rust paths, C member access, and plain backticked names", () => {
  test("`goose::session::import_session` and `Agent::run()` keep their full paths and resolve", () => {
    const root = cRepo({
      "crates/goose/src/session/mod.rs": "pub fn import_session(p: &str) -> Result<()> { Ok(()) }\n",
      "crates/goose/src/agents/agent.rs": "impl Agent {\n    pub async fn run(&self) {}\n}\n",
    });
    const report = parseReport("The bug is in `goose::session::import_session` and `Agent::run()`.", { id: "x" });
    expect(report.symbols.map((s) => s.name)).toEqual(["goose::session::import_session", "Agent::run"]);
    const facts = verifyReport(report, indexRepo(root), null);
    expect(facts.symbols.map((s) => s.status)).toEqual(["found", "found"]);
    expect(facts.symbols[0]?.definedIn).toEqual(["crates/goose/src/session/mod.rs"]);
  });

  test("C member access inside a code span yields a symbol", () => {
    const root = cRepo({ "lib/cookie.c": "void f(struct Cookie *co) {\n  co->expires += now;\n}\n" });
    const report = parseReport("the check `co->expires += now` overflows", { id: "x" });
    expect(report.symbols.map((s) => s.name)).toEqual(["co->expires"]);
    expect(verifyReport(report, indexRepo(root), null).symbols[0]?.status).toBe("found");
  });

  test("a plain backticked lowercase name counts only once the repository defines it", () => {
    const root = cRepo({ "src/tool_getparam.c": "ParameterError getparameter(const char *flag) { return 0; }\n" });
    const idx = indexRepo(root);
    const defined = verifyReport(parseReport("processed by the `getparameter` function", { id: "x" }), idx, null);
    expect(defined.symbols[0]).toMatchObject({ name: "getparameter", weak: true, status: "found" });
    expect(defined.summary.citations).toBe(1);
    const absent = verifyReport(parseReport("set the `password` field", { id: "x" }), idx, null);
    expect(absent.symbols[0]).toMatchObject({ name: "password", weak: true, status: "missing" });
    expect(absent.summary.citations).toBe(0);
    expect(absent.signals.map((s) => s.code)).not.toContain("missing-symbol");
  });
});
