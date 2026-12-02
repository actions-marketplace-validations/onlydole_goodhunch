import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { extractIdentifiersFromLines, lineMentionsShortFlagForCli } from "../src/diff.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { fileDiff } from "./helpers.ts";

const own = new Set(["quarry"]);

describe("short flags credit only the project's own executable", () => {
  test("an inline jq -r isn't credited when the project ships a different binary", () => {
    expect(lineMentionsShortFlagForCli("Pipe the output through `jq -r .name` to read it.", "-r", own)).toBe(false);
    expect(lineMentionsShortFlagForCli("Use `fd -g '*.ts'` to list sources.", "-g", own)).toBe(false);
    // With no known binaries there is nothing to compare against, so the mention still counts.
    expect(lineMentionsShortFlagForCli("Pipe the output through `jq -r .name` to read it.", "-r")).toBe(true);
  });

  test("a subcommand named like a common tool still passes the flag to the project's binary", () => {
    expect(lineMentionsShortFlagForCli("Run `quarry git -g` to scan every branch.", "-g", own)).toBe(true);
    expect(lineMentionsShortFlagForCli("$ quarry git -g", "-g", own)).toBe(true);
    // The bare tool on its own stays someone else's flag.
    expect(lineMentionsShortFlagForCli("Run `git -g` first.", "-g", own)).toBe(false);
    expect(lineMentionsShortFlagForCli("Install with `npm install -g quarry`.", "-g", own)).toBe(false);
  });
});

describe("env reads split across lines", () => {
  const envNames = (lines: string[]) =>
    extractIdentifiersFromLines(lines, { flags: "none", excludeStandardEnv: true })
      .filter((id) => id.kind === "env")
      .map((id) => id.name);

  test("a one-argument .env( call is a read", () => {
    expect(envNames(["let token = config.env(", '  "MY_ENV"', ");"])).toEqual(["MY_ENV"]);
    expect(envNames(["$value = env(", "  'APP_URL',", "  'http://localhost'", ");"])).toEqual(["APP_URL"]);
  });

  test("a two-argument .env( call sets a child's env and is no read", () => {
    expect(envNames(["Command::new(bin).env(", '  "MY_ENV",', "  value,", ");"])).toEqual([]);
    expect(envNames(['cmd.env("MY_ENV", value);'])).toEqual([]);
  });
});

describe("env package scope follows each side of a rename", () => {
  const renameDiff = [
    "diff --git a/packages/alpha/src/config.ts b/packages/beta/src/config.ts",
    "similarity index 80%",
    "rename from packages/alpha/src/config.ts",
    "rename to packages/beta/src/config.ts",
    "--- a/packages/alpha/src/config.ts",
    "+++ b/packages/beta/src/config.ts",
    "@@ -1,3 +1,2 @@",
    " export const port = Number(process.env.APP_PORT ?? 8080);",
    "-export const key = process.env.APP_KEY;",
    " export const mode = 'prod';",
    "",
  ].join("\n");
  const repo = {
    "packages/alpha/package.json": '{ "name": "alpha" }\n',
    "packages/beta/package.json": '{ "name": "beta" }\n',
    "packages/beta/src/config.ts": "export const port = Number(process.env.APP_PORT ?? 8080);\nexport const mode = 'prod';\n",
    "packages/beta/src/keys.ts": "export const key = process.env.APP_KEY;\n",
    "README.md": "Set `APP_KEY` for the alpha package.\n",
  };

  test("a read removed from the old package isn't paired with an add in the new package", () => {
    const diff = renameDiff + fileDiff("packages/beta/src/keys.ts", [], ["export const key = process.env.APP_KEY;"]);
    const changes = analyzeDeterministic(diff, snapshotFromRecord(repo)).surfaceChanges;
    const removed = changes.filter((c) => c.kind === "env_removed").map((c) => (c.kind === "env_removed" ? [c.file, c.old_env] : []));
    expect(removed).toEqual([["packages/beta/src/config.ts", "APP_KEY"]]);
  });

  test("a read that moves within one package is still a move", () => {
    const sameRepo = { ...repo, "packages/alpha/src/keys.ts": repo["packages/beta/src/keys.ts"] };
    const sameRename = renameDiff.replaceAll("packages/beta/src/config.ts", "packages/alpha/src/settings.ts");
    const diff = sameRename + fileDiff("packages/alpha/src/keys.ts", [], ["export const key = process.env.APP_KEY;"]);
    const changes = analyzeDeterministic(diff, snapshotFromRecord({ ...sameRepo, "packages/alpha/src/settings.ts": repo["packages/beta/src/config.ts"] })).surfaceChanges;
    expect(changes.filter((c) => c.kind === "env_removed" || c.kind === "env_added")).toEqual([]);
  });
});
