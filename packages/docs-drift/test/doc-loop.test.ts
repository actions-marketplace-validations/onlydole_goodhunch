import { describe, expect, spyOn, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { extractGoFlagsFromText, extractIdentifiers, extractIdentifiersFromLines } from "../src/diff.ts";
import { extractLinks, findMentions } from "../src/markdown.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { fileDiff } from "./helpers.ts";

/** How many times `run` calls a string method with a receiver and first argument that `counts` accepts. */
function countCalls(method: "split" | "matchAll", run: () => unknown, counts: (text: string, arg: unknown) => boolean = () => true): number {
  const original = String.prototype[method] as (...args: unknown[]) => unknown;
  let calls = 0;
  const spy = spyOn(String.prototype, method).mockImplementation(function (this: string, ...args: unknown[]) {
    if (counts(String(this), args[0])) calls++;
    return original.apply(this, args);
  } as never);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return calls;
}

describe("lines that can't hold an identifier are rejected cheaply", () => {
  const names = (line: string) => extractIdentifiers(line, { flags: "definitions" }).map((id) => id.name);

  // Each line holds only the one marker its own pattern needs.
  const sources: [string, string, string][] = [
    ["a parseArgs key", '  output: { type : "string" },', "--output"],
    ["a stdlib Go flag", 'v := flag.Bool("dry-run", false, "")', "--dry-run"],
    ["a cobra flag", 'cmd.Flags().Bool("dry-run", false, "")', "--dry-run"],
    ["a cobra persistent flag", 'cmd.PersistentFlags().Bool("dry-run", false, "")', "--dry-run"],
    ["a pflag flag", 'pflag.Bool("dry-run", false, "")', "--dry-run"],
    ["a clap builder call", 'Arg::new("d").long("dry-run")', "--dry-run"],
    ["a clap attribute", '#[arg(long = "dry-run")]', "--dry-run"],
    ["a clap attribute with no spaces", '#[arg(long="dry-run")]', "--dry-run"],
    ["a shell test with a split word", `[ "$1" = -"-dry-run" ]`, "--dry-run"],
    ["a shell test with escaped dashes", "test $1 == \\-\\-dry-run", "--dry-run"],
    ["a shell test with tabs", "[[\t$arg\t!=\t--dry-run\t]]", "--dry-run"],
    ["an env accessor in capitals", 'ENV["APP"]', "APP"],
    ["an env helper", 'mustEnvString("APP")', "APP"],
  ];
  for (const [name, line, id] of sources) {
    test(`${name} is still read`, () => {
      expect(names(line)).toEqual([id]);
    });
  }

  test("ordinary code runs only the constant pattern", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `  const total${i} = items.filter((item) => item.id === ${i});`);
    expect(countCalls("matchAll", () => extractIdentifiersFromLines(lines, { flags: "definitions" }))).toBe(lines.length);
  });
});

describe("a doc is parsed only for a name it holds", () => {
  const doc = "# Guide\n\nRun `tool --limit 3` first.\n";

  test("a doc is split into lines only for a needle it holds", () => {
    const splits = (needle: string, caseInsensitive = false) =>
      countCalls("split", () => findMentions(doc, needle, { caseInsensitive }), (text) => text === doc);
    expect([splits("--missing"), splits("--lim"), splits("LIMIT"), splits("missing", true)]).toEqual([0, 0, 0, 0]);
    expect([splits("--limit"), splits("TOOL", true)]).toEqual([1, 1]);
    expect(findMentions(doc, "TOOL", { caseInsensitive: true }).map((m) => m.line)).toEqual([3]);
  });

  test("links keep their place around comments, code spans, and a bare <", () => {
    const text = ["a < b <!-- [x](gone.md) --> [y](ok.md) `[z](code.md)` < [w](w.md)", "", "<!-- open", "", "[in](comment.md)", "", "--> [out](out.md)"].join("\n");
    expect(extractLinks(text).map((link) => [link.target, link.line])).toEqual([["ok.md", 1], ["w.md", 1], ["out.md", 7]]);
  });
});

describe("Go files are parsed once", () => {
  /** A PR that removes one flag from every file of a package. */
  const packagePr = (pkg: string, size: number) => {
    const files: Record<string, string> = {};
    let diff = "";
    for (let i = 0; i < size; i++) {
      const path = `${pkg}/f${i}.go`;
      files[path] = `package ${pkg}\n\nimport "github.com/spf13/pflag"\n\nfunc F${i}(fs *pflag.FlagSet) {\n\tfs.Bool("item-${i}", false, "")\n}\n`;
      diff += [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -6,2 +6,1 @@", ` \tfs.Bool("item-${i}", false, "")`, `-\tfs.Bool("gone-${i}", false, "")`, ""].join("\n");
    }
    return () => analyzeDeterministic(diff, snapshotFromRecord(files)).identifiers.goneAtHead.map((id) => id.name);
  };

  test("twice the changed files in a package means twice the scans, not four times", () => {
    const scans = (pkg: string, size: number) =>
      countCalls("split", packagePr(pkg, size), (text, arg) => arg === "" && text.startsWith(`package ${pkg}`));
    const few = scans("few", 6);
    expect(few).toBeGreaterThan(0);
    expect(scans("many", 12)).toBeLessThanOrEqual(2 * few);
    expect(packagePr("many", 12)()).toEqual(Array.from({ length: 12 }, (_, i) => `--gone-${i}`));
  });

  test("a kept parse doesn't carry one package's variables into another", () => {
    const use = 'package tool\n\nfunc Use() {\n\tshared.Bool("dry-run", false, "")\n}\n';
    const context = { packageVars: new Map([["shared", { isFlagSet: true, flagParser: "pflag" as const, isCobraCmd: false, structType: null }]]), structFlagSetFields: new Map() };
    expect(extractGoFlagsFromText(use, context).map((call) => call.flag)).toEqual(["--dry-run"]);
    expect(extractGoFlagsFromText(use)).toEqual([]);
    expect(extractGoFlagsFromText(use, context).map((call) => call.flag)).toEqual(["--dry-run"]);
  });
});
