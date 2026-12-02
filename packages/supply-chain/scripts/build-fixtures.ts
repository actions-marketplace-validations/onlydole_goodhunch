#!/usr/bin/env bun
/**
 * Regenerates `fixtures/<id>/pr.diff` from the full `before/` and `after/` trees.
 *
 * Each fixture gets a throwaway git repo. `before/` is committed, the tree is replaced by
 * `after/`, that is committed, and the second commit is diffed against the first with
 * `--full-index` so the blob hashes in the patch name the real full-file contents.
 *
 * Usage:
 *   bun packages/supply-chain/scripts/build-fixtures.ts           write every pr.diff
 *   bun packages/supply-chain/scripts/build-fixtures.ts --check   exit 1 if any pr.diff is stale
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const FIXED_DATE = "2024-01-01T00:00:00+0000";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Jev Fixtures",
  GIT_AUTHOR_EMAIL: "fixtures@jev.example",
  GIT_COMMITTER_NAME: "Jev Fixtures",
  GIT_COMMITTER_EMAIL: "fixtures@jev.example",
  GIT_AUTHOR_DATE: FIXED_DATE,
  GIT_COMMITTER_DATE: FIXED_DATE,
  LC_ALL: "C",
};

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
  }
  return result.stdout;
}

const COMMIT_FLAGS = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];

function emptyWorktree(repo: string): void {
  for (const name of readdirSync(repo)) {
    if (name === ".git") continue;
    rmSync(join(repo, name), { recursive: true, force: true });
  }
}

function commitTree(repo: string, source: string, message: string): void {
  emptyWorktree(repo);
  cpSync(source, repo, { recursive: true });
  git(repo, ["add", "--all", "--force"]);
  git(repo, [...COMMIT_FLAGS, "commit", "--quiet", "--allow-empty", "-m", message]);
}

/** Builds the full-index git diff for one fixture directory from its `before/` and `after/` trees. */
export function buildFixtureDiff(fixtureDir: string): string {
  const dir = resolve(fixtureDir);
  const before = join(dir, "before");
  const after = join(dir, "after");
  for (const side of [before, after]) {
    if (!existsSync(side) || !statSync(side).isDirectory()) {
      throw new Error(`Missing ${side}`);
    }
  }

  const repo = mkdtempSync(join(tmpdir(), "jev-fixture-"));
  try {
    git(repo, ["init", "--quiet", "--initial-branch=main"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    git(repo, ["config", "core.safecrlf", "false"]);
    git(repo, ["config", "core.fileMode", "true"]);
    commitTree(repo, before, "before");
    commitTree(repo, after, "after");
    return git(repo, [
      "-c",
      "core.quotepath=off",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--full-index",
      "-M",
      "HEAD~1",
      "HEAD",
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** Fixture ids (directory names) that carry both `before/` and `after/` trees. */
export function listBuildableFixtures(fixturesDir: string): string[] {
  return readdirSync(fixturesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(fixturesDir, entry.name, "before")) &&
        existsSync(join(fixturesDir, entry.name, "after")),
    )
    .map((entry) => entry.name)
    .sort();
}

function main(argv: string[]): number {
  const check = argv.includes("--check");
  const unknown = argv.filter((arg) => arg !== "--check");
  if (unknown.length > 0) {
    console.error(`Unknown arguments: ${unknown.join(" ")}`);
    return 2;
  }

  const fixturesDir = resolve(import.meta.dir, "../fixtures");
  const ids = listBuildableFixtures(fixturesDir);
  if (ids.length === 0) {
    console.error(`No fixtures with before/ and after/ found in ${fixturesDir}`);
    return 2;
  }

  const stale: string[] = [];
  for (const id of ids) {
    const fixtureDir = join(fixturesDir, id);
    const diffPath = join(fixtureDir, "pr.diff");
    const next = buildFixtureDiff(fixtureDir);
    if (check) {
      const current = existsSync(diffPath) ? readFileSync(diffPath, "utf8") : null;
      if (current !== next) stale.push(id);
    } else {
      writeFileSync(diffPath, next);
      console.log(`wrote ${id}/pr.diff (${next.split("\n").length - 1} lines)`);
    }
  }

  if (check) {
    if (stale.length > 0) {
      console.error(`pr.diff is out of date for ${stale.length} fixture(s):`);
      for (const id of stale) console.error(`  ${id}`);
      return 1;
    }
    console.log(`OK: ${ids.length} pr.diff files match their before/ and after/ trees`);
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
