import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { snapshotFromRecord, type RepoSnapshot } from "../src/repo.ts";
import { fileDiff } from "./helpers.ts";

const goMain = (...body: string[]) =>
  ["package main", 'import "github.com/spf13/pflag"', "func main() {", ...body, "\tpflag.Parse()", "}"].join("\n");

const goneNames = (diff: string, files: Record<string, string>) =>
  analyzeDeterministic(diff, snapshotFromRecord(files)).identifiers.goneAtHead.map((id) => id.name);

/** Counts `readText` calls per path. */
function countReads(repo: RepoSnapshot): { repo: RepoSnapshot; reads: Map<string, number> } {
  const reads = new Map<string, number>();
  return {
    reads,
    repo: {
      ...repo,
      readText(path) {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        return repo.readText(path);
      },
    },
  };
}

describe("removed names that head code still declares", () => {
  const removesDryRun = fileDiff("src/cli.ts", ['program.option("--dry-run", "preview");'], ["program.parse();"]);
  const head = { "src/cli.ts": "program.parse();", "README.md": "Pass `--dry-run`." };

  test("a flag declared nowhere is gone", () => {
    expect(goneNames(removesDryRun, { ...head, "src/other.ts": "const dry = 1;\nconst run = 2;" })).toEqual(["--dry-run"]);
  });

  // None of these files holds `--dry-run` as a token of its own.
  const declarations: Record<string, readonly [path: string, text: string]> = {
    "a parseArgs key": ["src/args.ts", '  "dry-run": { type: "boolean" },'],
    "a clap attribute": ["src/args.rs", '#[arg(long = "dry-run")]'],
    "a clap builder call": ["src/args.rs", 'Arg::new("d").long("dry-run")'],
    "a Go flag": ["cmd/a/main.go", goMain('\tpflag.Bool("dry-run", false, "")')],
    "a Go flag in backticks": ["cmd/a/main.go", goMain('\tpflag.Bool(`dry-run`, false, "")')],
    "a Go flag on the line after its call": ["cmd/a/main.go", goMain("\tpflag.Bool(", '\t\t"dry-run",', '\t\tfalse, "")')],
    "a flag inside a longer run": ["src/args.ts", 'program.option("x--dry-run_y");'],
    "a shell test with quotes inside the word": ["run.sh", 'if [[ $arg == --dry"-run" ]]; then'],
    "a shell test with single quotes inside the word": ["run.sh", "if [[ $arg == -'-d'ry-run ]]; then"],
    "a shell test with backslashes": ["run.sh", "if [ $1 = \\-\\-dr\\y-run ]; then"],
  };
  for (const [name, [path, text]] of Object.entries(declarations)) {
    test(`${name} keeps the flag`, () => {
      expect(goneNames(removesDryRun, { ...head, [path]: text })).toEqual([]);
    });
  }

  test("an env var read inside a longer word keeps the name", () => {
    const diff = fileDiff("src/env.ts", ["const host = process.env.API_HOST;"], ["const host = null;"]);
    const files = { "src/env.ts": "const host = null;" };
    expect(goneNames(diff, files)).toEqual(["API_HOST"]);
    expect(goneNames(diff, { ...files, "src/vite.ts": "import.meta.env.API_HOSTname" })).toEqual([]);
  });

  test("a name at the very start or end of a file is still there", () => {
    const diff = fileDiff("src/a.ts", ["alphaToken(betaToken, gammaToken);"], ["run();"]);
    const repo = snapshotFromRecord({ "src/a.ts": "run();", "src/b.ts": "alphaToken", "src/c.ts": "betaToken", "src/d.ts": "gamma", "src/e.ts": "Token" });
    expect(analyzeDeterministic(diff, repo).goneTokens).toEqual(["gammaToken"]);
  });

  test("a Go shorthand in backticks still belongs to the other binary", () => {
    const removed = '\tpflag.StringP("output-file", "o", "", "")';
    const diff = ["diff --git a/cmd/exporter/main.go b/cmd/exporter/main.go", "--- a/cmd/exporter/main.go", "+++ b/cmd/exporter/main.go", "@@ -3,3 +3,2 @@", " func main() {", `-${removed}`, " \tpflag.Parse()"].join("\n");
    const repo = snapshotFromRecord({
      "cmd/exporter/main.go": goMain(),
      "cmd/importer/main.go": goMain('\tpflag.StringP("open", `o`, "", "")'),
      "docs/exporter.md": "Run `exporter -o out.txt`.\n",
      "docs/importer.md": "Run `importer -o in.txt`.\n",
    });
    const docs = analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "removed-identifier-documented").map((f) => f.doc);
    expect(docs).toEqual(["docs/exporter.md"]);
  });
});

describe("head scan work", () => {
  const siblings = Array.from({ length: 30 }, (_, i) => `pkg/tool/file${i}.go`);
  const files: Record<string, string> = { "src/cli.ts": "program.parse();", "README.md": "Pass `--dry-run`." };
  for (const [i, path] of siblings.entries()) files[path] = `package tool\n\nfunc F${i}() { use("dry", "run") }\n`;

  // `parse` leaves one line of the changed file and stays on another.
  for (const [name, removed] of [["removes no name", []], ["removes a name its own file still has", ["parse(argv);"]]] as const) {
    test(`a PR that ${name} reads no unrelated code file`, () => {
      const { repo, reads } = countReads(snapshotFromRecord({ ...files, "src/cli.ts": "const argv = 1;\nprogram.parse();" }));
      analyzeDeterministic(fileDiff("src/cli.ts", [...removed], ["const argv = 1;"]), repo);
      expect(siblings.filter((path) => reads.has(path))).toEqual([]);
    });
  }

  test("a removed flag extracts only files that could declare it", () => {
    const { repo, reads } = countReads(snapshotFromRecord(files));
    const analysis = analyzeDeterministic(fileDiff("src/cli.ts", ['program.option("--dry-run");'], ["program.parse();"]), repo);
    expect(analysis.identifiers.goneAtHead.map((id) => id.name)).toEqual(["--dry-run"]);
    // Extracting a Go file reads its whole package, so extracting them all would read each file 30 times.
    expect(Math.max(...siblings.map((path) => reads.get(path) ?? 0))).toBeLessThanOrEqual(2);
  });
});
