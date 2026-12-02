import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { LabelLayout } from "../src/overlay.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { fileDiff } from "./helpers.ts";

const MAIN_GO = (withFlag: boolean) =>
  [
    "package main",
    "",
    'import "flag"',
    "",
    "func main() {",
    '\tserveFS := flag.NewFlagSet("serve", flag.ExitOnError)',
    '\tserveFS.String("listen", ":8080", "Listen address")',
    '\tserveFS.Bool("tls", false, "Serve TLS")',
    ...(withFlag ? ['\tserveFS.Int("workers", 4, "Worker count")'] : []),
    '\tbuildFS := flag.NewFlagSet("build", flag.ExitOnError)',
    '\tbuildFS.String("output", "dist", "Output directory")',
    '\tbuildFS.Bool("minify", false, "Minify assets")',
    "}",
    "",
  ].join("\n");

describe("Go FlagSet siblings", () => {
  test("two FlagSets in one function keep their own siblings", () => {
    const diff = fileDiff("main.go", [], ['\tserveFS.Int("workers", 4, "Worker count")']);
    const added = analyzeDeterministic(diff, snapshotFromRecord({ "main.go": MAIN_GO(true) })).surfaceChanges.filter(
      (c) => c.kind === "flag_added",
    );
    expect(added.map((c) => (c.kind === "flag_added" ? [c.new_flag, c.siblings] : []))).toEqual([["--workers", ["--listen", "--tls"]]]);
  });

  test("cobra Flags() and PersistentFlags() on one command stay one group", () => {
    const text = [
      "package cmd",
      "",
      "func init() {",
      '\trootCmd.PersistentFlags().String("config", "", "Config file")',
      '\trootCmd.Flags().Bool("verbose", false, "Verbose output")',
      '\trootCmd.Flags().Int("retries", 3, "Retry count")',
      "}",
      "",
      "func addCacheFlags() {",
      '\trootCmd.Flags().String("cache-dir", "", "Cache directory")',
      "}",
      "",
    ].join("\n");
    const diff = fileDiff("cmd/root.go", [], ['\trootCmd.Flags().Int("retries", 3, "Retry count")']);
    const added = analyzeDeterministic(diff, snapshotFromRecord({ "cmd/root.go": text })).surfaceChanges.filter((c) => c.kind === "flag_added");
    expect(added.map((c) => (c.kind === "flag_added" ? c.siblings : []))).toEqual([["--config", "--verbose"]]);
  });
});

describe("overlay label layout", () => {
  test("labels for coinciding boxes use every free row before stacking on the bottom row", () => {
    const layout = new LabelLayout(400, 1000);
    const box = { x: 20, y: 510, width: 100, height: 20 };
    const rects = Array.from({ length: 76 }, () => ({ ...layout.place(box, 120, 10), width: 120, height: 10 }));
    for (const [i, a] of rects.entries()) {
      for (const b of rects.slice(i + 1)) expect(a.y < b.y + b.height && b.y < a.y + a.height).toBe(false);
    }
    expect(Math.min(...rects.map((r) => r.y))).toBeLessThan(97);
  });

  test("a full canvas still falls back to the bottom row", () => {
    const layout = new LabelLayout(200, 30);
    const box = { x: 0, y: 10, width: 50, height: 10 };
    const ys = Array.from({ length: 4 }, () => layout.place(box, 120, 10).y);
    expect(ys.at(-1)).toBe(20);
  });
});
