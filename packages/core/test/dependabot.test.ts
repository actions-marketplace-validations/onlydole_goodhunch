import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

interface UpdateEntry {
  readonly "package-ecosystem": string;
  readonly directory?: string;
  readonly directories?: readonly string[];
  readonly "exclude-paths"?: readonly string[];
  readonly "open-pull-requests-limit"?: number;
  readonly ignore?: readonly { readonly "dependency-name": string; readonly versions?: unknown; readonly "update-types"?: unknown }[];
  readonly groups?: Record<string, unknown>;
}

const config = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8")) as {
  version: number;
  updates: UpdateEntry[];
};

const FIXTURE_GLOB = "packages/*/fixtures/**";
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
const isFixture = (path: string) => new Bun.Glob(FIXTURE_GLOB).match(path);

const NPM_MANIFEST = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

/** The directory Dependabot would scan to find each tracked manifest, as a repo-relative path. */
function manifestDirs(ecosystem: "npm" | "github-actions"): string[] {
  const dirs = new Set<string>();
  for (const path of tracked) {
    if (ecosystem === "npm" && NPM_MANIFEST.test(path)) dirs.add(dirname(path));
    if (ecosystem === "github-actions") {
      const workflows = path.match(/^(.*?)\/?\.github\/workflows\/[^/]+\.ya?ml$/);
      if (workflows) dirs.add(workflows[1] || ".");
      if (/(^|\/)action\.ya?ml$/.test(path)) dirs.add(dirname(path));
    }
  }
  return [...dirs].sort();
}

const dirsOf = (entry: UpdateEntry) => [...(entry.directories ?? []), ...(entry.directory === undefined ? [] : [entry.directory])];
const matches = (pattern: string, dir: string) => {
  const glob = pattern.replace(/^\//, "");
  if (glob === "") return dir === ".";
  return new Bun.Glob(glob).match(dir);
};
const ignoresEverything = (entry: UpdateEntry) =>
  (entry.ignore ?? []).some((rule) => rule["dependency-name"] === "*" && rule.versions === undefined && rule["update-types"] === undefined);

const fixtureEntries = config.updates.filter(ignoresEverything);
const realEntries = config.updates.filter((e) => !ignoresEverything(e));

describe(".github/dependabot.yml", () => {
  test("is version 2 with real entries for bun and github-actions and fixture entries for npm and github-actions", () => {
    expect(config.version).toBe(2);
    expect(realEntries.map((e) => e["package-ecosystem"]).sort()).toEqual(["bun", "github-actions"]);
    expect(fixtureEntries.map((e) => e["package-ecosystem"]).sort()).toEqual(["github-actions", "npm"]);
  });

  test("the fixtures hold manifests of both kinds, so the exclusions are doing real work", () => {
    expect(manifestDirs("npm").filter(isFixture).length).toBeGreaterThan(10);
    expect(manifestDirs("github-actions").filter(isFixture).length).toBeGreaterThan(5);
  });

  test("no real entry covers a fixture directory", () => {
    for (const entry of realEntries) {
      for (const pattern of dirsOf(entry)) {
        expect({ pattern, fixture: pattern.includes("fixtures") }).toEqual({ pattern, fixture: false });
        const ecosystem = entry["package-ecosystem"] === "github-actions" ? "github-actions" : "npm";
        const covered = manifestDirs(ecosystem).filter((dir) => matches(pattern, dir));
        expect({ pattern, fixtures: covered.filter(isFixture) }).toEqual({ pattern, fixtures: [] });
      }
      expect(entry["exclude-paths"]).toContain(FIXTURE_GLOB);
    }
  });

  test("the root bun workspace doesn't reach into the fixtures", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { workspaces: string[] };
    for (const ws of pkg.workspaces) {
      for (const dir of manifestDirs("npm").filter(isFixture)) expect({ ws, dir, match: new Bun.Glob(ws).match(dir) }).toEqual({ ws, dir, match: false });
    }
  });

  test("every real manifest is covered by a real entry", () => {
    const bun = realEntries.find((e) => e["package-ecosystem"] === "bun")!;
    expect(dirsOf(bun)).toEqual(["/"]);
    expect(tracked).toContain("bun.lock");
    const actions = realEntries.find((e) => e["package-ecosystem"] === "github-actions")!;
    for (const dir of manifestDirs("github-actions").filter((d) => !isFixture(d))) {
      expect({ dir, covered: dirsOf(actions).some((p) => matches(p, dir)) }).toEqual({ dir, covered: true });
    }
  });

  test("every fixture manifest is claimed by an entry that ignores every dependency", () => {
    for (const ecosystem of ["npm", "github-actions"] as const) {
      const entry = fixtureEntries.find((e) => e["package-ecosystem"] === ecosystem)!;
      expect(entry["open-pull-requests-limit"]).toBe(0);
      for (const dir of manifestDirs(ecosystem).filter(isFixture)) {
        expect({ ecosystem, dir, claimed: dirsOf(entry).some((p) => matches(p, dir)) }).toEqual({ ecosystem, dir, claimed: true });
      }
    }
  });

  test("real updates are grouped", () => {
    for (const entry of realEntries) expect(Object.keys(entry.groups ?? {}).length).toBeGreaterThan(0);
  });

  test("no two entries of one ecosystem overlap", () => {
    for (const a of config.updates) {
      for (const b of config.updates) {
        if (a === b || a["package-ecosystem"] !== b["package-ecosystem"]) continue;
        for (const pa of dirsOf(a)) for (const pb of dirsOf(b)) expect({ pa, pb, same: pa === pb }).toEqual({ pa, pb, same: false });
      }
    }
  });
});
