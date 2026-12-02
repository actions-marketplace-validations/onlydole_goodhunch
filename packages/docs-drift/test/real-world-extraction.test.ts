import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { extractGoFlagsFromText } from "../src/diff.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { matchFactsToDoc } from "../src/surface.ts";
import { buildTextDriftRequest } from "../src/text-drift.ts";
import { fileDiff } from "./helpers.ts";

describe("surface extraction and doc matching on real-world shapes", () => {
  test("extracts Go FlagSet receiver definitions (f.String, f.Int) and matches single-dash Go flag docs without matching zap.String", () => {
    const repo = snapshotFromRecord({
      "backend/pkg/config/config.go": [
        "package config",
        "",
        'import "flag"',
        "",
        "const defaultSessionLimit = 3600",
        "",
        "func flagset() *flag.FlagSet {",
        '\tf := flag.NewFlagSet("app", flag.ContinueOnError)',
        "\taddAuthFlags(f)",
        "\treturn f",
        "}",
        "",
        "func addAuthFlags(f *flag.FlagSet) {",
        '\tf.String("auth-client-id", "", "OAuth client ID")',
        '\tf.String("auth-issuer-url", "", "OAuth issuer URL")',
        '\tf.String("auth-callback-url", "", "OAuth callback URL")',
        '\tf.Int("session-limit", defaultSessionLimit,',
        '\t\t"Session lifetime in seconds")',
        "}",
        "",
        "func logSomething(zap Logger) {",
        '\tzap.String("trace-id", "abc")',
        "}",
      ].join("\n"),
      "docs/auth/oidc.md": [
        "# OIDC Setup",
        "",
        "Pass the following flags:",
        "",
        "- client ID: `-auth-client-id`",
        "- issuer URL: `-auth-issuer-url`",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/backend/pkg/config/config.go b/backend/pkg/config/config.go",
      "--- a/backend/pkg/config/config.go",
      "+++ b/backend/pkg/config/config.go",
      "@@ -14,3 +14,6 @@ func addAuthFlags(f *flag.FlagSet) {",
      ' \tf.String("auth-client-id", "", "OAuth client ID")',
      ' \tf.String("auth-issuer-url", "", "OAuth issuer URL")',
      '+\tf.String("auth-callback-url", "", "OAuth callback URL")',
      '+\tf.Int("session-limit", defaultSessionLimit,',
      '+\t\t"Session lifetime in seconds")',
      " }",
      "@@ -18,2 +21,3 @@",
      " func logSomething(zap Logger) {",
      '+\tzap.String("trace-id", "abc")',
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const addedFlags = analysis.surfaceChanges.filter((c) => c.kind === "flag_added");
    expect(addedFlags).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        new_flag: "--auth-callback-url",
        description: "OAuth callback URL",
      }),
    );
    expect(addedFlags).toContainEqual(
      expect.objectContaining({
        kind: "flag_added",
        new_flag: "--session-limit",
        description: "Session lifetime in seconds",
      }),
    );
    // Non-FlagSet receiver `zap.String("trace-id", "abc")` must NOT be extracted as a CLI flag.
    expect(addedFlags.some((c) => c.kind === "flag_added" && c.new_flag === "--trace-id")).toBe(false);

    // Must match docs/auth/oidc.md even when Go flags are documented with single dashes (`-auth-client-id`).
    const oidcCand = analysis.candidates.find((c) => c.path === "docs/auth/oidc.md");
    expect(oidcCand).toBeDefined();
    expect(
      oidcCand!.factChecks.some(
        (fc) => fc.fact.kind === "flag_added" && fc.fact.new_flag === "--auth-callback-url",
      ),
    ).toBe(true);
  });

  test("a Rust type moved to a different module keeps its removal, because its public path changed", () => {
    const repo = snapshotFromRecord({
      "crates/runtime/Cargo.toml": '[package]\nname = "runtime"\n',
      "crates/runtime/src/sync.rs": [
        "pub struct SyncOperation {",
        "    pub retries: usize,",
        "}",
      ].join("\n"),
      "crates/runtime/src/ops/mod.rs": "pub struct KeepOperation;\n",
      "docs/concepts/operations.md": [
        "# Operations",
        "",
        "## Reusable runtime components",
        "- `SyncOperation`: runs background sync.",
        "",
        "## App operations",
        "- `LegacyOperation`: old sync loop.",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/crates/runtime/src/ops/sync.rs b/crates/runtime/src/ops/sync.rs",
      "deleted file mode 100644",
      "--- a/crates/runtime/src/ops/sync.rs",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-pub struct SyncOperation {",
      "-    pub retries: usize,",
      "-}",
      "diff --git a/crates/runtime/src/sync.rs b/crates/runtime/src/sync.rs",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/crates/runtime/src/sync.rs",
      "@@ -0,0 +1,3 @@",
      "+pub struct SyncOperation {",
      "+    pub retries: usize,",
      "+}",
      "diff --git a/crates/runtime/src/ops/legacy.rs b/crates/runtime/src/ops/legacy.rs",
      "deleted file mode 100644",
      "--- a/crates/runtime/src/ops/legacy.rs",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-pub struct LegacyOperation;",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const exportChanges = analysis.surfaceChanges.filter((c) => c.kind === "export_changed");
    // runtime::ops::sync::SyncOperation is gone unless something re-exports it, which the diff can't prove.
    expect(exportChanges).toContainEqual(expect.objectContaining({ kind: "export_changed", change_type: "removed", old_name: "SyncOperation" }));
    // LegacyOperation was genuinely deleted: MUST still emit removed.
    expect(exportChanges).toContainEqual(
      expect.objectContaining({
        kind: "export_changed",
        change_type: "removed",
        old_name: "LegacyOperation",
      }),
    );
  });

  test("internal packages, CLI command helpers, internal-named exports, and generic Rust impl methods do not fire export_changed", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/cli","bin":{"demo":"dist/index.js"}}',
      "packages/cli/src/commands/auth.ts": [
        "export type DeviceAuthResult = { token: string } | null;",
        "export async function performDeviceAuth(): Promise<DeviceAuthResult> { return null; }",
        "export function registerAuth(program: Command) {",
        '  program.command("login").action(() => {});',
        '  program.command("logout").action(() => {});',
        '  program.command("status").action(() => {});',
        "}",
      ].join("\n"),
      "packages/core-internal/src/shared/http.ts": [
        "export function checkOrigin(url: string): boolean { return true; }",
        "export function normalizeOrigin(url: string): string { return url; }",
        "export function filterOrigin(url: string): boolean { return true; }",
      ].join("\n"),
      "packages/client/src/client.ts": [
        "export class ApiClient {}",
        "export interface ApiClientOptions {}",
        "export const clientInternals = {};",
      ].join("\n"),
      "crates/app/src/worker.rs": [
        "pub struct WorkerRunner;",
        "impl WorkerRunner {",
        "    pub fn new(limit: usize) -> Self { Self }",
        "}",
      ].join("\n"),
      "docs/cli.md": [
        "# CLI",
        "## Auth",
        "Run `demo login` and `demo logout`.",
      ].join("\n"),
      "docs/api.md": [
        "# API",
        "Use `ApiClient`, `ApiClientOptions`, `checkOrigin`, `normalizeOrigin`, `mcp.tool()`, and `OtherRunner::new()`.",
      ].join("\n"),
    });

    const diff = [
      fileDiff(
        "packages/cli/src/commands/auth.ts",
        [],
        [
          "export type DeviceAuthResult = { token: string } | null;",
          "export async function performDeviceAuth(): Promise<DeviceAuthResult> { return null; }",
          '  program.command("status").action(() => {});',
        ],
      ),
      fileDiff(
        "packages/core-internal/src/shared/http.ts",
        [],
        ["export function filterOrigin(url: string): boolean { return true; }"],
      ),
      fileDiff("packages/client/src/client.ts", [], ["export const clientInternals = {};"]),
      "diff --git a/crates/app/src/worker.rs b/crates/app/src/worker.rs",
      "--- a/crates/app/src/worker.rs",
      "+++ b/crates/app/src/worker.rs",
      "@@ -1,4 +1,4 @@",
      " pub struct WorkerRunner;",
      " impl WorkerRunner {",
      "-    pub fn new(limit: usize, verbose: bool) -> Self { Self }",
      "-    pub fn tool(&self) -> Tool { todo!() }",
      "+    pub fn new(limit: usize) -> Self { Self }",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const exportChanges = analysis.surfaceChanges.filter((c) => c.kind === "export_changed");
    const names = exportChanges.flatMap((c) => [c.old_name, c.new_name].filter((x): x is string => x !== null));

    expect(names).not.toContain("performDeviceAuth");
    expect(names).not.toContain("DeviceAuthResult");
    expect(names).not.toContain("filterOrigin");
    expect(names).not.toContain("clientInternals");
    expect(names).not.toContain("tool");
    expect(names).not.toContain("new");

    // Genuine newly registered CLI subcommand `.command("status")` MUST still be extracted!
    expect(exportChanges).toContainEqual(
      expect.objectContaining({
        kind: "export_changed",
        change_type: "added",
        new_name: "status",
      }),
    );
  });

  test("env_added matches dedicated env-var reference docs via prefix even without two same-file sibling env vars", () => {
    const repo = snapshotFromRecord({
      "crates/app/src/shell.rs": [
        "pub fn resolve_shell() -> String {",
        '    std::env::var("QUARTZ_SHELL").unwrap_or_else(|_| "/bin/sh".to_string())',
        "}",
      ].join("\n"),
      "crates/app/src/security.rs": [
        "pub fn guard_override() -> Option<bool> {",
        '    std::env::var("POLICY_GUARD_ENABLED_OVERRIDE").ok().map(|v| v == "true")',
        "}",
      ].join("\n"),
      "docs/guides/environment-variables.md": [
        "# Environment Variables",
        "",
        "## Tool Configuration",
        "| Variable | Description |",
        "| --- | --- |",
        "| `QUARTZ_TIMEOUT` | Command timeout |",
        "| `QUARTZ_WORKDIR` | Working directory |",
        "| `QUARTZ_LOG_FORMAT` | Output format |",
        "",
        "## Security and Privacy",
        "| Variable | Description |",
        "| --- | --- |",
        "| `POLICY_GUARD_ENABLED` | Enable prompt guard |",
        "| `POLICY_GUARD_THRESHOLD` | Sensitivity threshold |",
      ].join("\n"),
      "docs/quickstart.md": [
        "# Quickstart",
        "Set `QUARTZ_PROVIDER` to get started.",
      ].join("\n"),
    });

    const diff =
      fileDiff("crates/app/src/shell.rs", [], ['    std::env::var("QUARTZ_SHELL").unwrap_or_else(|_| "/bin/sh".to_string())']) +
      fileDiff(
        "crates/app/src/security.rs",
        [],
        ['    std::env::var("POLICY_GUARD_ENABLED_OVERRIDE").ok().map(|v| v == "true")'],
      );

    const analysis = analyzeDeterministic(diff, repo);
    const envDoc = analysis.candidates.find((c) => c.path === "docs/guides/environment-variables.md");
    expect(envDoc).toBeDefined();
    expect(
      envDoc!.factChecks.some((fc) => fc.fact.kind === "env_added" && fc.fact.new_env === "QUARTZ_SHELL"),
    ).toBe(true);
    expect(
      envDoc!.factChecks.some(
        (fc) =>
          fc.fact.kind === "env_added" &&
          fc.fact.new_env === "POLICY_GUARD_ENABLED_OVERRIDE" &&
          fc.section.id === "docs/guides/environment-variables.md#security-and-privacy",
      ),
    ).toBe(true);
    // Unrelated quickstart with only one env var must NOT be nominated.
    expect(analysis.candidates.find((c) => c.path === "docs/quickstart.md")).toBeUndefined();
  });

  test("scopes package.json scripts and skips example manifests, Go JSON DTO tags, and template dotfiles", () => {
    const repo = snapshotFromRecord({
      "package.json": JSON.stringify(
        {
          name: "monorepo",
          scripts: {
            "docs:dev": "vitepress dev",
            "docs:build": "vitepress build",
            "check:skills": "tsx scripts/check-skills.ts",
          },
        },
        null,
        2,
      ),
      "test/conformance/package.json": JSON.stringify(
        {
          name: "conformance",
          scripts: {
            "test:conformance:server": "runner server",
            "test:conformance:client": "runner client",
          },
        },
        null,
        2,
      ),
      "test/conformance/README.md": [
        "# Conformance",
        "Run `npm run test:conformance:server` and `npm run test:conformance:client`.",
      ].join("\n"),
      "README.md": [
        "# Monorepo",
        "## Building docs locally",
        "Run `pnpm docs:dev` or `pnpm docs:build`.",
      ].join("\n"),
      "plugins/examples/activity/package.json": JSON.stringify(
        {
          name: "example-activity",
          scripts: {
            build: "plugin build",
            lint: "plugin lint",
            test: "plugin test",
            i18n: "plugin i18n",
          },
        },
        null,
        2,
      ),
      "docs/development/plugins/getting-started.md": [
        "# Plugin Getting Started",
        "Run `npm run build`, `npm run lint`, and `npm run test`.",
      ].join("\n"),
      "backend/cmd/cluster.go": [
        "package main",
        "type Cluster struct {",
        '\tAuthType string `json:"auth_type"`',
        '\tError string `json:"error,omitempty"`',
        '\tUsesServiceAccountToken bool `json:"uses_service_account_token,omitempty"`',
        "}",
      ].join("\n"),
      "plugins/kit/template-agents/config/.codex/config.toml": [
        "[mcp_servers.helm]",
        'command = "helm"',
        'args = ["mcp"]',
        "[mcp_servers.helm.env]",
        'ALLOWED_TOOLS = "install"',
      ].join("\n"),
      "docs/cluster.md": [
        "# Cluster",
        "Fields: `auth_type`, `error`, `command`, `args`.",
      ].join("\n"),
    });

    const diff = [
      fileDiff("package.json", [], ['    "check:skills": "tsx scripts/check-skills.ts",']),
      fileDiff("plugins/examples/activity/package.json", [], ['    "i18n": "plugin i18n"']),
      fileDiff(
        "backend/cmd/cluster.go",
        [],
        ['\tUsesServiceAccountToken bool `json:"uses_service_account_token,omitempty"`'],
      ),
      fileDiff(
        "plugins/kit/template-agents/config/.codex/config.toml",
        [],
        ['ALLOWED_TOOLS = "install"'],
      ),
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    // Example package.json scripts must not emit facts.
    expect(
      analysis.surfaceChanges.some(
        (c) => c.kind === "script_or_command_changed" && c.file.includes("examples/"),
      ),
    ).toBe(false);
    // Go JSON response struct tags in non-config files and template dot-dir TOML must not emit config_key_changed.
    expect(analysis.surfaceChanges.filter((c) => c.kind === "config_key_changed")).toEqual([]);
    // Root package.json check:skills must not match subpackage conformance README or unrelated docs:dev section.
    expect(analysis.candidates.find((c) => c.path === "test/conformance/README.md")).toBeUndefined();
    expect(analysis.candidates.find((c) => c.path === "README.md")).toBeUndefined();
    expect(analysis.candidates.find((c) => c.path === "docs/development/plugins/getting-started.md")).toBeUndefined();
    expect(analysis.candidates.find((c) => c.path === "docs/cluster.md")).toBeUndefined();
  });

  test("adding strict validation parser to an existing CLI flag extracts a surface change and matches its flag docs", () => {
    const repo = snapshotFromRecord({
      "packages/server/package.json": '{"name":"@demo/server","bin":{"demo-mcp":"dist/index.js"}}',
      "packages/server/src/index.ts": [
        'import { Command, InvalidArgumentError } from "commander";',
        "const DEFAULT_PORT = 3000;",
        "const program = new Command()",
        '  .option("--transport <stdio|http>", "transport type", "stdio")',
        "  .option(",
        '    "--port <number>",',
        '    "port for HTTP transport",',
        "    (value: string) => {",
        "      // 0 means ephemeral port.",
        "      // Reject anything outside TCP port range.",
        "      if (!/^\\d+$/.test(value) || Number(value) > 65535) {",
        '        throw new InvalidArgumentError("Must be an integer 0-65535.");',
        "      }",
        "      return Number(value);",
        "    },",
        "    DEFAULT_PORT",
        "  )",
        '  .option("--api-key <key>", "API key")',
        "  .parse(process.argv);",
      ].join("\n"),
      "docs/developer.mdx": [
        "# Developer Guide",
        "",
        "## CLI Arguments",
        "",
        "`demo-mcp` accepts the following CLI flags:",
        "",
        "| Flag | Description | Default |",
        "| --- | --- | --- |",
        "| `--transport <stdio|http>` | Transport to use. | `stdio` |",
        "| `--port <number>` | Port to listen on when using `http` transport. | `3000` |",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/server/src/index.ts b/packages/server/src/index.ts",
      "--- a/packages/server/src/index.ts",
      "+++ b/packages/server/src/index.ts",
      "@@ -3,5 +3,17 @@",
      " const program = new Command()",
      '   .option("--transport <stdio|http>", "transport type", "stdio")',
      '-  .option("--port <number>", "port for HTTP transport", DEFAULT_PORT.toString())',
      "+  .option(",
      '+    "--port <number>",',
      '+    "port for HTTP transport",',
      "+    (value: string) => {",
      "+      // 0 means ephemeral port.",
      "+      // Reject anything outside TCP port range.",
      "+      if (!/^\\d+$/.test(value) || Number(value) > 65535) {",
      '+        throw new InvalidArgumentError("Must be an integer 0-65535.");',
      "+      }",
      "+      return Number(value);",
      "+    },",
      "+    DEFAULT_PORT",
      "+  )",
      '   .option("--api-key <key>", "API key")',
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const behaviorChange = analysis.surfaceChanges.find(
      (c) => c.kind === "command_behavior_changed" && c.subject.includes("--port"),
    );
    expect(behaviorChange).toBeDefined();
    const devDoc = analysis.candidates.find((c) => c.path === "docs/developer.mdx");
    expect(devDoc).toBeDefined();
    expect(
      devDoc!.factChecks.some(
        (fc) =>
          fc.fact.kind === "command_behavior_changed" &&
          fc.fact.subject.includes("--port") &&
          fc.section.id === "docs/developer.mdx#cli-arguments",
      ),
    ).toBe(true);
  });

  test("flag_added question criteria do not require multi-option lists for dedicated command usage sections", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/cli","bin":{"demo":"dist/index.js"}}',
      "packages/cli/src/commands/docs.ts": [
        "export function register(program: Command): void {",
        '  program.command("docs")',
        '    .option("--json", "Output as JSON")',
        '    .option("--language <lang>", "Preferred language")',
        '    .option("--tag <version>", "Library version tag");',
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# demo",
        "",
        "## Usage",
        "",
        "### Query documentation",
        "",
        "Fetch documentation for a library.",
        "",
        "```bash",
        'demo docs /org/lib "hooks"',
        "",
        "# Output as JSON",
        'demo docs /org/lib "hooks" --json',
        "```",
      ].join("\n"),
    });

    const diff = fileDiff(
      "packages/cli/src/commands/docs.ts",
      [],
      ['    .option("--tag <version>", "Library version tag");'],
    );
    const analysis = analyzeDeterministic(diff, repo);
    const cand = analysis.candidates.find((c) => c.path === "packages/cli/README.md")!;
    expect(cand).toBeDefined();
    const built = buildTextDriftRequest({
      docPath: cand.path,
      docContent: repo.readText(cand.path)!,
      factChecks: cand.factChecks,
    });
    const q = built.request.questions.c0__lists_options_without_new_flag;
    expect(q?.type).toBe("noul");
    if (q?.type === "noul") {
      const trueCrit = String(q.criteria?.true ?? "");
      expect(trueCrit).not.toContain("multi-option");
      expect(trueCrit).toMatch(/general command usage section/i);
    }
  });

  test("Go FlagSet siblings scope to their enclosing registration helper function", () => {
    const repo = snapshotFromRecord({
      "backend/pkg/config/config.go": [
        "package config",
        'import "flag"',
        "func addCacheFlags(f *flag.FlagSet) {",
        '\tf.Bool("cache-enabled", false, "Enable response cache")',
        '\tf.Int("cache-max-items", 256, "Max cached items")',
        "}",
        "func addAuthFlags(f *flag.FlagSet) {",
        '\tf.String("auth-client-id", "", "Client ID")',
        '\tf.String("auth-issuer-url", "", "Issuer URL")',
        "}",
      ].join("\n"),
      "docs/backend.md": "## Response cache\nWith `--cache-enabled`, responses are shared.\n",
      "docs/auth.md": "## Auth\nPass `-auth-client-id` and `-auth-issuer-url`.\n",
    });

    const diff = [
      "diff --git a/backend/pkg/config/config.go b/backend/pkg/config/config.go",
      "--- a/backend/pkg/config/config.go",
      "+++ b/backend/pkg/config/config.go",
      "@@ -3,3 +3,4 @@",
      " func addCacheFlags(f *flag.FlagSet) {",
      ' \tf.Bool("cache-enabled", false, "Enable response cache")',
      '+\tf.Int("cache-max-items", 256, "Max cached items")',
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const candPaths = analysis.candidates.map((c) => c.path);
    expect(candPaths).toContain("docs/backend.md");
    expect(candPaths).not.toContain("docs/auth.md");
  });

  test("cross-file export reconciliation keeps removals across different packages, entry points, or incompatible signatures", () => {
    const repo = snapshotFromRecord({
      "packages/foo/package.json": JSON.stringify({
        name: "@demo/foo",
        exports: {
          ".": "./src/index.ts",
          "./shared": "./dist/shared.js",
          "./alpha": "./src/alpha.ts",
          "./beta": "./src/beta.ts",
        },
      }),
      "packages/foo/src/index.ts": "export function keepFoo(): void {}\n",
      "packages/foo/src/shared.ts": [
        "export function movedSameEntry(id: number): string { return String(id); }",
        "export function changedSigMove(user: string): string { return user; }",
      ].join("\n"),
      "packages/foo/src/alpha.ts": "export function keepAlpha(): void {}\n",
      "packages/foo/src/beta.ts": "export function subEntryMove(id: number): number { return id; }\n",
      "packages/bar/package.json": JSON.stringify({ name: "@demo/bar", exports: { ".": "./src/index.ts" } }),
      "packages/bar/src/index.ts": "export function lookupWidget(user: string): string { return user; }\n",
      "packages/foo/README.md": [
        "# @demo/foo",
        "```ts",
        'import { lookupWidget } from "@demo/foo";',
        'import { movedSameEntry, changedSigMove } from "@demo/foo/shared";',
        'import { subEntryMove } from "@demo/foo/alpha";',
        "```",
      ].join("\n"),
    });

    const diff = [
      fileDiff(
        "packages/foo/src/index.ts",
        ["export function lookupWidget(id: number): string { return String(id); }"],
        [],
      ),
      [
        "diff --git a/packages/foo/src/shared.js b/packages/foo/src/shared.js",
        "deleted file mode 100644",
        "--- a/packages/foo/src/shared.js",
        "+++ /dev/null",
        "@@ -1,2 +0,0 @@",
        "-export function movedSameEntry(id: number): string { return String(id); }",
        "-export function changedSigMove(id: number): string { return String(id); }",
      ].join("\n"),
      [
        "diff --git a/packages/foo/src/shared.ts b/packages/foo/src/shared.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/packages/foo/src/shared.ts",
        "@@ -0,0 +1,2 @@",
        "+export function movedSameEntry(id: number): string { return String(id); }",
        "+export function changedSigMove(user: string): string { return user; }",
      ].join("\n"),
      fileDiff("packages/foo/src/alpha.ts", ["export function subEntryMove(id: number): number { return id; }"], []),
      fileDiff("packages/foo/src/beta.ts", [], ["export function subEntryMove(id: number): number { return id; }"]),
      fileDiff(
        "packages/bar/src/index.ts",
        [],
        ["export function lookupWidget(user: string): string { return user; }"],
      ),
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const removedExports = analysis.surfaceChanges.filter(
      (c): c is Extract<typeof c, { kind: "export_changed" }> =>
        c.kind === "export_changed" && c.change_type === "removed",
    );
    const removedNames = removedExports.map((c) => c.old_name);

    // Cross-package removal (@demo/foo -> @demo/bar) with incompatible signature MUST remain.
    expect(removedNames).toContain("lookupWidget");
    // Cross-entry-point move (./alpha -> ./beta) MUST remain.
    expect(removedNames).toContain("subEntryMove");
    // Same-package move with incompatible signature MUST remain.
    expect(removedNames).toContain("changedSigMove");
    // One-to-one move within the same package entry point with compatible signature IS suppressed.
    expect(removedNames).not.toContain("movedSameEntry");

    const fooReadme = analysis.candidates.find((c) => c.path === "packages/foo/README.md");
    expect(fooReadme).toBeDefined();
    expect(
      fooReadme!.factChecks.some(
        (fc) => fc.fact.kind === "export_changed" && fc.fact.change_type === "removed" && fc.fact.old_name === "lookupWidget",
      ),
    ).toBe(true);
  });

  test("Go FlagSet receiver resolution stays within lexical scope and diff side so unrelated receivers do not hide removals", () => {
    const repo = snapshotFromRecord({
      "cmd/app/root.go": [
        "package app",
        'import "github.com/spf13/cobra"',
        'var rootCmd = &cobra.Command{Use: "app"}',
      ].join("\n"),
      "cmd/app/flags.go": [
        "package app",
        'import "flag"',
        "func init() {",
        '\trootCmd.Flags().String("keep-cobra", "", "keep cobra")',
        "}",
        "func addFlags(f *flag.FlagSet) {",
        '\tf.String("keep-flag", "", "keep")',
        "}",
        "func logLocal(f *Logger) {",
        '\tf.String("trace-id", "abc")',
        "}",
      ].join("\n"),
      "cmd/app/logger.go": [
        "package app",
        "type Logger struct{}",
        "func (l *Logger) String(k, v string) {}",
        "func (l *Logger) String3(k, v, d string) {}",
        "func logSibling(f *Logger) {",
        '\tf.String("trace-id", "abc")',
        "}",
      ].join("\n"),
      "cmd/app/rebind.go": [
        "package app",
        "func run(f *Logger) {",
        '\tf.String("old-mode", "fast")',
        "}",
        "func rebindSigOnly(f *Logger) {",
        '\tf.String("sig-only-mode", "fast", "mode")',
        "}",
      ].join("\n"),
      "README.md": [
        "# App",
        "Run `app --trace-id abc --old-mode fast --sig-only-mode fast --keep-cobra x`.",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/cmd/app/flags.go b/cmd/app/flags.go",
      "--- a/cmd/app/flags.go",
      "+++ b/cmd/app/flags.go",
      "@@ -6,4 +6,3 @@",
      " func addFlags(f *flag.FlagSet) {",
      ' \tf.String("keep-flag", "", "keep")',
      '-\tf.String("trace-id", "", "trace id")',
      " }",
      "diff --git a/cmd/app/rebind.go b/cmd/app/rebind.go",
      "--- a/cmd/app/rebind.go",
      "+++ b/cmd/app/rebind.go",
      "@@ -1,7 +1,7 @@",
      " package app",
      "-func run(f *flag.FlagSet) {",
      '-\tf.String("old-mode", "fast", "mode")',
      "+func run(f *Logger) {",
      '+\tf.String("old-mode", "fast")',
      " }",
      "-func rebindSigOnly(f *flag.FlagSet) {",
      "+func rebindSigOnly(f *Logger) {",
      ' \tf.String("sig-only-mode", "fast", "mode")',
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const detErrors = analysis.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );
    expect(detErrors.map((f) => f.subject)).toContain("--trace-id");
    expect(detErrors.map((f) => f.subject)).toContain("--old-mode");
    expect(detErrors.map((f) => f.subject)).toContain("--sig-only-mode");
    expect(detErrors.map((f) => f.subject)).not.toContain("--keep-cobra");
  });

  test("explicit package exports override path guesses and generic or internal export removals lower weight instead of dropping", () => {
    const repo = snapshotFromRecord({
      "packages/core/package.json": JSON.stringify({
        name: "@demo/core",
        exports: {
          ".": "./src/index.ts",
          "./commands": "./src/commands/dispatch.ts",
        },
      }),
      "packages/core/src/commands/dispatch.ts": "export function keepCommand(): void {}\n",
      "packages/core/src/index.ts": "export function keepPublic(): void {}\n",
      "packages/core/src/internal/helper.ts": "export function keepInternal(): void {}\n",
      "docs/commands.md": [
        "# Commands",
        "Call `dispatchTask()` from `@demo/core/commands`.",
      ].join("\n"),
      "docs/parser.md": [
        "# Parser",
        "Call `parse(input)` from `@demo/core`.",
      ].join("\n"),
      "docs/internal-guide.md": [
        "# Internal",
        "Uses `legacyInternalHelper()`.",
      ].join("\n"),
    });

    const diff = [
      fileDiff("packages/core/src/commands/dispatch.ts", ["export function dispatchTask(id: string): void {}"], []),
      fileDiff("packages/core/src/index.ts", ["export function parse(input: string): unknown { return input; }"], []),
      fileDiff("packages/core/src/internal/helper.ts", ["export function legacyInternalHelper(): void {}"], []),
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const commandsCand = analysis.candidates.find((c) => c.path === "docs/commands.md");
    const parserCand = analysis.candidates.find((c) => c.path === "docs/parser.md");
    const internalCand = analysis.candidates.find((c) => c.path === "docs/internal-guide.md");

    expect(commandsCand).toBeDefined();
    expect(parserCand).toBeDefined();
    expect(internalCand).toBeDefined();

    // Explicit `./commands` export keeps full weight; generic name (`parse`) and unexported internal path lower weight.
    expect(commandsCand!.weight).toBeGreaterThan(parserCand!.weight);
    expect(commandsCand!.weight).toBeGreaterThan(internalCand!.weight);
    expect(commandsCand!.factChecks[0]!.priority).toBeGreaterThan(parserCand!.factChecks[0]!.priority);
    expect(commandsCand!.factChecks[0]!.priority).toBeGreaterThan(internalCand!.factChecks[0]!.priority);
  });

  test("removed Go flags trigger deterministic errors for single-dash long and short spellings", () => {
    const repo = snapshotFromRecord({
      "cmd/tool/main.go": [
        "package main",
        'import "flag"',
        "func main() {",
        '\tflag.String("keep", "", "keep")',
        "\tflag.Parse()",
        "}",
      ].join("\n"),
      "README.md": [
        "# Tool",
        "```sh",
        "tool -output-file out.txt",
        "tool -q",
        "```",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/cmd/tool/main.go b/cmd/tool/main.go",
      "--- a/cmd/tool/main.go",
      "+++ b/cmd/tool/main.go",
      "@@ -3,5 +3,3 @@",
      " func main() {",
      ' \tflag.String("keep", "", "keep")',
      '-\tflag.String("output-file", "", "output file")',
      '-\tflag.Bool("q", false, "quiet mode")',
      " \tflag.Parse()",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const detErrors = analysis.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error" && f.doc === "README.md",
    );
    expect(detErrors.map((f) => f.subject)).toContain("--output-file");
    expect(detErrors.map((f) => f.subject)).toContain("--q");

    const readmeCand = analysis.candidates.find((c) => c.path === "README.md");
    expect(readmeCand).toBeDefined();
    expect(
      readmeCand!.factChecks.some((fc) => fc.fact.kind === "flag_removed" && fc.fact.old_flag === "--q"),
    ).toBe(true);
  });

  test("script matching resolves explicit prefix, workspace, and cd targets before falling back to nearest manifest", () => {
    const repo = snapshotFromRecord({
      "package.json": JSON.stringify({ name: "root-monorepo", scripts: { test: "vitest" } }),
      "packages/app/package.json": JSON.stringify({ name: "@demo/app", scripts: { test: "vitest" } }),
      "packages/app/README.md": [
        "# App",
        "Run root smoke checks:",
        "```sh",
        "npm --prefix ../.. run smoke:prod",
        "```",
      ].join("\n"),
      "packages/parent/package.json": JSON.stringify({ name: "@demo/parent", scripts: { lint: "eslint" } }),
      "packages/parent/sub/package.json": JSON.stringify({
        name: "@demo/sub",
        scripts: { "build:check": "tsc --noEmit" },
      }),
      "packages/parent/sub/README.md": [
        "# Sub",
        "```sh",
        "npm run build:check",
        "```",
      ].join("\n"),
      "README.md": [
        "# Root",
        "## Subpackage",
        "```sh",
        "npm -w @demo/sub run build:check",
        "```",
        "## Parent",
        "```sh",
        "cd packages/parent && npm run build:check",
        "```",
        "## Chained",
        "```sh",
        "npm -w @demo/sub run lint && npm -w @demo/parent run build:check",
        "```",
      ].join("\n"),
      "docs/guide.md": [
        "# Guide",
        "```sh",
        "cd ./packages/parent && npm run build:check",
        "```",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -2,4 +2,3 @@",
      '   "scripts": {',
      '     "test": "vitest",',
      '-    "smoke:prod": "node smoke.js"',
      "   }",
      "diff --git a/packages/parent/package.json b/packages/parent/package.json",
      "--- a/packages/parent/package.json",
      "+++ b/packages/parent/package.json",
      "@@ -2,4 +2,3 @@",
      '   "scripts": {',
      '     "lint": "eslint",',
      '-    "build:check": "tsc --noEmit"',
      "   }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    // Workspace README invoking root script via `--prefix ../..` MUST match.
    const appReadme = analysis.candidates.find((c) => c.path === "packages/app/README.md");
    expect(appReadme).toBeDefined();
    expect(
      appReadme!.factChecks.some(
        (fc) => fc.fact.kind === "script_or_command_changed" && fc.fact.old_name === "smoke:prod",
      ),
    ).toBe(true);

    // Nested subpackage with its own surviving `build:check` script MUST NOT be flagged by parent removal.
    expect(analysis.candidates.find((c) => c.path === "packages/parent/sub/README.md")).toBeUndefined();

    // Root README: `cd packages/parent && npm run build:check` and chained `-w @demo/parent` match; `-w @demo/sub` does not.
    const rootReadme = analysis.candidates.find((c) => c.path === "README.md");
    expect(rootReadme).toBeDefined();
    expect(rootReadme!.factChecks.map((fc) => fc.section.id)).toEqual(["README.md#parent", "README.md#chained"]);

    // Guide under docs/ using `cd ./packages/parent && npm run build:check` resolves to packages/parent.
    const guideDoc = analysis.candidates.find((c) => c.path === "docs/guide.md");
    expect(guideDoc).toBeDefined();
  });

  test("env-prefix matching accepts plural Environment variables headings and skips ignored mentions", () => {
    const repo = snapshotFromRecord({
      "src/shell.ts": 'export const sh = process.env.QUARTZ_SHELL ?? "/bin/sh";\n',
      "docs/config.md": [
        "# Configuration",
        "## Environment variables",
        "- `QUARTZ_TIMEOUT`",
        "- `QUARTZ_WORKDIR`",
      ].join("\n"),
      "docs/ignored.md": [
        "# Configuration",
        "## Environment variables",
        "<!-- docs-drift-ignore -->",
        "- `QUARTZ_TIMEOUT`",
        "<!-- docs-drift-ignore -->",
        "- `QUARTZ_WORKDIR`",
      ].join("\n"),
    });

    const diff = fileDiff("src/shell.ts", [], ['export const sh = process.env.QUARTZ_SHELL ?? "/bin/sh";']);
    const analysis = analyzeDeterministic(diff, repo);

    const configCand = analysis.candidates.find((c) => c.path === "docs/config.md");
    expect(configCand).toBeDefined();
    expect(
      configCand!.factChecks.some((fc) => fc.fact.kind === "env_added" && fc.fact.new_env === "QUARTZ_SHELL"),
    ).toBe(true);

    // Ignored env mentions must not satisfy the 2-sibling threshold.
    expect(analysis.candidates.find((c) => c.path === "docs/ignored.md")).toBeUndefined();
  });

  test("command usage lines with explicit option placeholders become candidates when the first flag is added", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/cli","bin":{"demo":"dist/index.js"}}',
      "packages/cli/src/commands/docs.ts": [
        "export function register(program: Command): void {",
        '  program.command("docs")',
        '    .option("--tag <version>", "Library version tag");',
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# demo",
        "## Usage",
        "### Query documentation",
        "```bash",
        "demo docs [options] <query>",
        "```",
        "### Other command",
        "```bash",
        "demo other [options] <query>",
        "```",
      ].join("\n"),
    });

    const diff = fileDiff(
      "packages/cli/src/commands/docs.ts",
      [],
      ['    .option("--tag <version>", "Library version tag");'],
    );

    const analysis = analyzeDeterministic(diff, repo);
    const readmeCand = analysis.candidates.find((c) => c.path === "packages/cli/README.md");
    expect(readmeCand).toBeDefined();
    expect(
      readmeCand!.factChecks.some(
        (fc) =>
          fc.fact.kind === "flag_added" &&
          fc.fact.new_flag === "--tag" &&
          fc.section.id === "packages/cli/README.md#query-documentation",
      ),
    ).toBe(true);
    expect(
      readmeCand!.factChecks.some((fc) => fc.section.id === "packages/cli/README.md#other-command"),
    ).toBe(false);
  });

  test("export reconciliation keeps removals when conditions differ, manifests change exports, or files are outside public routes", () => {
    const repo = snapshotFromRecord({
      // Case 1: root import -> require move
      "packages/cond/package.json": JSON.stringify({
        name: "@demo/cond",
        exports: {
          ".": {
            import: "./src/esm.ts",
            require: "./src/cjs.ts",
          },
        },
      }),
      "packages/cond/src/esm.ts": "export function keepEsm(): void {}\n",
      "packages/cond/src/cjs.ts": "export function widget(id: string): string { return id; }\n",
      // Case 2: exports["."] repointed while moving widget between two files outside the new entry point
      "packages/repoint/package.json": JSON.stringify(
        {
          name: "@demo/repoint",
          exports: {
            ".": "./src/entry.ts",
          },
        },
        null,
        2,
      ),
      "packages/repoint/src/entry.ts": "export function keepEntry(): void {}\n",
      "packages/repoint/src/a.ts": "export function keepA(): void {}\n",
      "packages/repoint/src/b.ts": "export function repointedWidget(id: string): string { return id; }\n",
      // Case 3: unmapped files outside exports even when manifest is unchanged
      "packages/unmapped/package.json": JSON.stringify({
        name: "@demo/unmapped",
        exports: {
          ".": "./src/index.ts",
        },
      }),
      "packages/unmapped/src/index.ts": "export function keepRoot(): void {}\n",
      "packages/unmapped/src/left.ts": "export function keepLeft(): void {}\n",
      "packages/unmapped/src/right.ts": "export function unmappedWidget(id: string): string { return id; }\n",
      // Case 4: unchanged compiled export target moving from .js to .ts on identical complete route
      "packages/same-route/package.json": JSON.stringify({
        name: "@demo/same-route",
        exports: {
          ".": {
            import: "./dist/index.js",
          },
        },
      }),
      "packages/same-route/src/index.ts": "export function sameRouteWidget(id: string): string { return id; }\n",
    });

    const diff = [
      fileDiff("packages/cond/src/esm.ts", ["export function widget(id: string): string { return id; }"], []),
      fileDiff("packages/cond/src/cjs.ts", [], ["export function widget(id: string): string { return id; }"]),
      [
        "diff --git a/packages/repoint/package.json b/packages/repoint/package.json",
        "--- a/packages/repoint/package.json",
        "+++ b/packages/repoint/package.json",
        "@@ -2,4 +2,4 @@",
        '   "name": "@demo/repoint",',
        '   "exports": {',
        '-    ".": "./src/a.ts"',
        '+    ".": "./src/entry.ts"',
        "   }",
      ].join("\n"),
      fileDiff("packages/repoint/src/a.ts", ["export function repointedWidget(id: string): string { return id; }"], []),
      fileDiff("packages/repoint/src/b.ts", [], ["export function repointedWidget(id: string): string { return id; }"]),
      fileDiff("packages/unmapped/src/left.ts", ["export function unmappedWidget(id: string): string { return id; }"], []),
      fileDiff("packages/unmapped/src/right.ts", [], ["export function unmappedWidget(id: string): string { return id; }"]),
      [
        "diff --git a/packages/same-route/src/index.js b/packages/same-route/src/index.js",
        "deleted file mode 100644",
        "--- a/packages/same-route/src/index.js",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-export function sameRouteWidget(id: string): string { return id; }",
      ].join("\n"),
      [
        "diff --git a/packages/same-route/src/index.ts b/packages/same-route/src/index.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/packages/same-route/src/index.ts",
        "@@ -0,0 +1 @@",
        "+export function sameRouteWidget(id: string): string { return id; }",
      ].join("\n"),
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const removedNames = analysis.surfaceChanges
      .filter((c): c is Extract<typeof c, { kind: "export_changed" }> => c.kind === "export_changed" && c.change_type === "removed")
      .map((c) => c.old_name);

    expect(removedNames).toContain("widget");
    expect(removedNames).toContain("repointedWidget");
    expect(removedNames).toContain("unmappedWidget");
    expect(removedNames).not.toContain("sameRouteWidget");
  });

  test("moved Rust exports reconcile only when their module path stays the same, and files outside a package never reconcile", () => {
    const repo = snapshotFromRecord({
      "crates/codec/Cargo.toml": '[package]\nname = "codec"\n',
      "crates/codec/src/lib.rs": "pub mod modern;\npub mod wire;\n",
      "crates/codec/src/modern.rs": "pub fn encode_record(id: u32) -> u32 { id }\n",
      "crates/codec/src/wire/mod.rs": "pub fn decode_frame(id: u32) -> u32 { id }\n",
      "scripts/new_place.ts": "export function looseHelper(id: string): string { return id; }\n",
    });
    const diff = [
      // Different module path: example::legacy::encode_record no longer exists.
      fileDiff("crates/codec/src/legacy.rs", ["pub fn encode_record(id: u32) -> u32 { id }"], []),
      fileDiff("crates/codec/src/modern.rs", [], ["pub fn encode_record(id: u32) -> u32 { id }"]),
      // Same module path: src/wire.rs and src/wire/mod.rs are both codec::wire.
      fileDiff("crates/codec/src/wire.rs", ["pub fn decode_frame(id: u32) -> u32 { id }"], []),
      fileDiff("crates/codec/src/wire/mod.rs", [], ["pub fn decode_frame(id: u32) -> u32 { id }"]),
      // Files outside any package have no provable route, so a move keeps the removal.
      fileDiff("scripts/old_place.ts", ["export function looseHelper(id: string): string { return id; }"], []),
      fileDiff("scripts/new_place.ts", [], ["export function looseHelper(id: string): string { return id; }"]),
    ].join("\n");

    const removedNames = analyzeDeterministic(diff, repo)
      .surfaceChanges.filter((c): c is Extract<typeof c, { kind: "export_changed" }> => c.kind === "export_changed" && c.change_type === "removed")
      .map((c) => c.old_name);

    expect(removedNames).toContain("encode_record");
    expect(removedNames).toContain("looseHelper");
    expect(removedNames).not.toContain("decode_frame");
  });

  test("Go flag scanner parses arguments from each matched call offset on multi-call lines", () => {
    const headGo = [
      "package main",
      'import "flag"',
      "func main() {",
      '\tlog.String("mode", "fast"); flag.String("keep", "", "keep")',
      "\tflag.Parse()",
      "}",
    ].join("\n");

    const headCalls = extractGoFlagsFromText(headGo);
    expect(headCalls.map((c) => c.flag)).toEqual(["--keep"]);

    const repo = snapshotFromRecord({
      "cmd/tool/main.go": headGo,
      "README.md": "# Tool\nRun `tool --mode fast`.\n",
    });
    const diff = [
      "diff --git a/cmd/tool/main.go b/cmd/tool/main.go",
      "--- a/cmd/tool/main.go",
      "+++ b/cmd/tool/main.go",
      "@@ -3,5 +3,4 @@",
      " func main() {",
      '-\tflag.String("mode", "fast", "mode")',
      ' \tlog.String("mode", "fast"); flag.String("keep", "", "keep")',
      " \tflag.Parse()",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const detErrors = analysis.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );
    expect(detErrors.map((f) => f.subject)).toContain("--mode");
  });

  test("Go flag scanner stays linear on long identifiers and dotted chains", () => {
    const longIdent = "a".repeat(10_000);
    const longDotted = Array.from({ length: 3_000 }, (_, i) => `p${i}`).join(".");
    const goSrc = [
      "package main",
      'import "flag"',
      `var x = ${longIdent}`,
      "func main() {",
      `\t_ = ${longIdent}`,
      `\t_ = ${longDotted}`,
      '\tflag.String("keep", "", "keep")',
      "}",
    ].join("\n");

    const t0 = performance.now();
    const calls = extractGoFlagsFromText(goSrc);
    const elapsedMs = performance.now() - t0;

    expect(calls.map((c) => c.flag)).toEqual(["--keep"]);
    expect(elapsedMs).toBeLessThan(150);
  });

  test("export signature comparisons use complete normalized signatures while truncating displayed text", () => {
    const sharedParams = Array.from({ length: 14 }, (_, i) => `paramNumber${i}WithLongDescriptiveName: string`).join(", ");
    const beforeSig = `export function runLongPipeline(${sharedParams}, trailingOption: string): Promise<void> {`;
    const afterSig = `export function runLongPipeline(${sharedParams}, trailingOption: number): Promise<void> {`;
    expect(beforeSig.length).toBeGreaterThan(350);

    const repo = snapshotFromRecord({
      "packages/sdk/package.json": JSON.stringify({
        name: "@demo/sdk",
        exports: { ".": "./dist/index.js" },
      }),
      "packages/sdk/src/index.ts": `${afterSig}\n  return Promise.resolve();\n}\n`,
    });

    const diff = [
      "diff --git a/packages/sdk/src/index.ts b/packages/sdk/src/index.ts",
      "--- a/packages/sdk/src/index.ts",
      "+++ b/packages/sdk/src/index.ts",
      "@@ -1,3 +1,3 @@",
      `-${beforeSig}`,
      `+${afterSig}`,
      "   return Promise.resolve();",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const sigChange = analysis.surfaceChanges.find(
      (c): c is Extract<typeof c, { kind: "export_changed" }> =>
        c.kind === "export_changed" &&
        c.change_type === "signature_changed" &&
        c.new_name === "runLongPipeline",
    );
    expect(sigChange).toBeDefined();
    expect(sigChange!.old_signature!.length).toBeLessThanOrEqual(300);
    expect(sigChange!.new_signature!.length).toBeLessThanOrEqual(300);
  });

  test("Go flag spellings distinguish pflag shorthands from stdlib single-dash long flags", () => {
    const repo = snapshotFromRecord({
      "cmd/pflagtool/main.go": [
        "package main",
        'import "github.com/spf13/pflag"',
        "func main() {",
        '\tpflag.String("keep", "", "keep")',
        "\tpflag.Parse()",
        "}",
      ].join("\n"),
      "docs/long.md": "# Long\nRun `pflagtool --output-file out.txt`.\n",
      "docs/short.md": "# Short\nRun `pflagtool -o out.txt`.\n",
      "docs/invalid-single-dash.md": "# Invalid\nRun `pflagtool -output-file out.txt`.\n",
    });

    const diff = [
      "diff --git a/cmd/pflagtool/main.go b/cmd/pflagtool/main.go",
      "--- a/cmd/pflagtool/main.go",
      "+++ b/cmd/pflagtool/main.go",
      "@@ -3,4 +3,3 @@",
      " func main() {",
      ' \tpflag.String("keep", "", "keep")',
      '-\tpflag.StringP("output-file", "o", "", "output file")',
      " \tpflag.Parse()",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const detErrors = analysis.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );

    expect(detErrors.some((f) => f.doc === "docs/long.md" && f.subject === "--output-file")).toBe(true);
    expect(detErrors.some((f) => f.doc === "docs/short.md" && f.subject === "--output-file")).toBe(true);
    expect(detErrors.some((f) => f.doc === "docs/invalid-single-dash.md")).toBe(false);
    expect(analysis.candidates.some((c) => c.path === "docs/invalid-single-dash.md")).toBe(false);
  });

  test("script scope finds the package-manager segment in chained or piped lines and stops reading options at --", () => {
    const repo = snapshotFromRecord({
      "package.json": JSON.stringify({ name: "root", scripts: { test: "vitest" } }),
      "packages/child/package.json": JSON.stringify({ name: "child", scripts: { check: "tsc --noEmit" } }),
      "packages/other/package.json": JSON.stringify({ name: "other", scripts: { check: "tsc --noEmit" } }),
      "README.md": [
        "# Root",
        "## Chained echo",
        "```sh",
        "echo check && npm --workspace child run check",
        "```",
        "## Piped echo",
        "```sh",
        "echo check | npm --workspace child run check",
        "```",
        "## Semicolon echo",
        "```sh",
        "echo check; npm --workspace child run check",
        "```",
        "## Forwarded flags",
        "```sh",
        "npm run check -- --workspace child --prefix packages/other",
        "```",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -2,4 +2,3 @@",
      '   "scripts": {',
      '     "test": "vitest",',
      '-    "check": "eslint ."',
      "   }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const rootReadme = analysis.candidates.find((c) => c.path === "README.md");
    expect(rootReadme).toBeDefined();
    expect(rootReadme!.factChecks.map((fc) => fc.section.id)).toEqual(["README.md#forwarded-flags"]);
  });

  test("env-prefix matching scans active lines once and preserves ignore markers across heading boundaries", () => {
    const repo = snapshotFromRecord({
      "src/shell.ts": 'export const sh = process.env.QUARTZ_SHELL ?? "/bin/sh";\n',
      "docs/heading-ignored.md": [
        "# Configuration",
        "<!-- docs-drift-ignore -->",
        "## Environment variables: QUARTZ_TIMEOUT",
        "- `QUARTZ_WORKDIR`",
      ].join("\n"),
    });
    const diff = fileDiff("src/shell.ts", [], ['export const sh = process.env.QUARTZ_SHELL ?? "/bin/sh";']);
    const analysis = analyzeDeterministic(diff, repo);
    expect(analysis.candidates.find((c) => c.path === "docs/heading-ignored.md")).toBeUndefined();

    // Large section with 1,200 distinct env vars must scan linearly instead of rescanning per name.
    const manyVars = Array.from({ length: 1_200 }, (_, i) => `- \`QUARTZ_SETTING_${i}\``).join("\n");
    const largeDoc = `# Environment variables\n${manyVars}\n`;
    const envFact = analysis.surfaceChanges.find((c) => c.kind === "env_added")!;
    const t0 = performance.now();
    const checks = matchFactsToDoc("docs/env-vars.md", largeDoc, [envFact]);
    const elapsedMs = performance.now() - t0;

    expect(checks.length).toBe(1);
    expect(elapsedMs).toBeLessThan(150);
  });

  test("command usage matching joins shell line continuations and honors ignore markers", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/cli","bin":{"demo":"dist/index.js"}}',
      "packages/cli/src/commands/docs.ts": [
        "export function register(program: Command): void {",
        '  program.command("docs")',
        '    .option("--tag <version>", "Library version tag");',
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# demo",
        "## Usage",
        "### Continued usage",
        "```bash",
        "demo docs \\",
        "  [options] <query>",
        "```",
        "### Ignored usage",
        "Use `demo docs` to search libraries.",
        "```bash",
        "# docs-drift-ignore",
        "demo docs [options] <query>",
        "```",
        "### Ignored continued usage",
        "Use `demo docs` with a query.",
        "```bash",
        "<!-- docs-drift-ignore -->",
        "demo docs \\",
        "  [options] <query>",
        "```",
      ].join("\n"),
    });

    const diff = fileDiff(
      "packages/cli/src/commands/docs.ts",
      [],
      ['    .option("--tag <version>", "Library version tag");'],
    );
    const analysis = analyzeDeterministic(diff, repo);
    const readmeCand = analysis.candidates.find((c) => c.path === "packages/cli/README.md");
    expect(readmeCand).toBeDefined();
    expect(readmeCand!.factChecks.map((fc) => fc.section.id)).toEqual([
      "packages/cli/README.md#continued-usage",
    ]);
  });

  test("renaming or deleting a package manifest entry point emits breaking export facts with rename detection on or off", () => {
    const repo = snapshotFromRecord({
      // Case A: git rename detection ON (`src/index.js` -> `src/index.ts`) while `exports` stays `./src/index.js`
      "packages/pkg-ren/package.json": JSON.stringify({
        name: "@demo/pkg-ren",
        exports: { ".": "./src/index.js" },
      }),
      "packages/pkg-ren/src/index.ts": "export function greetUser(name: string): string { return name; }\n",
      "packages/pkg-ren/README.md": [
        "# @demo/pkg-ren",
        "```ts",
        'import { greetUser } from "@demo/pkg-ren";',
        "```",
      ].join("\n"),
      // Case B: rename detection OFF (delete `src/index.js`, add `src/index.ts`) while `exports` stays `./src/index.js`
      "packages/pkg-del/package.json": JSON.stringify({
        name: "@demo/pkg-del",
        exports: { ".": "./src/index.js" },
      }),
      "packages/pkg-del/src/index.ts": "export function formatLabel(v: string): string { return v; }\n",
      // Case C: `main` target renamed away even when file has only `export default` (no named `export function`)
      "packages/pkg-main/package.json": JSON.stringify({
        name: "@demo/pkg-main",
        main: "./src/entry.js",
      }),
      "packages/pkg-main/src/entry.ts": "export default 42;\n",
      "packages/pkg-main/README.md": [
        "# @demo/pkg-main",
        "```js",
        'const val = require("@demo/pkg-main");',
        "```",
      ].join("\n"),
    });

    const diff = [
      [
        "diff --git a/packages/pkg-ren/src/index.js b/packages/pkg-ren/src/index.ts",
        "similarity index 100%",
        "rename from packages/pkg-ren/src/index.js",
        "rename to packages/pkg-ren/src/index.ts",
      ].join("\n"),
      [
        "diff --git a/packages/pkg-del/src/index.js b/packages/pkg-del/src/index.js",
        "deleted file mode 100644",
        "--- a/packages/pkg-del/src/index.js",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-export function formatLabel(v: string): string { return v; }",
      ].join("\n"),
      [
        "diff --git a/packages/pkg-del/src/index.ts b/packages/pkg-del/src/index.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/packages/pkg-del/src/index.ts",
        "@@ -0,0 +1 @@",
        "+export function formatLabel(v: string): string { return v; }",
      ].join("\n"),
      [
        "diff --git a/packages/pkg-main/src/entry.js b/packages/pkg-main/src/entry.ts",
        "similarity index 100%",
        "rename from packages/pkg-main/src/entry.js",
        "rename to packages/pkg-main/src/entry.ts",
      ].join("\n"),
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const exportFacts = analysis.surfaceChanges.filter(
      (c): c is Extract<typeof c, { kind: "export_changed" }> =>
        c.kind === "export_changed" && c.change_type === "removed",
    );

    expect(exportFacts.some((f) => f.old_name === "@demo/pkg-ren")).toBe(true);
    expect(exportFacts.some((f) => f.old_name === "greetUser")).toBe(true);
    expect(exportFacts.some((f) => f.old_name === "@demo/pkg-del")).toBe(true);
    expect(exportFacts.some((f) => f.old_name === "formatLabel")).toBe(true);
    expect(exportFacts.some((f) => f.old_name === "@demo/pkg-main")).toBe(true);
    expect(analysis.candidates.some((c) => c.path === "packages/pkg-ren/README.md")).toBe(true);
    expect(analysis.candidates.some((c) => c.path === "packages/pkg-main/README.md")).toBe(true);
  });

  test("signature extraction preserves balanced inline return types and keeps differing spans in truncated Jev requests", () => {
    const sharedParams = Array.from({ length: 14 }, (_, i) => `paramNumber${i}WithLongDescriptiveName: string`).join(
      ", ",
    );
    const beforeLong = `export function runLongPipeline(${sharedParams}, trailingOption: string): Promise<void> {`;
    const afterLong = `export function runLongPipeline(${sharedParams}, trailingOption: number): Promise<void> {`;
    expect(beforeLong.length).toBeGreaterThan(350);

    const repo = snapshotFromRecord({
      "packages/sdk/package.json": JSON.stringify({
        name: "@demo/sdk",
        exports: { ".": "./dist/index.js" },
      }),
      "packages/sdk/src/index.ts": [
        'export function getStatus(id: string): { state: number } { return { state: 1 }; }',
        "export function listEntries(id: string): {",
        "  items: [string, boolean];",
        "} {",
        '  return { items: [id, true] };',
        "}",
        afterLong,
        "  return Promise.resolve();",
        "}",
      ].join("\n"),
      "packages/sdk/README.md": [
        "# @demo/sdk",
        "```ts",
        "getStatus('a');",
        "listEntries('a');",
        "runLongPipeline();",
        "```",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/sdk/src/index.ts b/packages/sdk/src/index.ts",
      "--- a/packages/sdk/src/index.ts",
      "+++ b/packages/sdk/src/index.ts",
      "@@ -1,9 +1,9 @@",
      '-export function getStatus(id: string): { state: "done" } { return { state: "done" }; }',
      '+export function getStatus(id: string): { state: number } { return { state: 1 }; }',
      " export function listEntries(id: string): {",
      "-  items: [string, number];",
      "+  items: [string, boolean];",
      " } {",
      '-  return { items: [id, 1] };',
      '+  return { items: [id, true] };',
      " }",
      `-${beforeLong}`,
      `+${afterLong}`,
      "   return Promise.resolve();",
      " }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const sigFacts = analysis.surfaceChanges.filter(
      (c): c is Extract<typeof c, { kind: "export_changed" }> =>
        c.kind === "export_changed" && c.change_type === "signature_changed",
    );

    const statusFact = sigFacts.find((f) => f.new_name === "getStatus");
    expect(statusFact).toBeDefined();
    expect(statusFact!.old_signature).toContain('{ state: "done" }');
    expect(statusFact!.new_signature).toContain("{ state: number }");
    expect(statusFact!.old_signature).not.toContain("return");

    const listFact = sigFacts.find((f) => f.new_name === "listEntries");
    expect(listFact).toBeDefined();
    expect(listFact!.old_signature).toContain("items: [string, number]");
    expect(listFact!.new_signature).toContain("items: [string, boolean]");

    const longFact = sigFacts.find((f) => f.new_name === "runLongPipeline");
    expect(longFact).toBeDefined();
    expect(longFact!.old_signature!.length).toBeLessThanOrEqual(300);
    expect(longFact!.new_signature!.length).toBeLessThanOrEqual(300);
    expect(longFact!.old_signature).not.toBe(longFact!.new_signature);
    expect(longFact!.old_signature).toContain("trailingOption: string");
    expect(longFact!.new_signature).toContain("trailingOption: number");

    const readmeCand = analysis.candidates.find((c) => c.path === "packages/sdk/README.md")!;
    const req = buildTextDriftRequest({
      docPath: readmeCand.path,
      docContent: repo.readText(readmeCand.path)!,
      factChecks: readmeCand.factChecks,
    });
    const items = (req.request.state as { items: Record<string, { change: Record<string, unknown> }> }).items;
    const reqLong = Object.values(items).find((it) => it.change.new_name === "runLongPipeline");
    expect(reqLong).toBeDefined();
    expect(reqLong!.change.old_signature).not.toBe(reqLong!.change.new_signature);
  });

  test("Go shorthand removals stay scoped to their own binary and treat changed shorthands as removed spellings", () => {
    // Case A: removing exporter's `--output-file` / `-o` while unrelated `importer` still defines `-o`
    const repoRemoved = snapshotFromRecord({
      "cmd/exporter/main.go": [
        "package main",
        'import "github.com/spf13/pflag"',
        "func main() {",
        '\tpflag.String("keep", "", "keep")',
        "\tpflag.Parse()",
        "}",
      ].join("\n"),
      "cmd/importer/main.go": [
        "package main",
        'import "github.com/spf13/pflag"',
        "func main() {",
        '\tpflag.StringP("open", "o", "", "open file")',
        "\tpflag.Parse()",
        "}",
      ].join("\n"),
      "docs/exporter.md": "# Exporter\nRun `exporter -o out.txt`.\n",
      "docs/importer.md": "# Importer\nRun `importer -o in.txt`.\n",
    });

    const diffRemoved = [
      "diff --git a/cmd/exporter/main.go b/cmd/exporter/main.go",
      "--- a/cmd/exporter/main.go",
      "+++ b/cmd/exporter/main.go",
      "@@ -3,4 +3,3 @@",
      " func main() {",
      ' \tpflag.String("keep", "", "keep")',
      '-\tpflag.StringP("output-file", "o", "", "output file")',
      " \tpflag.Parse()",
      " }",
    ].join("\n");

    const analysisRemoved = analyzeDeterministic(diffRemoved, repoRemoved);
    const removedErrors = analysisRemoved.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );
    expect(removedErrors.some((f) => f.doc === "docs/exporter.md")).toBe(true);
    expect(removedErrors.some((f) => f.doc === "docs/importer.md")).toBe(false);

    // Case B: changing exporter's shorthand from `-o` to `-f` while keeping `--output-file`
    const repoChanged = snapshotFromRecord({
      "cmd/exporter/main.go": [
        "package main",
        'import "github.com/spf13/pflag"',
        "func main() {",
        '\tpflag.StringP("output-file", "f", "", "output file")',
        "\tpflag.Parse()",
        "}",
      ].join("\n"),
      "cmd/importer/main.go": [
        "package main",
        'import "github.com/spf13/pflag"',
        "func main() {",
        '\tpflag.StringP("open", "o", "", "open file")',
        "\tpflag.Parse()",
        "}",
      ].join("\n"),
      "docs/exporter.md": "# Exporter\nRun `exporter -o out.txt`.\n",
      "docs/exporter-long.md": "# Exporter\nRun `exporter --output-file out.txt`.\n",
      "docs/importer.md": "# Importer\nRun `importer -o in.txt`.\n",
    });

    const diffChanged = [
      "diff --git a/cmd/exporter/main.go b/cmd/exporter/main.go",
      "--- a/cmd/exporter/main.go",
      "+++ b/cmd/exporter/main.go",
      "@@ -3,3 +3,3 @@",
      " func main() {",
      '-\tpflag.StringP("output-file", "o", "", "output file")',
      '+\tpflag.StringP("output-file", "f", "", "output file")',
      " \tpflag.Parse()",
      " }",
    ].join("\n");

    const analysisChanged = analyzeDeterministic(diffChanged, repoChanged);
    expect(
      analysisChanged.surfaceChanges.some(
        (c) => c.kind === "flag_removed" && c.old_flag === "-o" && c.file === "cmd/exporter/main.go",
      ),
    ).toBe(true);
    const changedErrors = analysisChanged.findings.filter(
      (f) => f.kind === "removed-identifier-documented" && f.severity === "error",
    );
    expect(changedErrors.some((f) => f.doc === "docs/exporter.md" && f.subject === "-o")).toBe(true);
    expect(changedErrors.some((f) => f.doc === "docs/exporter-long.md")).toBe(false);
    expect(changedErrors.some((f) => f.doc === "docs/importer.md")).toBe(false);
  });

  test("workspace script removals match inline code spans and backslash-continued shell commands", () => {
    const repo = snapshotFromRecord({
      "package.json": JSON.stringify({ name: "root", scripts: { test: "vitest" } }),
      "packages/child/package.json": JSON.stringify({ name: "child", scripts: { build: "tsc" } }),
      "packages/other/package.json": JSON.stringify({ name: "other", scripts: { check: "tsc --noEmit" } }),
      "README.md": [
        "# Root",
        "## Inline span",
        "Run `npm --workspace child run check` before pushing.",
        "## Continued fence",
        "```sh",
        "npm --workspace child \\",
        "  run check",
        "```",
        "## Other inline",
        "Run `npm --workspace other run check` instead.",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/packages/child/package.json b/packages/child/package.json",
      "--- a/packages/child/package.json",
      "+++ b/packages/child/package.json",
      "@@ -2,4 +2,3 @@",
      '   "scripts": {',
      '     "build": "tsc",',
      '-    "check": "tsc --noEmit"',
      "   }",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const rootReadme = analysis.candidates.find((c) => c.path === "README.md");
    expect(rootReadme).toBeDefined();
    expect(rootReadme!.factChecks.map((fc) => fc.section.id)).toEqual([
      "README.md#inline-span",
      "README.md#continued-fence",
    ]);
  });

  test("continued command usage preserves shell spacing for matching and subcommand flag coverage", () => {
    const repo = snapshotFromRecord({
      "packages/cli/package.json": '{"name":"@demo/cli","bin":{"demo":"dist/index.js"}}',
      "packages/cli/src/commands/docs.ts": [
        "export function register(program: Command): void {",
        '  program.command("docs")',
        '    .option("--tag <version>", "Library version tag");',
        "}",
      ].join("\n"),
      "packages/cli/README.md": [
        "# demo",
        "## Usage",
        "### Split command name",
        "```bash",
        "demo \\",
        "  docs [options]",
        "```",
        "### Split other subcommand flag",
        "```bash",
        "demo docs [options]",
        "demo upload \\",
        "  --tag 1",
        "```",
        "### Unspaced continuation",
        "```bash",
        "demo\\",
        "docs [options]",
        "```",
      ].join("\n"),
    });

    const diff = fileDiff(
      "packages/cli/src/commands/docs.ts",
      [],
      ['    .option("--tag <version>", "Library version tag");'],
    );

    const analysis = analyzeDeterministic(diff, repo);
    const readmeCand = analysis.candidates.find((c) => c.path === "packages/cli/README.md");
    expect(readmeCand).toBeDefined();
    expect(readmeCand!.factChecks.map((fc) => fc.section.id)).toEqual([
      "packages/cli/README.md#split-command-name",
      "packages/cli/README.md#split-other-subcommand-flag",
    ]);
  });

  test("excludes i18n locale catalogs from ui_or_usage_string_changed while keeping UI components and CLI usage strings", () => {
    const repo = snapshotFromRecord({
      "src/i18n/en.json": '{\n  "description": "Updated help description",\n  "save": "Apply settings"\n}\n',
      "locales/fr/common.json": '{\n  "description": "Nouvelle description"\n}\n',
      "translations/de.json": '{\n  "help": "Neue Hilfe"\n}\n',
      "src/components/SettingsModal.tsx": 'export const label = "Apply settings";\n',
      "src/cli.ts": 'export const USAGE = "Run all verification checks";\n',
      "docs/ui.md": [
        "# UI Guide",
        "",
        "Click **Old settings button** to confirm.",
        "Original help description appears in tooltips.",
        "Run old check suite from the CLI.",
      ].join("\n"),
    });

    const diff =
      fileDiff("src/i18n/en.json", ['  "description": "Original help description",'], ['  "description": "Updated help description",']) +
      fileDiff("locales/fr/common.json", ['  "description": "Original help description"'], ['  "description": "Nouvelle description"']) +
      fileDiff("translations/de.json", ['  "help": "Original help description"'], ['  "help": "Neue Hilfe"']) +
      fileDiff("src/components/SettingsModal.tsx", ['export const label = "Old settings button";'], ['export const label = "Apply settings";']) +
      fileDiff("src/cli.ts", ['export const USAGE = "Run old check suite";'], ['export const USAGE = "Run all verification checks";']);

    const analysis = analyzeDeterministic(diff, repo);
    const uiFacts = analysis.surfaceChanges.filter((c) => c.kind === "ui_or_usage_string_changed");
    expect(uiFacts.map((f) => f.file).sort()).toEqual(["src/cli.ts", "src/components/SettingsModal.tsx"]);
    expect(uiFacts.some((f) => /i18n|locales|translations/.test(f.file))).toBe(false);
  });

  test("new Go FlagSet helper with zero pre-existing siblings does not fall back to other helpers or bare binary docs", () => {
    const repo = snapshotFromRecord({
      "cmd/kubelogin/flags.go": [
        "package main",
        "",
        'import "flag"',
        "",
        "func addOIDCFlags(f *flag.FlagSet) {",
        '\tf.String("oidc-issuer-url", "", "OIDC issuer URL")',
        '\tf.String("oidc-client-id", "", "OIDC client ID")',
        "}",
        "",
        "func addCacheFlags(f *flag.FlagSet) {",
        '\tf.Bool("cache-enabled", true, "Enable token cache")',
        '\tf.Int("cache-max-clientsets", 10, "Max cached clientsets")',
        "}",
        "",
        "func addTelemetryFlags(f *flag.FlagSet) {",
        '\tf.String("telemetry-endpoint", "", "Telemetry collector endpoint")',
        "}",
      ].join("\n"),
      "docs/oidc.md": [
        "# OIDC",
        "",
        "Run `kubelogin -oidc-issuer-url https://issuer.example -oidc-client-id my-client`.",
      ].join("\n"),
      "docs/cache.md": [
        "# Token Cache",
        "",
        "Run `kubelogin -cache-enabled` to enable caching.",
      ].join("\n"),
    });

    const diff = [
      "diff --git a/cmd/kubelogin/flags.go b/cmd/kubelogin/flags.go",
      "--- a/cmd/kubelogin/flags.go",
      "+++ b/cmd/kubelogin/flags.go",
      "@@ -10,2 +10,7 @@ func addCacheFlags(f *flag.FlagSet) {",
      ' \tf.Bool("cache-enabled", true, "Enable token cache")',
      '+\tf.Int("cache-max-clientsets", 10, "Max cached clientsets")',
      " }",
      "+",
      "+func addTelemetryFlags(f *flag.FlagSet) {",
      '+\tf.String("telemetry-endpoint", "", "Telemetry collector endpoint")',
      "+}",
    ].join("\n");

    const analysis = analyzeDeterministic(diff, repo);
    const telemetryFact = analysis.surfaceChanges.find(
      (c) => c.kind === "flag_added" && c.new_flag === "--telemetry-endpoint",
    );
    expect(telemetryFact).toBeDefined();
    if (telemetryFact?.kind === "flag_added") {
      expect(telemetryFact.siblings).toEqual([]);
      expect(telemetryFact.helper_scoped).toBe(true);
    }

    // Unrelated OIDC doc must NOT be nominated for either --telemetry-endpoint or --cache-max-clientsets.
    expect(analysis.candidates.find((c) => c.path === "docs/oidc.md")).toBeUndefined();
    // Existing multi-helper function with pre-existing sibling still matches its topic doc.
    const cacheCand = analysis.candidates.find((c) => c.path === "docs/cache.md");
    expect(cacheCand).toBeDefined();
    expect(
      cacheCand!.factChecks.some(
        (fc) => fc.fact.kind === "flag_added" && fc.fact.new_flag === "--cache-max-clientsets",
      ),
    ).toBe(true);
    // Undocumented notice is still emitted for the brand-new helper flag.
    expect(
      analysis.findings.some(
        (f) => f.kind === "new-identifier-undocumented" && f.subject === "--telemetry-endpoint",
      ),
    ).toBe(true);
  });

  test("excludes Go koanf tags and CLI-flag-backed mapstructure tags from config_key_changed while preserving yaml, toml, serde, and Go config json tags", () => {
    const repo = snapshotFromRecord({
      "cmd/server/flags.go": [
        "package main",
        "",
        'import "flag"',
        "",
        "type FlagsConfig struct {",
        '\tKoanfKey string `koanf:"koanf_only_key"`',
        '\tListenAddr string `mapstructure:"listen-addr"`',
        '\tWorkerPool string `mapstructure:"worker_pool_size"`',
        '\tTitle string `mapstructure:"title"`',
        '\tDescription string `mapstructure:"description"`',
        "}",
        "",
        "func registerFlags(f *flag.FlagSet) {",
        '\tf.String("listen-addr", ":8080", "Listen address")',
        "}",
      ].join("\n"),
      "pkg/config/app_config.go": [
        "package config",
        "type AppConfig struct {",
        '\tAuditSink string `json:"audit_sink"`',
        '\tRetryLimit int `yaml:"retry_limit"`',
        '\tBatchWindow string `toml:"batch_window"`',
        "}",
      ].join("\n"),
      "crates/core/src/config.rs": [
        "pub struct Settings {",
        '    #[serde(rename = "retry_budget")]',
        "    pub retry_budget: u32,",
        "}",
      ].join("\n"),
      "docs/generic-guide.md": [
        "# Overview",
        "",
        "Each plugin defines a title and description field.",
      ].join("\n"),
      "docs/cli.md": [
        "# CLI",
        "",
        "Set `--worker_pool_size` to tune concurrency.",
      ].join("\n"),
    });

    const diff =
      fileDiff(
        "cmd/server/flags.go",
        [],
        [
          '\tKoanfKey string `koanf:"koanf_only_key"`',
          '\tListenAddr string `mapstructure:"listen-addr"`',
          '\tWorkerPool string `mapstructure:"worker_pool_size"`',
        ],
      ) +
      fileDiff(
        "pkg/config/app_config.go",
        [],
        [
          '\tAuditSink string `json:"audit_sink"`',
          '\tRetryLimit int `yaml:"retry_limit"`',
          '\tBatchWindow string `toml:"batch_window"`',
        ],
      ) +
      fileDiff("crates/core/src/config.rs", [], ['    #[serde(rename = "retry_budget")]']);

    const analysis = analyzeDeterministic(diff, repo);
    const configKeys = analysis.surfaceChanges
      .filter((c): c is Extract<typeof c, { kind: "config_key_changed" }> => c.kind === "config_key_changed")
      .map((c) => c.new_key);

    expect(configKeys).not.toContain("koanf_only_key");
    expect(configKeys).not.toContain("listen-addr");
    expect(configKeys).toContain("worker_pool_size");
    expect(configKeys).toContain("audit_sink");
    expect(configKeys).toContain("retry_limit");
    expect(configKeys).toContain("batch_window");
    expect(configKeys).toContain("retry_budget");

    // Generic top-level siblings (`title`, `description`) must not trigger doc fanout,
    // and Go `--worker_pool_size` in docs/cli.md counts as already documented.
    expect(analysis.candidates.find((c) => c.path === "docs/generic-guide.md")).toBeUndefined();
    expect(analysis.candidates.find((c) => c.path === "docs/cli.md")).toBeUndefined();
  });

  test("excludes static data catalogs and non-config YAML/TOML filenames from config_key_changed while preserving real config files", () => {
    const repo = snapshotFromRecord({
      "microsite/data/plugins/my-plugin-schema.yaml": [
        "title: My Plugin",
        "author: Alice",
        "category: tools",
        "documentation: https://example.com",
        "tags: [search]",
        "plugin_custom_field: true",
      ].join("\n"),
      "website/config.yaml": "site_banner: enabled\n",
      "data/catalog/schema.yaml": "catalog_entry: v1\n",
      "plugins/schemaless.yaml": "schemaless_mode: fast\n",
      "template-agents/config.yaml": "template_agent_key: demo\n",
      "config.yaml": "retention_days: 30\n",
      "app-config.yaml": "telemetry_flush_ms: 500\n",
      "config/settings.yaml": "cache_backend: redis\n",
      "config/default.yaml": "default_region: us-east\n",
      "settings.toml": 'log_sink = "stdout"\n',
      "schema.yaml": "schema_strict_mode: true\n",
    });

    const diff =
      fileDiff("microsite/data/plugins/my-plugin-schema.yaml", [], ["plugin_custom_field: true"]) +
      fileDiff("website/config.yaml", [], ["site_banner: enabled"]) +
      fileDiff("data/catalog/schema.yaml", [], ["catalog_entry: v1"]) +
      fileDiff("plugins/schemaless.yaml", [], ["schemaless_mode: fast"]) +
      fileDiff("template-agents/config.yaml", [], ["template_agent_key: demo"]) +
      fileDiff("config.yaml", [], ["retention_days: 30"]) +
      fileDiff("app-config.yaml", [], ["telemetry_flush_ms: 500"]) +
      fileDiff("config/settings.yaml", [], ["cache_backend: redis"]) +
      fileDiff("config/default.yaml", [], ["default_region: us-east"]) +
      fileDiff("settings.toml", [], ['log_sink = "stdout"']) +
      fileDiff("schema.yaml", [], ["schema_strict_mode: true"]);

    const analysis = analyzeDeterministic(diff, repo);
    const addedKeys = analysis.surfaceChanges
      .filter((c): c is Extract<typeof c, { kind: "config_key_changed" }> => c.kind === "config_key_changed")
      .map((c) => c.new_key)
      .sort();

    expect(addedKeys).toEqual([
      "cache_backend",
      "default_region",
      "log_sink",
      "retention_days",
      "schema_strict_mode",
      "telemetry_flush_ms",
    ]);
  });

  test("recognizes documented Commander short flags while guarding against unrelated tools like npm install -g", () => {
    const repo = snapshotFromRecord({
      "package.json": JSON.stringify({ name: "quarry", bin: { quarry: "dist/cli.js" } }),
      "src/cli.ts": [
        'program.option("--format <fmt>", "Output format")',
        'program.option("-F, --fixed-strings", "Match literal strings")',
        'program.requiredOption("--multiline-match, -M", "Enable multiline match")',
        "program.addOption(",
        "  new Option(",
        '    "-g, --glob <pattern>",',
        '    "Filter files by glob"',
        "  )",
        ")",
      ].join("\n"),
      "README.md": [
        "# Quarry",
        "",
        "## Install",
        "```sh",
        "npm install -g quarry",
        "```",
        "",
        "## Usage",
        "```sh",
        'quarry --format json -F "hello.world"',
        "quarry -M pattern",
        "```",
      ].join("\n"),
    });

    const diff = fileDiff(
      "src/cli.ts",
      [],
      [
        'program.option("-F, --fixed-strings", "Match literal strings")',
        'program.requiredOption("--multiline-match, -M", "Enable multiline match")',
        "program.addOption(",
        "  new Option(",
        '    "-g, --glob <pattern>",',
        '    "Filter files by glob"',
        "  )",
        ")",
      ],
    );

    const analysis = analyzeDeterministic(diff, repo);
    const notices = analysis.findings
      .filter((f) => f.kind === "new-identifier-undocumented")
      .map((f) => f.subject);

    // `-F` and `-M` are documented on `quarry` invocations, so neither is undocumented.
    expect(notices).not.toContain("--fixed-strings");
    expect(notices).not.toContain("--multiline-match");
    // `npm install -g quarry` must NOT falsely suppress `--glob`.
    expect(notices).toContain("--glob");

    // In surface matching, only `--glob` should be flagged as omitted from README.md.
    const readmeCand = analysis.candidates.find((c) => c.path === "README.md");
    expect(readmeCand).toBeDefined();
    const matchedFlags = readmeCand!.factChecks
      .filter((fc): fc is typeof fc & { fact: Extract<typeof fc.fact, { kind: "flag_added" }> } => fc.fact.kind === "flag_added")
      .map((fc) => fc.fact.new_flag);
    expect(matchedFlags).toEqual(["--glob"]);
  });

  test("reconciles cross-file env moves, suppresses already-read env vars, emits default_changed on moved default drift, and ignores outbound child-process markers", () => {
    const repo = snapshotFromRecord({
      "src/old_config.ts": 'export const keep = process.env.KEEP_EXISTING ?? "ok";\n',
      "src/new_config.ts": [
        'export const moved = process.env.MOVED_ENV ?? "same";',
        'export const movedDefault = process.env.MOVED_DEFAULT_ENV ?? "9090";',
        'export const alreadyElsewhere = process.env.UNCHANGED_EXISTING_ENV ?? "off";',
        'export const brandNew = process.env.BRAND_NEW_ENV ?? "enabled";',
        'export const distinctNew = process.env.NEW_B_ENV ?? "v2";',
      ].join("\n"),
      "src/already_reads.ts": [
        'export const first = process.env.SAME_FILE_EXISTING_ENV ?? "a";',
        'export const second = process.env.SAME_FILE_EXISTING_ENV ?? "a";',
      ].join("\n"),
      "src/unchanged.ts": 'export const existing = process.env.UNCHANGED_EXISTING_ENV ?? "on";\n',
      "src/spawn.rs": [
        'let _ = Command::new("sh").env("GOOSE_TERMINAL", "1").spawn();',
        'let _ = std::env::var("RUST_REAL_READ_ENV");',
      ].join("\n"),
      "src/marker.ts": [
        'process.env.OUTBOUND_MARKER = "1";',
        'process.env["OUTBOUND_BRACKET_MARKER"] = "1";',
        'export const check = process.env.REAL_COMPARE_ENV === "1";',
      ].join("\n"),
      "test/env.test.ts": 'const testOnly = process.env.BRAND_NEW_ENV;\n',
    });

    const diff =
      fileDiff(
        "src/old_config.ts",
        [
          'export const moved = process.env.MOVED_ENV ?? "same";',
          'export const movedDefault = process.env.MOVED_DEFAULT_ENV ?? "8080";',
          'export const gone = process.env.REAL_REMOVED_ENV ?? "old";',
          'export const distinctOld = process.env.OLD_A_ENV ?? "v1";',
        ],
        [],
      ) +
      fileDiff(
        "src/new_config.ts",
        [],
        [
          'export const moved = process.env.MOVED_ENV ?? "same";',
          'export const movedDefault = process.env.MOVED_DEFAULT_ENV ?? "9090";',
          'export const alreadyElsewhere = process.env.UNCHANGED_EXISTING_ENV ?? "off";',
          'export const brandNew = process.env.BRAND_NEW_ENV ?? "enabled";',
          'export const distinctNew = process.env.NEW_B_ENV ?? "v2";',
        ],
      ) +
      fileDiff("src/already_reads.ts", [], ['export const second = process.env.SAME_FILE_EXISTING_ENV ?? "a";']) +
      fileDiff(
        "src/spawn.rs",
        [],
        [
          'let _ = Command::new("sh").env("GOOSE_TERMINAL", "1").spawn();',
          'let _ = std::env::var("RUST_REAL_READ_ENV");',
        ],
      ) +
      fileDiff(
        "src/marker.ts",
        [],
        [
          'process.env.OUTBOUND_MARKER = "1";',
          'process.env["OUTBOUND_BRACKET_MARKER"] = "1";',
          'export const check = process.env.REAL_COMPARE_ENV === "1";',
        ],
      );

    const analysis = analyzeDeterministic(diff, repo);
    const addedEnvs = analysis.surfaceChanges
      .filter((c): c is Extract<typeof c, { kind: "env_added" }> => c.kind === "env_added")
      .map((c) => c.new_env)
      .sort();
    const removedEnvs = analysis.surfaceChanges
      .filter((c): c is Extract<typeof c, { kind: "env_removed" }> => c.kind === "env_removed")
      .map((c) => c.old_env)
      .sort();
    const defaultChanges = analysis.surfaceChanges.filter(
      (c): c is Extract<typeof c, { kind: "default_changed" }> => c.kind === "default_changed",
    );

    // Cross-file moves, same-file pre-existing reads, unchanged-file reads, and outbound markers are excluded.
    // Test file reading BRAND_NEW_ENV must NOT hide shipped env_added.
    expect(addedEnvs).toEqual(["BRAND_NEW_ENV", "NEW_B_ENV", "REAL_COMPARE_ENV", "RUST_REAL_READ_ENV"]);
    expect(removedEnvs).toEqual(["OLD_A_ENV", "REAL_REMOVED_ENV"]);
    expect(defaultChanges).toContainEqual(
      expect.objectContaining({
        kind: "default_changed",
        name: "MOVED_DEFAULT_ENV",
        old_value: "8080",
        new_value: "9090",
      }),
    );
  });
});
