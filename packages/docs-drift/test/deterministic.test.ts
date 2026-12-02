import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { analyzeDeterministic } from "../src/deterministic.ts";
import {
  extractIdentifiers,
  extractStringLiterals,
  extractValueChanges,
  extractVersionChanges,
  parseUnifiedDiff,
  removedTokens,
} from "../src/diff.ts";
import { extractLinks, fencedLineMask, findMentions, isDocPath, resolveDocTarget, splitSections } from "../src/markdown.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { CASES, fileDiff } from "./helpers.ts";

describe("unified diff parsing", () => {
  test("parses renames, deletions, additions, and line numbers", () => {
    const diff = [
      "diff --git a/old.md b/new.md",
      "similarity index 100%",
      "rename from old.md",
      "rename to new.md",
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-export const A = 1;",
      "-export const B = 2;",
      "diff --git a/q.sql b/q.sql",
      "--- a/q.sql",
      "+++ b/q.sql",
      "@@ -3,3 +3,3 @@ select",
      " a",
      "-- removed sql comment",
      "+-- added sql comment",
      " b",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ["new.md", "renamed"],
      ["gone.ts", "deleted"],
      ["q.sql", "modified"],
    ]);
    expect(files[0]!.oldPath).toBe("old.md");
    const sql = files[2]!.hunks[0]!.lines;
    expect(sql.map((l) => l.kind)).toEqual(["context", "remove", "add", "context"]);
    expect(sql[1]!.text).toBe("- removed sql comment");
    expect(sql[2]!.newLine).toBe(4);
  });

  test("parses the committed fixture diffs", () => {
    const files = parseUnifiedDiff(loadFixtureCase(join(CASES, "lantern-image-moved")).diff);
    expect(files.map((f) => `${f.status}:${f.oldPath}->${f.path}`)).toEqual([
      "renamed:docs/img/old-dashboard.png->docs/assets/dashboard.png",
      "modified:docs/index.md->docs/index.md",
    ]);
  });

  test("git C-quoted paths are decoded", () => {
    const diff = [
      'diff --git "a/docs/img/caf\\303\\251.png" "b/docs/img/caf\\303\\251.png"',
      "deleted file mode 100644",
      "index 1234567..0000000",
      'Binary files "a/docs/img/caf\\303\\251.png" and /dev/null differ',
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => [f.path, f.status])).toEqual([["docs/img/café.png", "deleted"]]);
    const repo = snapshotFromRecord({ "docs/ui.md": "![x](img/café.png)", "src/a.ts": "x" });
    expect(analyzeDeterministic(diff, repo).findings).toEqual([
      expect.objectContaining({ kind: "missing-image", doc: "docs/ui.md", context: expect.objectContaining({ removedByPr: "deleted" }) }),
    ]);
  });

  test("rename paths keep trailing spaces and quoted emoji decode correctly", () => {
    const files = parseUnifiedDiff(
      ["diff --git a/old.png  b/new.png", "similarity index 100%", "rename from old.png ", 'rename to "new\u{1F4F7}.png"'].join("\n"),
    );
    expect(files[0]!.oldPath).toBe("old.png ");
    expect(files[0]!.path).toBe("new\u{1F4F7}.png");
  });
});

describe("identifier extraction", () => {
  test("finds flags, env vars, and constants", () => {
    const ids = extractIdentifiers('const port = process.env.APP_PORT ?? env("LOG_LEVEL"); run("--out-dir", MAX_RETRIES)');
    expect(ids).toContainEqual({ kind: "flag", name: "--out-dir" });
    expect(ids).toContainEqual({ kind: "env", name: "APP_PORT" });
    expect(ids).toContainEqual({ kind: "env", name: "LOG_LEVEL" });
    expect(ids).toContainEqual({ kind: "constant", name: "MAX_RETRIES" });
  });

  test("finds Go, cobra, and clap flag definitions spelled without dashes", () => {
    expect(extractIdentifiers('logFormat := flag.String("log-format", "text", "")')).toContainEqual({ kind: "flag", name: "--log-format" });
    expect(extractIdentifiers('cmd.Flags().BoolVar(&dry, "dry-run", false, "")')).toContainEqual({ kind: "flag", name: "--dry-run" });
    expect(extractIdentifiers('Arg::new("x").long("config-path")')).toContainEqual({ kind: "flag", name: "--config-path" });
    expect(extractIdentifiers('envInt("BEACON_PORT", 8080)')).toContainEqual({ kind: "env", name: "BEACON_PORT" });
  });

  test("skips CSS custom properties when flags are off", () => {
    expect(extractIdentifiers("  --text-muted: #4b5563;", { flags: "none" })).toEqual([]);
  });

  test("keeps human-facing string literals and drops identifiers and paths", () => {
    expect(extractStringLiterals('{t("Save changes")} className="btn-primary" import("./x.ts")')).toEqual(["Save changes"]);
  });

  test("pairs value and version changes", () => {
    const files = parseUnifiedDiff(loadFixtureCase(join(CASES, "beacon-port-default")).diff);
    const values = files.flatMap(extractValueChanges);
    expect(values).toHaveLength(1);
    expect(values[0]!.staleValues).toEqual(["8080"]);
    expect(values[0]!.identifiers).toContain("BEACON_PORT");

    const node = parseUnifiedDiff(loadFixtureCase(join(CASES, "tidepool-node-20")).diff);
    const versions = node.flatMap(extractVersionChanges);
    expect(versions).toEqual([
      { file: "package.json", key: "node", from: ">=18", to: ">=20", staleNumbers: ["18"] },
    ]);
  });

  test("removed tokens exclude anything re-added elsewhere in the diff", () => {
    const files = parseUnifiedDiff(loadFixtureCase(join(CASES, "lantern-agents-scripts")).diff);
    const tokens = removedTokens(files);
    expect(tokens.has("lint")).toBe(true);
    expect(tokens.has("vitest")).toBe(false);
  });
});

describe("markdown helpers", () => {
  test("classifies doc paths", () => {
    expect(isDocPath("README.md")).toBe(true);
    expect(isDocPath("packages/a/AGENTS.md")).toBe(true);
    expect(isDocPath("docs/guide/setup.mdx")).toBe(true);
    expect(isDocPath("CHANGELOG.md")).toBe(false);
    expect(isDocPath("src/notes.md")).toBe(false);
  });

  test("extracts local links outside code and resolves them", () => {
    const md = [
      "![Shot](img/a.png) [Guide](../guide.md#setup) [Site](https://example.com)",
      "`[not](a-link.md)`",
      "```",
      "![nope](img/b.png)",
      "```",
      '<img src="img/c.png" width="200">',
      "[ref]: ./ref.md",
    ].join("\n");
    const links = extractLinks(md);
    expect(links.map((l) => [l.target, l.line, l.isImage])).toEqual([
      ["img/a.png", 1, true],
      ["../guide.md#setup", 1, false],
      ["https://example.com", 1, false],
      ["img/c.png", 6, true],
      ["./ref.md", 7, false],
    ]);
    expect(resolveDocTarget("docs/ui/tour.md", "../guide.md#setup")).toBe("docs/guide.md");
    expect(resolveDocTarget("docs/tour.md", "/README.md")).toBe("README.md");
    expect(resolveDocTarget("README.md", "../outside.md")).toBeNull();
    expect(resolveDocTarget("docs/a.md", "my%20file.md")).toBe("docs/my file.md");
  });

  test("finds whole-token mentions and honors the ignore marker", () => {
    const md = "Use `--out-dir dist`.\nUse --out-dirs too.\n<!-- docs-drift-ignore -->\nOld: --out-dir";
    const mentions = findMentions(md, "--out-dir");
    expect(mentions.map((m) => [m.line, m.inCode, m.ignored])).toEqual([
      [1, true, false],
      [4, false, true],
    ]);
  });

  test("splits sections by heading and merges when there are too many", () => {
    const md = "intro\n# A\na\n## B\nb\n```\n# not a heading\n```\n# A\nagain";
    expect(splitSections("d.md", md).map((s) => s.id)).toEqual(["d.md#preamble", "d.md#a", "d.md#b", "d.md#a-1"]);
    expect(splitSections("d.md", md, 2).map((s) => s.id)).toEqual(["d.md#preamble+a", "d.md#b+a-1"]);
    expect(splitSections("d.md", md, 1).map((s) => s.id)).toEqual(["d.md#preamble+a+b+a-1"]);
  });

  test("links inside HTML comments are ignored and srcset candidates are split", () => {
    const md = '<!-- [old](gone.md) -->\n<!--\n![x](gone.png)\n-->\n<img srcset="a.png 1x, b.png 2x" src="c.png">';
    expect(extractLinks(md).map((l) => [l.target, l.line])).toEqual([
      ["a.png", 5],
      ["b.png", 5],
      ["c.png", 5],
    ]);
  });

  test("comment markers inside code do not hide later links", () => {
    const md = "```html\n<!--\n```\n[Guide](guide.md)\n`<!--` then [Two](two.md)";
    expect(extractLinks(md).map((l) => l.target)).toEqual(["guide.md", "two.md"]);
  });

  test("srcset URLs keep commas, and data URLs are skipped intact", () => {
    const md = '<img srcset="img/a,b.png 1x, img/large.png 2x">\n<img srcset="data:image/png;base64,AAA= 1x, img/c.png 2x">';
    expect(extractLinks(md).map((l) => l.target)).toEqual(["img/a,b.png", "img/large.png", "data:image/png;base64,AAA=", "img/c.png"]);
  });

  test("fences inside comments and multi-line code spans do not hide links", () => {
    const md = "<!--\n```\n-->\n\n[Guide](guide.md)\n\nSee `a\n<!--` here and [Two](two.md)\n`[not](a.md)`";
    expect(extractLinks(md).map((l) => l.target)).toEqual(["guide.md", "two.md"]);
  });

  test("a fence-like line with trailing text does not close a fence", () => {
    const doc = ["```md", "[example](missing.md)", "``` not a close", "```", "", "[real](real.md)"].join("\n");
    expect(extractLinks(doc).map((l) => l.target)).toEqual(["real.md"]);
  });

  test("a backtick inside an HTML comment does not hide a later link", () => {
    const doc = ["<!-- a stray ` backtick -->", "See [real](real.md) and `code`."].join("\n");
    expect(extractLinks(doc).map((l) => l.target)).toEqual(["real.md"]);
  });

  test("a comment opener inside a code span stays literal", () => {
    const doc = "Use `<!--` to start a comment, then see [real](real.md).";
    expect(extractLinks(doc).map((l) => l.target)).toEqual(["real.md"]);
  });

  test("CRLF fences close, for tildes and backticks", () => {
    for (const fence of ["~~~", "```"]) {
      const doc = [fence, "[example](missing.md)", fence, "", "[real](real.md)"].join("\r\n");
      expect(extractLinks(doc).map((l) => l.target)).toEqual(["real.md"]);
      expect(fencedLineMask(doc.split("\n"))).toEqual([true, true, true, false, false]);
    }
  });
});

describe("deterministic analysis on fixtures", () => {
  const analyze = (id: string) => {
    const fixture = loadFixtureCase(join(CASES, id));
    return analyzeDeterministic(fixture.diff, fixture.repo);
  };

  test("reports a removed flag that a README still documents, and respects ignore markers", () => {
    const a = analyze("quarry-flag-rename");
    expect(a.identifiers.goneAtHead.map((i) => i.name)).toContain("--out-dir");
    const errors = a.findings.filter((f) => f.kind === "removed-identifier-documented");
    expect(errors.map((f) => `${f.doc}:${f.line}:${f.subject}`)).toEqual(["README.md:14:--out-dir"]);
    expect(a.candidates.map((c) => c.path)).not.toContain("docs/upgrading.md");
  });

  test("reports an image whose target was renamed by the PR", () => {
    const a = analyze("lantern-image-moved");
    expect(a.findings).toEqual([
      {
        kind: "missing-image",
        severity: "error",
        doc: "docs/ui.md",
        line: 5,
        subject: "img/old-dashboard.png",
        context: { resolved: "docs/img/old-dashboard.png", removedByPr: "renamed", movedTo: "docs/assets/dashboard.png" },
      },
    ]);
  });

  test("maps new flags to docs that document their siblings", () => {
    const a = analyze("beacon-log-format-flag");
    const readme = a.candidates.find((c) => c.path === "README.md");
    expect(readme?.reasons).toContainEqual({
      kind: "documents-sibling-identifiers",
      file: "cmd/beacon/main.go",
      documented: ["--config", "--port"],
      undocumented: ["--log-format"],
    });
    expect(a.findings).toContainEqual(
      expect.objectContaining({ kind: "new-identifier-undocumented", subject: "--log-format", severity: "notice" }),
    );
  });

  test("finds stale defaults, versions, UI strings, and removed script names", () => {
    expect(analyze("beacon-port-default").candidates.find((c) => c.path === "README.md")?.reasons).toContainEqual(
      expect.objectContaining({ kind: "mentions-stale-value", value: "8080" }),
    );
    const node = analyze("tidepool-node-20");
    expect(node.candidates.map((c) => c.path).sort()).toEqual(["CONTRIBUTING.md", "README.md"]);
    expect(node.candidates[0]!.reasons).toContainEqual(expect.objectContaining({ kind: "mentions-stale-version", from: ">=18" }));
    expect(analyze("lantern-settings-label").candidates[0]!.reasons).toContainEqual(
      expect.objectContaining({ kind: "mentions-removed-string", value: "Save changes", lines: [9] }),
    );
    expect(analyze("lantern-agents-scripts").candidates.find((c) => c.path === "AGENTS.md")?.reasons).toContainEqual(
      expect.objectContaining({ kind: "code-mentions-removed-token", token: "lint" }),
    );
  });

  test("an internal refactor produces no candidates and no findings", () => {
    const a = analyze("tidepool-internal-refactor");
    expect(a.candidates).toEqual([]);
    expect(a.findings).toEqual([]);
  });

  test("ignores pre-existing broken links in docs the PR does not touch", () => {
    const repo = snapshotFromRecord({
      "README.md": "[gone](missing.md)",
      "docs/a.md": "[gone](missing.md)",
      "src/x.ts": "export const x = 1;",
    });
    const diff = "diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-old\n+[gone](missing.md)\n";
    const a = analyzeDeterministic(diff, repo);
    expect(a.findings.map((f) => f.doc)).toEqual(["docs/a.md"]);
    expect(analyzeDeterministic(diff, repo, { allLinks: true }).findings.map((f) => f.doc)).toEqual(["docs/a.md", "README.md"]);
  });

  test("caps candidates by weight", () => {
    const fixture = loadFixtureCase(join(CASES, "tidepool-node-20"));
    const a = analyzeDeterministic(fixture.diff, fixture.repo, { maxCandidates: 1 });
    expect(a.candidates).toHaveLength(1);
    expect(a.droppedCandidates).toHaveLength(1);
  });
});

describe("deterministic analysis on synthetic diffs", () => {
  test("a Go flag still defined elsewhere at head is not reported as removed", () => {
    const repo = snapshotFromRecord({
      "cmd/a/main.go": 'out := flag.String("dest", "", "")',
      "cmd/b/main.go": 'out := flag.String("output", "", "")',
      "README.md": "Run `b --output dist`.",
    });
    const diff = [
      "diff --git a/cmd/a/main.go b/cmd/a/main.go",
      "--- a/cmd/a/main.go",
      "+++ b/cmd/a/main.go",
      "@@ -1 +1 @@",
      '-out := flag.String("output", "", "")',
      '+out := flag.String("dest", "", "")',
    ].join("\n");
    const a = analyzeDeterministic(diff, repo);
    expect(a.identifiers.goneAtHead.map((i) => i.name)).not.toContain("--output");
    expect(a.findings.filter((f) => f.kind === "removed-identifier-documented")).toEqual([]);
  });

  test("a .python-version change points at docs that name the old Python", () => {
    const repo = snapshotFromRecord({ ".python-version": "3.12\n", "docs/setup.md": "# Setup\n\nInstall Python 3.11 first.\n" });
    const diff = ["diff --git a/.python-version b/.python-version", "--- a/.python-version", "+++ b/.python-version", "@@ -1 +1 @@", "-3.11", "+3.12", ""].join("\n");
    const candidate = analyzeDeterministic(diff, repo).candidates.find((c) => c.path === "docs/setup.md");
    expect(candidate?.reasons.some((r) => r.kind === "mentions-stale-version")).toBe(true);
  });

  test("a notice takes its kind and file from shipped code", () => {
    const repo = snapshotFromRecord({ "README.md": "# Tool\n" });
    const diff = fileDiff("src/config.ts", [], ['export const LOG_LEVEL = "info";', 'program.option("--verbose");']) + fileDiff("test/config.test.ts", [], ["process.env.LOG_LEVEL;"]);
    const notices = analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "new-identifier-undocumented");
    expect(notices.map((f) => `${f.context.identifierKind}:${f.subject}:${f.context.file}`)).toEqual(["flag:--verbose:src/config.ts"]);
  });

  test("Commander short flags do not emit removed-identifier-documented ERROR findings when removed", () => {
    const repo = snapshotFromRecord({
      "package.json": JSON.stringify({ name: "quarry", bin: { quarry: "dist/cli.js" } }),
      "src/cli.ts": 'program.option("--format <fmt>", "Output format");\n',
      "README.md": [
        "# Quarry",
        "Install with `npm install -g quarry`.",
        "Run `quarry search -F pattern`.",
      ].join("\n"),
    });
    const diff = fileDiff("src/cli.ts", ['program.option("-F, --fixed-strings", "Match literal strings");'], []);
    const analysis = analyzeDeterministic(diff, repo);
    const removedErrors = analysis.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );
    expect(removedErrors).toEqual([]);
  });

  test("ENV_ACCESSORS excludes outbound child-process markers and assignment writes while keeping reads", () => {
    const repo = snapshotFromRecord({
      "src/child.rs": [
        'Command::new("bash").env("CHILD_MARKER_ENV", "1");',
        'let level = env("HELPER_READ_ENV");',
        'let port = envInt("BEACON_PORT_ENV", 8080);',
        'let host = cfg.envString("BEACON_HOST_ENV", "0.0.0.0");',
      ].join("\n"),
      "src/child.py": [
        'os.environ["PY_WRITE_ENV"] = "1"',
        'val = os.environ["PY_READ_ENV"] == "1"',
        'val2 = os.environ.get("PY_GET_ENV")',
      ].join("\n"),
      "src/child.rb": [
        'ENV["RB_WRITE_ENV"] = "1"',
        'flag = ENV["RB_READ_ENV"] == "1"',
      ].join("\n"),
      "README.md": "# Tool\n",
    });
    const diff =
      fileDiff(
        "src/child.rs",
        [],
        [
          'Command::new("bash").env("CHILD_MARKER_ENV", "1");',
          'let level = env("HELPER_READ_ENV");',
          'let port = envInt("BEACON_PORT_ENV", 8080);',
          'let host = cfg.envString("BEACON_HOST_ENV", "0.0.0.0");',
        ],
      ) +
      fileDiff(
        "src/child.py",
        [],
        [
          'os.environ["PY_WRITE_ENV"] = "1"',
          'val = os.environ["PY_READ_ENV"] == "1"',
          'val2 = os.environ.get("PY_GET_ENV")',
        ],
      ) +
      fileDiff(
        "src/child.rb",
        [],
        [
          'ENV["RB_WRITE_ENV"] = "1"',
          'flag = ENV["RB_READ_ENV"] == "1"',
        ],
      );

    const analysis = analyzeDeterministic(diff, repo);
    const addedEnvNames = analysis.findings
      .filter((f) => f.kind === "new-identifier-undocumented" && f.context.identifierKind === "env")
      .map((f) => f.subject)
      .sort();

    expect(addedEnvNames).toEqual([
      "BEACON_HOST_ENV",
      "BEACON_PORT_ENV",
      "HELPER_READ_ENV",
      "PY_GET_ENV",
      "PY_READ_ENV",
      "RB_READ_ENV",
    ]);
  });
});
