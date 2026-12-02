import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { parseDocSections, windowSectionText } from "../src/markdown.ts";
import { runDocsDrift } from "../src/pipeline.ts";
import { loadRepoSnapshot, snapshotFromRecord } from "../src/repo.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { buildTextDriftRequest, evaluateTextDrift } from "../src/text-drift.ts";
import { fileDiff, noulAnswers, recordingRunner } from "./helpers.ts";

describe("surface extraction, command scoping, and link checks", () => {
  test("root-relative static-site routes (Mintlify, Docusaurus, Hugo) produce no link/image errors and do not skip Jev", async () => {
    const repo = snapshotFromRecord({
      "docs/docs.json": '{"name":"demo"}',
      "docs/clients/cli.mdx": [
        "# CLI",
        "See [Setup](/docs/setup) and [Clients](/clients/overview) and ![Logo](/images/logo.png).",
        "## Options",
        "Use `--config` and `--port`.",
      ].join("\n"),
      "documentation/docs/guides/updating.md": "Read [Providers](/docs/getting-started/providers) and [Quickstart](./quickstart).",
      "documentation/docs/guides/quickstart.md": "# Quickstart\n",
      "site/content/docs/user/known-issues.md": "See [Quick Start](/docs/user/quick-start) and ![Diagram](/images/diagram.svg).",
      "cmd/tool/main.go": [
        'config := flag.String("config", "a.yaml", "config")',
        'port := flag.Int("port", 8080, "port")',
        'tag := flag.String("tag", "", "version tag")',
      ].join("\n"),
    });
    const diff = fileDiff("cmd/tool/main.go", [], ['tag := flag.String("tag", "", "version tag")']);
    const report = await runDocsDrift({
      diff,
      repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
    });
    const linkOrImgErrors = report.deterministic.findings.filter(
      (f) => f.kind === "missing-link-target" || f.kind === "missing-image",
    );
    expect(linkOrImgErrors).toEqual([]);
    expect(report.textSkipped).toEqual([]);
    expect(report.text.some((t) => t.doc === "docs/clients/cli.mdx" && t.status === "scored")).toBe(true);
  });

  test("loadRepoSnapshot keeps real nested source directories named build (like pkg/build)", () => {
    const root = mkdtempSync(join(tmpdir(), "docs-drift-pkg-build-"));
    try {
      mkdirSync(join(root, "pkg", "build", "nodeimage"), { recursive: true });
      mkdirSync(join(root, "build", "assets"), { recursive: true });
      writeFileSync(join(root, "pkg", "build", "nodeimage", "build.go"), "package nodeimage\n");
      writeFileSync(join(root, "build", "assets", "bundle.js"), "console.log(1);\n");
      writeFileSync(
        join(root, "README.md"),
        "See [build](./pkg/build) and [nodeimage](./pkg/build/nodeimage/build.go).\n",
      );
      const repo = loadRepoSnapshot(root);
      expect(repo.exists("pkg/build")).toBe(true);
      expect(repo.exists("pkg/build/nodeimage/build.go")).toBe(true);
      // Top-level generated build/ with no source/doc files stays skipped.
      expect(repo.exists("build/assets/bundle.js")).toBe(false);

      const diff = fileDiff(
        "README.md",
        [],
        ["See [build](./pkg/build) and [nodeimage](./pkg/build/nodeimage/build.go)."],
      );
      const analysis = analyzeDeterministic(diff, repo);
      expect(analysis.findings.filter((f) => f.kind === "missing-link-target")).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pre-existing broken relative links on untouched lines do not fire errors or block Jev", async () => {
    const repo = snapshotFromRecord({
      "packages/cli/README.md": [
        "# CLI",
        "## Options",
        "Pass `--config` or `--port`.",
        "",
        "## Old archive",
        "Download [bundle](mcpb/old.mcpb).",
      ].join("\n"),
      "packages/cli/src/main.ts": [
        'program.option("--config <file>", "Config file")',
        'program.option("--port <n>", "Listen port")',
        'program.option("--tag <v>", "Version tag")',
      ].join("\n"),
    });
    const diff = fileDiff("packages/cli/src/main.ts", [], ['program.option("--tag <v>", "Version tag")']);
    const report = await runDocsDrift({
      diff,
      repo,
      mode: "stub",
      runner: createDocsDriftStubRunner(),
    });
    expect(report.deterministic.findings.filter((f) => f.kind === "missing-link-target")).toEqual([]);
    expect(report.textSkipped).toEqual([]);
    expect(report.text.some((t) => t.doc === "packages/cli/README.md" && t.status === "scored")).toBe(true);
  });

  test("CSS custom properties, subprocess flags, and GITHUB_OUTPUT do not produce undocumented notices", () => {
    const repo = snapshotFromRecord({
      "README.md": "# Project\n",
      "packages/admin/src/ui/console-html.ts": "const css = `--na: #6b7280; color: var(--na);`;\n",
      "packages/search/src/rg.ts": [
        'const rgArgs = ["--glob", pattern, "--multiline-dotall", "--files"];',
        'spawn("rg", rgArgs);',
      ].join("\n"),
      "pkg/docker/proxy.go": 'cmd := exec.Command("docker", "inspect", "--format", "{{json .}}", id)\n',
      "scripts/check-unpublished.mjs": 'fs.appendFileSync(process.env.GITHUB_OUTPUT, "ok=true\\n");\n',
    });
    const diff =
      fileDiff("packages/admin/src/ui/console-html.ts", [], ["const css = `--na: #6b7280; color: var(--na);`;"]) +
      fileDiff("packages/search/src/rg.ts", [], [
        'const rgArgs = ["--glob", pattern, "--multiline-dotall", "--files"];',
        'spawn("rg", rgArgs);',
      ]) +
      fileDiff("pkg/docker/proxy.go", [], ['cmd := exec.Command("docker", "inspect", "--format", "{{json .}}", id)']) +
      fileDiff("scripts/check-unpublished.mjs", [], ['fs.appendFileSync(process.env.GITHUB_OUTPUT, "ok=true\\n");']);
    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.findings.filter((f) => f.kind === "new-identifier-undocumented")).toEqual([]);
    expect(analysis.candidates).toEqual([]);
  });

  test("generic basename mentions and Version Packages bumps produce no spurious candidates", () => {
    const repo = snapshotFromRecord({
      "package.json": '{"name":"sdk","version":"2.1.0","scripts":{"test":"vitest"}}\n',
      "src/server.ts": "function internalHelper() { return 2; }\n",
      "docs/guide.md": "Check `package.json` and `server.ts` when setting up your project.\n",
    });
    const diff =
      fileDiff("package.json", ['  "version": "2.0.0",'], ['  "version": "2.1.0",']) +
      fileDiff("src/server.ts", ["function internalHelper() { return 1; }"], ["function internalHelper() { return 2; }"]);
    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.candidates).toEqual([]);
  });

  test("resolves enclosing command chain and scopes added-flag coverage to that command's section", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/quill","bin":{"quill":"dist/index.js"}}',
      "packages/cli/src/commands/query.ts": [
        'const usage = "quill help";',
        "",
        "export function registerQueryCommands(program: Command): void {",
        "  program",
        '    .command("search")',
        '    .option("--json", "Output JSON")',
        "    .action(() => {});",
        "",
        "  program",
        '    .command("read")',
        '    .option("--json", "Output JSON")',
        '    .option("--language <name>", "Preferred language")',
        "    // `--version` belongs to the root CLI, so use --revision as in `quill inspect`.",
        "    .option(",
        '      "--revision <rev>",',
        '      "Target document revision"',
        "    )",
        "    .action(() => {});",
        "",
        "  program",
        '    .command("inspect")',
        '    .option("--regex", "Use regex matching")',
        '    .option("--revision <rev>", "Code revision")',
        "    .action(() => {});",
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# quill",
        "",
        "### Inspect code",
        "```sh",
        "quill inspect /org/lib query --revision main --regex",
        "```",
        "",
        "### Read docs",
        "```sh",
        "quill read /org/lib query --json --language go",
        "```",
      ].join("\n"),
      "docs/cli.mdx": [
        "# CLI",
        "",
        "## Read docs",
        "Pass `quill read /org/lib query --json --revision v2`.",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/commands/query.ts b/packages/cli/src/commands/query.ts",
      "--- a/packages/cli/src/commands/query.ts",
      "+++ b/packages/cli/src/commands/query.ts",
      "@@ -10,4 +10,9 @@ export function registerQueryCommands(program: Command): void {",
      '     .command("read")',
      '     .option("--json", "Output JSON")',
      '     .option("--language <name>", "Preferred language")',
      "+    // `--version` belongs to the root CLI, so use --revision as in `quill inspect`.",
      "+    .option(",
      '+      "--revision <rev>",',
      '+      "Target document revision"',
      "+    )",
      "     .action(() => {});",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const flagFact = analysis.surfaceChanges.find(
      (c) => c.kind === "flag_added" && c.new_flag === "--revision",
    );
    expect(flagFact).toBeDefined();
    if (flagFact?.kind !== "flag_added") return;
    expect(flagFact.command).toBe("quill read");
    expect(flagFact.description).toBe("Target document revision");
    expect(flagFact.siblings).toContain("--language");
    expect(flagFact.siblings).not.toContain("--regex");

    // README mentions --revision only under `quill inspect`, so `### Read docs` still matches.
    const readme = analysis.candidates.find((c) => c.path === "packages/cli/README.md");
    expect(readme).toBeDefined();
    expect(
      readme!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--revision" &&
          fc.fact.command === "quill read" &&
          fc.section.id === "packages/cli/README.md#read-docs",
      ),
    ).toBe(true);

    // docs/cli.mdx already documents --revision under `quill read`, so it is not flagged.
    expect(analysis.candidates.find((c) => c.path === "docs/cli.mdx")).toBeUndefined();
  });

  test("extracts added flags from statically resolvable option registries and matches exact doc sections", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/forge","bin":{"forge":"dist/index.js"}}',
      "packages/cli/src/targets/registry.ts": [
        "const targets = {",
        '  neovim: { label: "Neovim" },',
        '  helix: { label: "Helix" },',
        '  "helix-nightly": { label: "Helix Nightly" },',
        "};",
        "",
        "export const ALL_TARGET_NAMES = Object.keys(targets);",
      ].join("\n"),
      "packages/cli/src/commands/install.ts": [
        'import { ALL_TARGET_NAMES } from "../targets/registry.js";',
        "",
        "export function registerInstallCommand(program: Command): void {",
        '  const command = program.command("install").description("Install editor config");',
        "  for (const name of ALL_TARGET_NAMES) {",
        "    command.option(`--${name}`, `Install for ${name}`);",
        "  }",
        '  command.option("--project", "Use project scope");',
        "}",
      ].join("\n"),
      "packages/cli/src/commands/uninstall.ts": [
        'import { ALL_TARGET_NAMES } from "../targets/registry.js";',
        "",
        "export function registerUninstallCommand(program: Command): void {",
        '  const command = program.command("uninstall").description("Remove editor config");',
        "  for (const name of ALL_TARGET_NAMES) {",
        "    command.option(`--${name}`, `Remove from ${name}`);",
        "  }",
        '  command.option("--project", "Use project scope");',
        "}",
      ].join("\n"),
      "packages/cli/src/commands/verify.ts": [
        "const PROVIDERS = {",
        '  local: { label: "Local" },',
        '  remote: { label: "Remote" },',
        '  staging: { label: "Staging" },',
        "};",
        "",
        "export function registerVerifyCommand(program: Command): void {",
        '  const cmd = program.command("verify");',
        "  for (const [key, spec] of Object.entries(PROVIDERS)) {",
        "    cmd.option(`--${key}`, spec.label);",
        "  }",
        "}",
      ].join("\n"),
      "packages/cli/src/commands/export.ts": [
        "const FORMATS = [",
        '  { id: "json", label: "JSON" },',
        '  { id: "sarif", label: "SARIF" },',
        '  { id: "junit", label: "JUnit" },',
        "] as const;",
        "",
        "export function registerExportCommand(program: Command): void {",
        '  const cmd = program.command("export");',
        "  FORMATS.forEach((fmt) => {",
        "    cmd.option(`--${fmt.id}`, fmt.label);",
        "  });",
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# forge",
        "",
        "## Quick Start",
        "```sh",
        "forge install --helix-nightly",
        "forge uninstall",
        "```",
        "",
        "### Install setup",
        "```sh",
        "forge install --neovim --project",
        "forge install --helix --project",
        "forge install --helix-nightly --project",
        "```",
        "",
        "### Uninstall setup",
        "```sh",
        "forge uninstall --neovim --project",
        "forge uninstall --helix --project",
        "```",
        "",
        "### Verify targets",
        "```sh",
        "forge verify --local --remote",
        "```",
        "",
        "### Export report",
        "```sh",
        "forge export --json --sarif",
        "```",
      ].join("\n"),
      "docs/guides/cli.mdx": [
        "# CLI client",
        "",
        "## Target a specific editor",
        "Pass `--neovim` or `--helix` with `--project` to target one editor.",
      ].join("\n"),
      "i18n/README.fr.md": "# CLI\n`forge uninstall --neovim --helix`\n",
    });

    const registryDiff = [
      "diff --git a/packages/cli/src/targets/registry.ts b/packages/cli/src/targets/registry.ts",
      "--- a/packages/cli/src/targets/registry.ts",
      "+++ b/packages/cli/src/targets/registry.ts",
      "@@ -1,5 +1,6 @@",
      " const targets = {",
      '   neovim: { label: "Neovim" },',
      '   helix: { label: "Helix" },',
      '+  "helix-nightly": { label: "Helix Nightly" },',
      " };",
      " ",
      "diff --git a/packages/cli/src/commands/verify.ts b/packages/cli/src/commands/verify.ts",
      "--- a/packages/cli/src/commands/verify.ts",
      "+++ b/packages/cli/src/commands/verify.ts",
      "@@ -1,4 +1,5 @@",
      " const PROVIDERS = {",
      '   local: { label: "Local" },',
      '   remote: { label: "Remote" },',
      '+  staging: { label: "Staging" },',
      " };",
      "diff --git a/packages/cli/src/commands/export.ts b/packages/cli/src/commands/export.ts",
      "--- a/packages/cli/src/commands/export.ts",
      "+++ b/packages/cli/src/commands/export.ts",
      "@@ -1,4 +1,5 @@",
      " const FORMATS = [",
      '   { id: "json", label: "JSON" },',
      '   { id: "sarif", label: "SARIF" },',
      '+  { id: "junit", label: "JUnit" },',
      " ] as const;",
    ].join("\n");

    const analysis = analyzeDeterministic(registryDiff, repo);
    const addedFlags = analysis.surfaceChanges.filter((c) => c.kind === "flag_added");
    expect(addedFlags).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        command: "forge uninstall",
        new_flag: "--helix-nightly",
      }),
    );
    expect(addedFlags).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        command: "forge verify",
        new_flag: "--staging",
      }),
    );
    expect(addedFlags).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        command: "forge export",
        new_flag: "--junit",
      }),
    );

    const readme = analysis.candidates.find((c) => c.path === "packages/cli/README.md");
    expect(readme).toBeDefined();
    expect(
      readme!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--helix-nightly" &&
          fc.fact.command === "forge uninstall" &&
          fc.section.id === "packages/cli/README.md#uninstall-setup",
      ),
    ).toBe(true);
    expect(
      readme!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--staging" &&
          fc.fact.command === "forge verify" &&
          fc.section.id === "packages/cli/README.md#verify-targets",
      ),
    ).toBe(true);
    expect(
      readme!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--junit" &&
          fc.fact.command === "forge export" &&
          fc.section.id === "packages/cli/README.md#export-report",
      ),
    ).toBe(true);
    // Install section already mentions --helix-nightly, so it must not be flagged for install.
    expect(
      readme!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--helix-nightly" &&
          fc.section.id === "packages/cli/README.md#install-setup",
      ),
    ).toBe(false);

    const guide = analysis.candidates.find((c) => c.path === "docs/guides/cli.mdx");
    expect(guide).toBeDefined();
    expect(
      guide!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--helix-nightly" &&
          fc.section.id === "docs/guides/cli.mdx#target-a-specific-editor",
      ),
    ).toBe(true);

    const candidatePaths = analysis.candidates.map((c) => c.path);
    expect(candidatePaths.indexOf("docs/guides/cli.mdx")).toBeLessThan(
      candidatePaths.indexOf("i18n/README.fr.md"),
    );
  });

  test("deleting a doc route flags relative, extensionless, directory index, and site-root alias links", () => {
    const repo = snapshotFromRecord({
      "docs/overview.md": [
        "# Overview",
        "See [rel](./start), [abs](/docs/start), [exact](/docs/start.md), and [root](/start).",
      ].join("\n"),
      "documentation/docs/guides/next.md": [
        "# Next",
        "Read [intro](./intro) and [site intro](/docs/guides/intro).",
      ].join("\n"),
      "documentation/docs/index.md": "# Docs\n",
    });
    const diff = [
      "diff --git a/docs/start.md b/docs/start.md",
      "deleted file mode 100644",
      "--- a/docs/start.md",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-# Start",
      "diff --git a/documentation/docs/guides/intro/index.md b/documentation/docs/guides/intro/index.md",
      "deleted file mode 100644",
      "--- a/documentation/docs/guides/intro/index.md",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-# Intro",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const broken = analysis.findings
      .filter((f) => f.kind === "missing-link-target")
      .map((f) => `${f.doc}:${f.subject}->${f.context.resolved}:${f.context.removedByPr}`);

    expect(broken).toContain("docs/overview.md:./start->docs/start.md:deleted");
    expect(broken).toContain("docs/overview.md:/docs/start->docs/start.md:deleted");
    expect(broken).toContain("docs/overview.md:/docs/start.md->docs/start.md:deleted");
    expect(broken).toContain("docs/overview.md:/start->docs/start.md:deleted");
    expect(broken).toContain("documentation/docs/guides/next.md:./intro->documentation/docs/guides/intro/index.md:deleted");
    expect(broken).toContain("documentation/docs/guides/next.md:/docs/guides/intro->documentation/docs/guides/intro/index.md:deleted");
  });

  test("preserves declaration context for multiline flags, per-command flag changes, nested YAML, multiline exports, and spaced env fallbacks", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/tool","bin":{"tool":"dist/index.js"}}',
      "packages/cli/src/commands/docs.ts": [
        "export function register(program: Command): void {",
        "  program",
        '    .command("docs")',
        "    .option(",
        '      "--tag <version>",',
        '      "Library version tag",',
        '      "latest"',
        "    );",
        "}",
      ].join("\n"),
      "cmd/tool/commands/actions.go": [
        "func newListCmd() *cobra.Command {",
        '  cmd := &cobra.Command{Use: "list"}',
        '  cmd.Flags().String("kind", "", "kind")',
        "  return cmd",
        "}",
        "func newRunCmd() *cobra.Command {",
        '  cmd := &cobra.Command{Use: "run"}',
        '  cmd.Flags().String("kind", "", "kind")',
        '  cmd.Flags().String("new", "", "new flag")',
        "  return cmd",
        "}",
      ].join("\n"),
      "config.yaml": [
        "server:",
        "  port: 8080",
        "  request_timeout: 30s",
      ].join("\n"),
      "src/api.ts": [
        "export async function fetchDocs(",
        "  libraryId: string,",
        "  query: string,",
        "  version?: string",
        "): Promise<string> {",
        '  return "";',
        "}",
      ].join("\n"),
      "src/env.ts": [
        'export const host = process.env.APP_HOST ?? "localhost";',
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/commands/docs.ts b/packages/cli/src/commands/docs.ts",
      "--- a/packages/cli/src/commands/docs.ts",
      "+++ b/packages/cli/src/commands/docs.ts",
      "@@ -3,5 +3,5 @@ export function register(program: Command): void {",
      '     .command("docs")',
      "     .option(",
      '-      "--tag <ver>",',
      '+      "--tag <version>",',
      '       "Library version tag",',
      '       "latest"',
      "diff --git a/cmd/tool/commands/actions.go b/cmd/tool/commands/actions.go",
      "--- a/cmd/tool/commands/actions.go",
      "+++ b/cmd/tool/commands/actions.go",
      "@@ -1,10 +1,10 @@",
      " func newListCmd() *cobra.Command {",
      '   cmd := &cobra.Command{Use: "list"}',
      '   cmd.Flags().String("kind", "", "kind")',
      '-  cmd.Flags().String("old", "", "old flag")',
      "   return cmd",
      " }",
      " func newRunCmd() *cobra.Command {",
      '   cmd := &cobra.Command{Use: "run"}',
      '   cmd.Flags().String("kind", "", "kind")',
      '+  cmd.Flags().String("new", "", "new flag")',
      "   return cmd",
      " }",
      "diff --git a/config.yaml b/config.yaml",
      "--- a/config.yaml",
      "+++ b/config.yaml",
      "@@ -1,3 +1,3 @@",
      " server:",
      "   port: 8080",
      "-  old_timeout: 30s",
      "+  request_timeout: 30s",
      "diff --git a/src/api.ts b/src/api.ts",
      "--- a/src/api.ts",
      "+++ b/src/api.ts",
      "@@ -1,5 +1,6 @@",
      " export async function fetchDocs(",
      "   libraryId: string,",
      "   query: string,",
      "+  version?: string",
      " ): Promise<string> {",
      '   return "";',
      "diff --git a/src/env.ts b/src/env.ts",
      "--- a/src/env.ts",
      "+++ b/src/env.ts",
      "@@ -0,0 +1 @@",
      '+export const host = process.env.APP_HOST ?? "localhost";',
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);

    // 4a: Editing only a multiline flag's argument emits no default_changed fact.
    expect(analysis.surfaceChanges.filter((c) => c.kind === "default_changed")).toEqual([]);

    // 4b: Removing list --old and adding run --new emits separate removed/added facts, not a rename under list.
    expect(analysis.surfaceChanges.filter((c) => c.kind === "flag_renamed")).toEqual([]);
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({
        kind: "flag_removed",
        command: "tool actions list",
        old_flag: "--old",
      }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        command: "tool actions run",
        new_flag: "--new",
      }),
    );

    // 4c: Nested YAML keys and multiline export parameter edits produce facts.
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({
        kind: "config_key_changed",
        file: "config.yaml",
        change_type: "renamed",
        old_key: "server.old_timeout",
        new_key: "server.request_timeout",
      }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({
        kind: "export_changed",
        file: "src/api.ts",
        change_type: "signature_changed",
        old_name: "fetchDocs",
        new_name: "fetchDocs",
      }),
    );

    // 4d: Spaced fallback operator records the default value.
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({
        kind: "env_added",
        new_env: "APP_HOST",
        default_value: "localhost",
      }),
    );
  });

  test("windowSectionText reserves space for matched lines and xray builds structured items.<id> state", async () => {
    const longFiller = Array.from({ length: 25 }, (_, i) => `Filler line ${i}: ${"x".repeat(220)}`);
    const doc = [
      "# Reference",
      ...longFiller,
      "Use `--legacy-port` to bind the listener.",
      "Trailing note.",
    ].join("\n");
    const section = parseDocSections("README.md", doc)[0]!;
    const matchedLine = 1 + longFiller.length + 1; // 1-based line of --legacy-port
    const windowed = windowSectionText(section, [matchedLine], 4000);
    expect(windowed.truncated).toBe(true);
    expect(windowed.text.length).toBeLessThanOrEqual(4000);
    expect(windowed.text).toContain("Use `--legacy-port` to bind the listener.");

    // xray ablation state must supply the items.<id> fields referenced in the question and criteria.
    const repo = snapshotFromRecord({
      "src/server.ts": "export const APP_PORT = 9090;\n",
      "README.md": [
        "# Tool",
        "",
        "## Overview",
        "Intro paragraph.",
        "",
        "## Configuration",
        "`APP_PORT` defaults to `8080`.",
      ].join("\n"),
    });
    const diff = fileDiff("src/server.ts", ["export const APP_PORT = 8080;"], ["export const APP_PORT = 9090;"]);
    const analysis = analyzeDeterministic(diff, repo);
    const candidate = analysis.candidates.find((c) => c.path === "README.md")!;
    const { runner, calls } = recordingRunner((req) => {
      const probs: Record<string, number> = {};
      for (const key of Object.keys(req.questions)) probs[key] = 0.9;
      return noulAnswers(probs);
    });
    const res = await evaluateTextDrift(
      { docPath: candidate.path, docContent: repo.readText(candidate.path)!, factChecks: candidate.factChecks },
      { runner, thresholds: { low: 0.3, high: 0.7 }, xray: true },
    );
    expect(res.xray?.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    const xrayCall = calls[1]!.request;
    expect(typeof xrayCall.state).toBe("object");
    const xrayState = xrayCall.state as {
      doc_path?: string;
      items?: Record<string, { doc_section?: string; change?: Record<string, unknown> }>;
    };
    const q = xrayCall.questions.target!;
    expect(q.type).toBe("noul");
    if (q.type === "noul") {
      const refText = `${JSON.stringify(q.instructions)} ${JSON.stringify(q.criteria ?? {})}`;
      const refs = [...refText.matchAll(/`(items\.[^`]+)`/g)].map((m) => m[1]!);
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) {
        const parts = ref.split(".");
        let cursor: unknown = xrayState;
        for (const part of parts) {
          expect(cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)).toBe(true);
          cursor = (cursor as Record<string, unknown>)[part];
        }
        expect(cursor).toBeDefined();
      }
    }
  });

  test("conjunctive atomic flag_added questions combine with Math.min in code", async () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/cli","bin":{"ctx7":"dist/index.js"}}',
      "packages/cli/src/commands/remove.ts": [
        'program.command("remove")',
        '  .option("--cursor", "Cursor")',
        '  .option("--vscode", "VS Code")',
        '  .option("--vscode-insiders", "VS Code Insiders")',
      ].join("\n"),
      "docs/clients/cli.mdx": "# CLI\n## Options\nSupports `--cursor` and `--vscode`.\n",
    });
    const diff = fileDiff("packages/cli/src/commands/remove.ts", [], ['  .option("--vscode-insiders", "VS Code Insiders")']);
    const analysis = analyzeDeterministic(diff, repo);
    const candidate = analysis.candidates.find((c) => c.path === "docs/clients/cli.mdx")!;
    const built = buildTextDriftRequest({
      docPath: candidate.path,
      docContent: repo.readText(candidate.path)!,
      factChecks: candidate.factChecks,
    });
    expect(Object.keys(built.request.questions).sort()).toEqual([
      "c0__lists_options_without_new_flag",
      "c0__same_surface",
    ]);

    const { runner } = recordingRunner(() =>
      noulAnswers({
        c0__same_surface: 0.95,
        c0__lists_options_without_new_flag: 0.18,
      }),
    );
    const res = await evaluateTextDrift(
      { docPath: candidate.path, docContent: repo.readText(candidate.path)!, factChecks: candidate.factChecks },
      { runner, thresholds: { low: 0.3, high: 0.7 } },
    );
    expect(res.probability).toBe(0.18);
    expect(res.decision.band).toBe("clear");
  });

  test("excludes testdata READMEs and resolves enclosing Cobra subcommands in multi-command files", () => {
    const repo = snapshotFromRecord({
      "pkg/action/testdata/charts/mariadb/README.md": "# MariaDB\nPass `--kind` and `--group`.\n",
      "cmd/tool/commands/app_actions.go": [
        "func newListCmd() *cobra.Command {",
        '  cmd := &cobra.Command{Use: "list"}',
        '  cmd.Flags().String("kind", "", "kind")',
        '  cmd.Flags().String("group", "", "group")',
        "  return cmd",
        "}",
        "func newRunCmd() *cobra.Command {",
        '  cmd := &cobra.Command{Use: "run APP ACTION"}',
        '  cmd.Flags().String("kind", "", "kind")',
        '  cmd.Flags().String("group", "", "group")',
        '  cmd.Flags().StringSlice("param", nil, "action param")',
        "  return cmd",
        "}",
      ].join("\n"),
      "docs/commands/tool_app_actions_run.md": "# tool app actions run\nPass `--kind` and `--group`.\n",
    });
    const diff = [
      "diff --git a/cmd/tool/commands/app_actions.go b/cmd/tool/commands/app_actions.go",
      "--- a/cmd/tool/commands/app_actions.go",
      "+++ b/cmd/tool/commands/app_actions.go",
      "@@ -10,3 +10,4 @@",
      '   cmd.Flags().String("group", "", "group")',
      '+  cmd.Flags().StringSlice("param", nil, "action param")',
      "   return cmd",
      " }",
    ].join("\n");
    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.candidates.map((c) => c.path)).toEqual(["docs/commands/tool_app_actions_run.md"]);
    const flagFact = analysis.surfaceChanges.find((c) => c.kind === "flag_added");
    expect(flagFact?.kind === "flag_added" ? flagFact.command : null).toBe("tool app actions run");
  });

  test("sibling command path example does not hide a missing flag on a nested subcommand", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/tool","bin":{"tool":"dist/index.js"}}',
      "packages/cli/src/commands/projects.ts": [
        "export function register(program: Command): void {",
        '  const projects = program.command("projects");',
        "  projects",
        '    .command("remove")',
        '    .option("--force", "Force delete")',
        '    .option("--check", "Check before deleting");',
        "  projects",
        '    .command("list")',
        '    .option("--check", "Check status");',
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# tool",
        "",
        "## Remove a project",
        "Run `tool projects remove <id> --force` to delete a project.",
        "",
        "### List projects",
        "Run `tool projects list --check` to verify projects.",
      ].join("\n"),
      "docs/projects.md": [
        "# Projects",
        "- `tool projects remove <id> --force`",
        "- `tool projects list --check`",
      ].join("\n"),
      "docs/updated.md": [
        "# Updated",
        "Run `tool projects remove <id> --force --check`.",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/commands/projects.ts b/packages/cli/src/commands/projects.ts",
      "--- a/packages/cli/src/commands/projects.ts",
      "+++ b/packages/cli/src/commands/projects.ts",
      "@@ -3,4 +3,5 @@ export function register(program: Command): void {",
      "   projects",
      '     .command("remove")',
      '     .option("--force", "Force delete")',
      '+    .option("--check", "Check before deleting");',
      "   projects",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        command: "tool projects remove",
        new_flag: "--check",
      }),
    );

    const readme = analysis.candidates.find((c) => c.path === "packages/cli/README.md");
    expect(readme).toBeDefined();
    expect(
      readme!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.command === "tool projects remove" &&
          fc.fact.new_flag === "--check" &&
          fc.section.id === "packages/cli/README.md#remove-a-project",
      ),
    ).toBe(true);

    const projectsDoc = analysis.candidates.find((c) => c.path === "docs/projects.md");
    expect(projectsDoc).toBeDefined();
    expect(
      projectsDoc!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.command === "tool projects remove" &&
          fc.fact.new_flag === "--check",
      ),
    ).toBe(true);

    expect(analysis.candidates.find((c) => c.path === "docs/updated.md")).toBeUndefined();
  });

  test("Commander chained subcommands and semicolon-free root options resolve to their own receiver", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/tool","bin":{"tool":"dist/index.js"}}',
      "packages/cli/src/cli.ts": [
        "export function setup(program: Command): void {",
        '  program.command("projects").command("remove")',
        '    .option("--force", "Force delete")',
        '    .option("--check", "Check before deleting")',
        "",
        "  program",
        '    .command("workspaces")',
        '    .command("prune")',
        '    .option("--dry-run", "Preview prune")',
        "",
        '  program.option("--verbose", "Verbose logging")',
        "",
        "  program",
        '    .option("--quiet", "Quiet logging")',
        "}",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/cli.ts b/packages/cli/src/cli.ts",
      "--- a/packages/cli/src/cli.ts",
      "+++ b/packages/cli/src/cli.ts",
      "@@ -1,9 +1,15 @@",
      " export function setup(program: Command): void {",
      '   program.command("projects").command("remove")',
      '     .option("--force", "Force delete")',
      '+    .option("--check", "Check before deleting")',
      " ",
      "   program",
      '     .command("workspaces")',
      '     .command("prune")',
      '+    .option("--dry-run", "Preview prune")',
      " ",
      '+  program.option("--verbose", "Verbose logging")',
      " ",
      "   program",
      '+    .option("--quiet", "Quiet logging")',
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const added = analysis.surfaceChanges.filter((c) => c.kind === "flag_added");
    expect(added).toContainEqual(expect.objectContaining({ command: "tool projects remove", new_flag: "--check" }));
    expect(added).toContainEqual(expect.objectContaining({ command: "tool workspaces prune", new_flag: "--dry-run" }));
    expect(added).toContainEqual(expect.objectContaining({ command: "tool", new_flag: "--verbose" }));
    expect(added).toContainEqual(expect.objectContaining({ command: "tool", new_flag: "--quiet" }));
  });

  test("Object.values and Object.entries registries derive flags from scalar values instead of keys", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/tool","bin":{"tool":"dist/index.js"}}',
      "packages/cli/src/flags.ts": [
        "export const VALUE_FLAGS = {",
        '  original: "beta",',
        '  secondary: "gamma",',
        "};",
        "export const ENTRY_VALUE_FLAGS = {",
        '  first: "delta",',
        "};",
      ].join("\n"),
      "packages/cli/src/commands/run.ts": [
        'import { VALUE_FLAGS, ENTRY_VALUE_FLAGS } from "../flags.js";',
        "export function register(program: Command): void {",
        '  const runCmd = program.command("run");',
        "  for (const name of Object.values(VALUE_FLAGS)) {",
        "    runCmd.option(`--${name}`, `Enable ${name}`);",
        "  }",
        '  const checkCmd = program.command("check");',
        "  for (const [, val] of Object.entries(ENTRY_VALUE_FLAGS)) {",
        "    checkCmd.option(`--${val}`, `Enable ${val}`);",
        "  }",
        "}",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/flags.ts b/packages/cli/src/flags.ts",
      "--- a/packages/cli/src/flags.ts",
      "+++ b/packages/cli/src/flags.ts",
      "@@ -1,6 +1,7 @@",
      " export const VALUE_FLAGS = {",
      '-  original: "alpha",',
      '+  original: "beta",',
      '+  secondary: "gamma",',
      " };",
      " export const ENTRY_VALUE_FLAGS = {",
      '-  first: "old-val",',
      '+  first: "delta",',
      " };",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_removed", command: "tool run", old_flag: "--alpha" }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_added", command: "tool run", new_flag: "--beta" }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_added", command: "tool run", new_flag: "--gamma" }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_renamed", command: "tool check", old_flag: "--old-val", new_flag: "--delta" }),
    );
    const flagNames = analysis.surfaceChanges.flatMap((c) =>
      c.kind === "flag_added"
        ? [c.new_flag]
        : c.kind === "flag_removed"
          ? [c.old_flag]
          : c.kind === "flag_renamed"
            ? [c.old_flag, c.new_flag]
            : [],
    );
    expect(flagNames).not.toContain("--secondary");
    expect(flagNames).not.toContain("--original");
    expect(flagNames).not.toContain("--first");
  });

  test("registry extraction skips filtered collections and commented or string option calls", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/tool","bin":{"tool":"dist/index.js"}}',
      "packages/cli/src/options.ts": [
        "export const OPTIONS = {",
        '  visible: { label: "Visible" },',
        '  hidden: { label: "Hidden" },',
        "};",
        "export const PUBLIC_OPTIONS = Object.keys(OPTIONS)",
        '  .filter((k) => k !== "hidden");',
      ].join("\n"),
      "packages/cli/src/commands/build.ts": [
        'import { OPTIONS, PUBLIC_OPTIONS } from "../options.js";',
        "export function register(program: Command): void {",
        '  const cmd = program.command("build");',
        '  for (const name of Object.keys(OPTIONS).filter((k) => k !== "hidden")) {',
        "    cmd.option(`--${name}`, name);",
        "  }",
        "  for (const name of PUBLIC_OPTIONS) {",
        "    cmd.option(`--${name}`, name);",
        "  }",
        "  for (const name of Object.keys(OPTIONS)) {",
        '    // cmd.option(`--${name}`, "disabled");',
        '    const note = \'cmd.option(`--${name}`, "example")\';',
        "    void note;",
        "  }",
        "}",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/options.ts b/packages/cli/src/options.ts",
      "--- a/packages/cli/src/options.ts",
      "+++ b/packages/cli/src/options.ts",
      "@@ -1,3 +1,4 @@",
      " export const OPTIONS = {",
      '   visible: { label: "Visible" },',
      '+  hidden: { label: "Hidden" },',
      " };",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.surfaceChanges.filter((c) => c.kind === "flag_added")).toEqual([]);
  });

  test("registration-only loop additions and deletions over an unchanged registry produce flag facts", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/tool","bin":{"tool":"dist/index.js"}}',
      "packages/cli/src/targets.ts": 'export const TARGETS = ["alpha", "beta"] as const;\n',
      "packages/cli/src/commands/add.ts": [
        'import { TARGETS } from "../targets.js";',
        "export function registerAdd(program: Command): void {",
        '  const cmd = program.command("add");',
        "  for (const name of TARGETS) {",
        "    cmd.option(`--${name}`, `Add ${name}`);",
        "  }",
        "}",
      ].join("\n"),
      "packages/cli/src/commands/drop.ts": [
        'import { TARGETS } from "../targets.js";',
        "export function registerDrop(program: Command): void {",
        '  const cmd = program.command("drop");',
        "}",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/cli/src/commands/add.ts b/packages/cli/src/commands/add.ts",
      "--- a/packages/cli/src/commands/add.ts",
      "+++ b/packages/cli/src/commands/add.ts",
      "@@ -1,4 +1,7 @@",
      ' import { TARGETS } from "../targets.js";',
      " export function registerAdd(program: Command): void {",
      '   const cmd = program.command("add");',
      "+  for (const name of TARGETS) {",
      "+    cmd.option(`--${name}`, `Add ${name}`);",
      "+  }",
      " }",
      "diff --git a/packages/cli/src/commands/drop.ts b/packages/cli/src/commands/drop.ts",
      "--- a/packages/cli/src/commands/drop.ts",
      "+++ b/packages/cli/src/commands/drop.ts",
      "@@ -1,7 +1,4 @@",
      ' import { TARGETS } from "../targets.js";',
      " export function registerDrop(program: Command): void {",
      '   const cmd = program.command("drop");',
      "-  for (const name of TARGETS) {",
      "-    cmd.option(`--${name}`, `Drop ${name}`);",
      "-  }",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_added", command: "tool add", new_flag: "--alpha" }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_added", command: "tool add", new_flag: "--beta" }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_removed", command: "tool drop", old_flag: "--alpha" }),
    );
    expect(analysis.surfaceChanges).toContainEqual(
      expect.objectContaining({ kind: "flag_removed", command: "tool drop", old_flag: "--beta" }),
    );
  });

  test("deleting a site route index reports broken route while keeping ordinary directory links valid", () => {
    const repo = snapshotFromRecord({
      "docs/guides/other.md": "# Other\n",
      "docs/overview.md": "See [Guides](/docs/guides) and [Source](../src/sub).\n",
      "src/sub/mod.ts": "export const x = 1;\n",
    });

    const diff = [
      "diff --git a/docs/guides/index.md b/docs/guides/index.md",
      "deleted file mode 100644",
      "--- a/docs/guides/index.md",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-# Guides",
      "diff --git a/docs/overview.md b/docs/overview.md",
      "--- a/docs/overview.md",
      "+++ b/docs/overview.md",
      "@@ -1 +1 @@",
      "-See [Guides](/docs/guides).",
      "+See [Guides](/docs/guides) and [Source](../src/sub).",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const broken = analysis.findings.filter((f) => f.kind === "missing-link-target");
    expect(broken).toEqual([
      expect.objectContaining({
        doc: "docs/overview.md",
        subject: "/docs/guides",
        context: expect.objectContaining({ resolved: "docs/guides/index.md", removedByPr: "deleted" }),
      }),
    ]);
  });

  test("moving a doc across directories flags unchanged relative links broken by the move", () => {
    const repo = snapshotFromRecord({
      "docs/setup.md": "# Setup\n",
      "docs/guides/start.md": [
        "# Start",
        "See [Setup](./setup.md) and [Old Broken](./never-existed.md).",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/docs/start.md b/docs/guides/start.md",
      "similarity index 100%",
      "rename from docs/start.md",
      "rename to docs/guides/start.md",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const broken = analysis.findings.filter((f) => f.kind === "missing-link-target");
    expect(broken).toEqual([
      expect.objectContaining({
        doc: "docs/guides/start.md",
        line: 2,
        subject: "./setup.md",
      }),
    ]);
  });
});
