import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly env?: Record<string, string>;
}

interface ActionMetadata {
  readonly name?: string;
  readonly description?: string;
  readonly author?: string;
  readonly branding?: { readonly icon?: string; readonly color?: string };
  readonly inputs?: Record<string, { readonly description?: string; readonly required?: boolean; readonly default?: unknown }>;
  readonly outputs?: Record<string, { readonly description?: string; readonly value?: string }>;
  readonly runs?: { readonly using?: string; readonly steps?: readonly Step[] };
}

const ROOT_ACTION = join(ROOT, "action.yml");

/** The root action and every sub-path action under actions/. */
function actionFiles(): string[] {
  const subPath = readdirSync(join(ROOT, "actions"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(ROOT, "actions", d.name, "action.yml"));
  return [ROOT_ACTION, ...subPath];
}

const load = (path: string) => Bun.YAML.parse(readFileSync(path, "utf8")) as ActionMetadata;

// From the metadata syntax reference. Marketplace accepts these colors, and leaves these Feather
// icons out of the icon set.
const COLORS = ["white", "black", "yellow", "blue", "green", "orange", "red", "purple", "gray-dark"];
const OMITTED_ICONS = [
  "coffee", "columns", "divide-circle", "divide-square", "divide", "frown", "hexagon", "key", "meh", "mouse-pointer", "smile", "tool", "x-octagon",
];
const PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+@[0-9a-f]{40}$/;

describe("action metadata is ready for GitHub Marketplace", () => {
  const files = actionFiles();

  test("there is one root action and at least one sub-path action", () => {
    expect(files.length).toBeGreaterThan(1);
    expect(readdirSync(ROOT).filter((f) => /^action\.ya?ml$/.test(f))).toEqual(["action.yml"]);
  });

  for (const file of files) {
    const rel = relative(ROOT, file);
    const meta = load(file);
    const text = readFileSync(file, "utf8");

    test(`${rel} has a name, a description, an author, and Marketplace branding`, () => {
      expect(meta.name?.trim()).toBeTruthy();
      expect(meta.description?.trim()).toBeTruthy();
      expect(meta.author?.trim()).toBeTruthy();
      expect(COLORS).toContain(meta.branding?.color ?? "");
      expect(meta.branding?.icon ?? "").toMatch(/^[a-z0-9-]+$/);
      expect(OMITTED_ICONS).not.toContain(meta.branding?.icon ?? "");
    });

    test(`${rel} documents every input and output`, () => {
      for (const [name, input] of Object.entries(meta.inputs ?? {})) {
        expect({ name, description: Boolean(input.description?.trim()) }).toEqual({ name, description: true });
        if (input.required !== true) expect({ name, hasDefault: input.default !== undefined }).toEqual({ name, hasDefault: true });
      }
      for (const [name, output] of Object.entries(meta.outputs ?? {})) {
        expect({ name, description: Boolean(output.description?.trim()) }).toEqual({ name, description: true });
        expect(output.value ?? "").toMatch(/^\$\{\{ steps\.[a-z-]+\.outputs\.[a-z_]+ \}\}$/);
      }
    });

    test(`${rel} is a composite action that pins every uses by full SHA`, () => {
      expect(meta.runs?.using).toBe("composite");
      for (const step of meta.runs?.steps ?? []) {
        if (step.uses === undefined) continue;
        expect(step.uses).toMatch(PINNED_USES);
        expect(text).toMatch(new RegExp(`uses: ${step.uses.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} # v\\d+`));
      }
      expect(text).not.toMatch(/uses: \.\//);
    });

    test(`${rel} passes inputs to shell steps through env, never inline`, () => {
      for (const step of meta.runs?.steps ?? []) {
        if (step.run !== undefined) expect(step.run).not.toContain("${{");
      }
    });
  }

  test("the root action has a GoodHunch name that no sub-path action shares", () => {
    const root = load(ROOT_ACTION);
    expect(root.name).toStartWith("GoodHunch ");
    const names = files.map((f) => load(f).name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("the root action takes the same inputs and outputs as the docs-drift sub-path action", () => {
    const root = load(ROOT_ACTION);
    const sub = load(join(ROOT, "actions", "docs-drift-deterministic", "action.yml"));
    expect(root.inputs).toEqual(sub.inputs!);
    expect(root.outputs).toEqual(sub.outputs!);
    const check = (m: ActionMetadata) => m.runs!.steps!.find((s) => s.id === "check")!;
    expect(check(root).env).toEqual(check(sub).env!);
  });

  test("both docs-drift actions run check.sh and install from their own action path", () => {
    const root = load(ROOT_ACTION).runs!.steps!;
    const sub = load(join(ROOT, "actions", "docs-drift-deterministic", "action.yml")).runs!.steps!;
    expect(root.find((s) => s.id === "check")?.run?.trim()).toBe('bash "$GITHUB_ACTION_PATH/actions/docs-drift-deterministic/check.sh"');
    expect(sub.find((s) => s.id === "check")?.run?.trim()).toBe('bash "$GITHUB_ACTION_PATH/check.sh"');
    expect(root.find((s) => s.name?.startsWith("Install"))?.run).toContain('cd "$GITHUB_ACTION_PATH"\n');
    expect(sub.find((s) => s.name?.startsWith("Install"))?.run).toContain('cd "$GITHUB_ACTION_PATH/../.."\n');
    for (const steps of [root, sub]) {
      for (const step of steps) expect(step.run ?? "").not.toContain("GITHUB_WORKSPACE");
    }
  });
});

describe("the root action runs the deterministic check from its own download", () => {
  test("it reports a removed flag the README still documents", () => {
    const repo = mkdtempSync(join(tmpdir(), "goodhunch-root-action-"));
    try {
      const git = (...a: string[]) =>
        execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "src", "cli.ts"), 'program.option("--fast");\nprogram.option("--keep");\n');
      writeFileSync(join(repo, "README.md"), "Pass `--fast` to skip checks.\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "src", "cli.ts"), 'program.option("--keep");\n');
      git("add", "-A");
      git("commit", "-qm", "drop --fast");

      const check = load(ROOT_ACTION).runs!.steps!.find((s) => s.id === "check")!;
      const temp = join(repo, "runner-temp");
      mkdirSync(temp);
      const output = join(temp, "output.txt");
      const run = spawnSync("bash", ["-c", check.run!], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_ACTION_PATH: ROOT,
          RUNNER_TEMP: temp,
          GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
          GITHUB_OUTPUT: output,
          REPO_DIR: ".",
          BASE: base,
          EXCLUDE: "runner-temp\n",
          DOC_GLOBS: "",
          ASSET_PARITY: "",
          EVENT_BASE_SHA: "",
          FAIL_ON: "error",
        },
      });
      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 1, stderr: expect.any(String) });
      expect(readFileSync(output, "utf8")).toContain("has_errors=true");
      const report = JSON.parse(readFileSync(join(temp, "docs-drift", "report.json"), "utf8")) as {
        deterministic: { findings: { kind: string; doc: string }[] };
      };
      expect(report.deterministic.findings.map((f) => `${f.kind}:${f.doc}`)).toContain("removed-identifier-documented:README.md");
      expect(readFileSync(join(temp, "summary.md"), "utf8").length).toBeGreaterThan(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
