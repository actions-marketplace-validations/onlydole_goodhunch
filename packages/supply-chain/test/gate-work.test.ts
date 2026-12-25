import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ActionFetcher } from "../src/action-verify.ts";
import { analyzeDiff, collectRuntimeReferences } from "../src/deterministic.ts";
import { parseUnifiedDiff } from "../src/diff.ts";
import { runGate } from "../src/gate.ts";
import { compareLocks, lockModel } from "../src/structure.ts";
import { fileDiff, wholeFileChange } from "./helpers.ts";

const SHA_A = "eef61447b9ff4aafe5dcd4e0bbf5d482be7e7871";
const SHA_B = "11bd71901bbe5b1630ceea73d27597364c9af683";

/** How many regexes `run` builds with `new RegExp`. */
function regexesBuilt(run: () => unknown): number {
  const original = globalThis.RegExp;
  let built = 0;
  globalThis.RegExp = new Proxy(original, {
    construct(target, args, newTarget) {
      built += 1;
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
  try {
    run();
  } finally {
    globalThis.RegExp = original;
  }
  return built;
}

describe("the gate does each piece of work once", () => {
  test("looking up action bumps only analyzes workflow files", async () => {
    const wf = (sha: string) => ["on: push", "permissions: {}", "jobs:", "  a:", "    runs-on: ubuntu-latest", "    steps:", `      - uses: org/tool@${sha}`, ""].join("\n");
    const { diff, blobs } = wholeFileChange({
      ".github/workflows/ci.yml": [wf(SHA_A), wf(SHA_B)],
      "tools/action.yml": ["name: a\ndescription: a\nruns:\n  using: composite\n  steps: []\n", `name: a\ndescription: a\nruns:\n  using: composite\n  steps:\n    - uses: org/other@${SHA_B}\n`],
      "package.json": ['{"dependencies":{"ms":"^2.1.2"}}\n', '{"dependencies":{"ms":"^2.1.3"}}\n'],
      "src/index.js": ["export const a = 1;\n", "export const a = eval('1');\n"],
    });
    const checked: string[] = [];
    const asked = new Set<string>();
    const actionFetcher = new Proxy({} as ActionFetcher, {
      get: () => async (repo: string) => {
        asked.add(repo);
        throw new Error("offline");
      },
    });
    const run = (fetcher: ActionFetcher | null) =>
      runGate({
        diffs: [diff],
        blobs,
        actionFetcher: fetcher,
        runner: null,
        mode: "test",
        verifyFile: (file) => {
          checked.push(file.path);
          return null;
        },
      });
    const report = await run(actionFetcher);
    expect([...asked]).toEqual(["org/tool"]);
    expect(checked.sort()).toEqual([".github/workflows/ci.yml", ".github/workflows/ci.yml", "package.json", "tools/action.yml", "tools/action.yml"]);
    expect(report.deterministic).toEqual((await run(null)).deterministic);
    expect(report.deterministic.findings.map((f) => f.rule)).toContain("SC006");
  });

  test("runtime references are collected once per run", () => {
    // Bun runs regexes slower for the rest of a process once this method is patched, so it gets its own process.
    const script = `
      import { runGate } from ${JSON.stringify(join(import.meta.dir, "../src/gate.ts"))};
      import { fileDiff } from ${JSON.stringify(join(import.meta.dir, "helpers.ts"))};
      const original = RegExp.prototype[Symbol.matchAll];
      let scans = 0;
      RegExp.prototype[Symbol.matchAll] = function (text) {
        if (this.source.startsWith("\\\\brequire(?:\\\\.resolve)?")) scans += 1;
        return original.call(this, text);
      };
      await runGate({ diffs: [], packageDiffs: [fileDiff("node_modules/k/a.js", ["a()"], ["b()"])], runner: null, mode: "test" });
      console.log(scans);
    `;
    const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect([child.stdout, child.stderr]).toEqual(["1\n", ""]);
  });

  test("clean code lines build no regexes of their own", () => {
    const files = (n: number) => {
      const lines = (v: string) => Array.from({ length: n }, (_, i) => `const ${v}${i} = ${i};`);
      return parseUnifiedDiff(fileDiff("node_modules/k/a.js", lines("a"), lines("b")), "package");
    };
    const [small, large] = [files(10), files(200)];
    expect(regexesBuilt(() => analyzeDiff(large))).toBe(regexesBuilt(() => analyzeDiff(small)));
  });

  test("comparing a pnpm lockfile builds regexes for the references it has, not for every bump and string", () => {
    const lock = (n: number, v: string) => {
      const ids = Array.from({ length: n }, (_, i) => i);
      const text = [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    dependencies:",
        ...ids.map((i) => `      p${i}:\n        specifier: ^1.0.0\n        version: ${v}`),
        "packages:",
        ...ids.map((i) => `  p${i}@${v}:\n    resolution: {integrity: sha512-${v}}`),
        "  host@1.0.0:\n    resolution: {integrity: sha512-host}",
        "snapshots:",
        ...ids.map((i) => `  p${i}@${v}: {}`),
        `  host@1.0.0(p0@${v}):\n    dependencies:\n      p0: ${v}`,
        "",
      ].join("\n");
      return lockModel("pnpm-lock.yaml", text);
    };
    const built = (n: number) => {
      const [before, after] = [lock(n, "1.0.0"), lock(n, "1.0.1")];
      let delta: ReturnType<typeof compareLocks> | undefined;
      const count = regexesBuilt(() => (delta = compareLocks(before, after)));
      expect([delta!.bumps.length, delta!.ambiguous, delta!.newIssues]).toEqual([n, [], []]);
      return count;
    };
    expect(built(40)).toBe(built(10));
  });
});

describe("static import and export references", () => {
  /** The single-regex form these matches are defined by. */
  const STATEMENTS = [
    /(?:^|[;\n])\s*import\s+(?!type\b)(?:[^'"`\n]+?\s+from\s+)?['"`]([^'"`\n]+)['"`]/gm,
    /(?:^|[;\n])\s*export\s+(?!type\b)[^'"`\n]+?\s+from\s+['"`]([^'"`\n]+)['"`]/gm,
  ];
  const refsOf = (text: string) => {
    const targets = ["a", "b", "c"].map((n) => fileDiff(`p/${n}.txt`, [], ["x"])).join("");
    const files = parseUnifiedDiff(`${fileDiff("p/main.js", [], text.split("\n"))}${targets}`, "package");
    return [...collectRuntimeReferences(files)].sort();
  };

  const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ["line start", "import x from './a.txt'\nexport * from './b.txt'", ["p/a.txt", "p/b.txt"]],
    ["after blank and indented lines", "\n\n  \n\t import './a.txt'\n\n\n  export { x } from './b.txt'", ["p/a.txt", "p/b.txt"]],
    ["after a semicolon", "f();import './a.txt';  export * from './b.txt'", ["p/a.txt", "p/b.txt"]],
    ["after other line terminators", "x\rimport './a.txt'\u2028 export * from './b.txt'\u2029import './c.txt'", ["p/a.txt", "p/b.txt", "p/c.txt"]],
    ["mid line", "x import './a.txt'\n) export * from './b.txt'\nreimport './c.txt'", []],
    ["type only", "import type T from './a.txt'\nexport type { T } from './b.txt'", []],
    ["split over lines", "import\n\n'./a.txt'\nexport\n* from\n'./b.txt'", ["p/a.txt", "p/b.txt"]],
    ["a mid-line keyword in front of a real one", "a import\nimport x from './a.txt'\nb export\nexport * from './b.txt'", ["p/a.txt", "p/b.txt"]],
    ["right after a closing quote", "import './a.txt' import './b.txt'\nimport './c.txt'", ["p/a.txt", "p/c.txt"]],
  ];
  test.each(cases)("%s", (_name, text, expected) => {
    const direct = STATEMENTS.flatMap((re) => [...text.matchAll(re)].map((m) => m[1]!.replace("./", "p/")));
    expect([...direct].sort()).toEqual([...expected]);
    expect(refsOf(text)).toEqual([...expected]);
  });

  test("a reference after a very long comment block is still found, without rescanning the block per line", () => {
    const text = ["/*", ...Array.from({ length: 60_000 }, () => " * text"), "*/", "import './a.txt'"];
    const files = parseUnifiedDiff(`${fileDiff("p/main.js", [], text)}${fileDiff("p/a.txt", [], ["x"])}`, "package");
    expect([...collectRuntimeReferences(files)]).toEqual(["p/a.txt"]);
  }, 60_000);
});
