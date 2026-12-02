import { describe, expect, test } from "bun:test";
import { createStubJevRunner } from "@goodhunch/core";
import { runDocsDrift } from "../src/pipeline.ts";
import { analyzeScreenshotPair, evaluateVisualDrift } from "../src/visual-drift.ts";
import { encodePng } from "../src/png.ts";
import { snapshotFromRecord } from "../src/repo.ts";

const DIFF = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-const a = 1;", "+const a = 2;", ""].join("\n");

function png(value: number): Uint8Array {
  return encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(value) });
}

function repoWithShots(count: number) {
  const files: Record<string, string | Uint8Array> = {
    "README.md": Array.from({ length: count }, (_, i) => `![shot ${i}](img/${i}.png)`).join("\n\n") + "\n",
  };
  for (let i = 0; i < count; i++) files[`img/${i}.png`] = png(0);
  return snapshotFromRecord(files);
}

function countingRunner() {
  const counter = { calls: 0 };
  const runner = createStubJevRunner((req) => {
    counter.calls += 1;
    const answers: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(req.questions)) answers[key] = q.type === "noul" ? { type: "noul", noul: 0.1 } : { type: "box", box: null };
    return { model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } } as never;
  });
  return { runner, counter };
}

describe("docs-drift caps the screenshots sent to Jev", () => {
  test("pairs past maxScreenshots are skipped as over-limit and never reach Jev", async () => {
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(req.questions)) answers[key] = q.type === "noul" ? { type: "noul", noul: 0.1 } : { type: "box", box: null };
      return { model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } } as never;
    });
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(3), mode: "stub", runner, freshCaptures: () => png(255), maxScreenshots: 2 });
    expect(report.visual.length).toBe(2);
    expect(report.visualSkipped.map((s) => [s.imagePath, s.reason])).toEqual([["img/2.png", "over-limit"]]);
    expect(report.log).toContain("screenshot img/2.png dropped by maxScreenshots");
    expect(calls).toBe(2);
  });

  test("an unchanged pair doesn't use up the cap, so a changed pair after it still reaches Jev", async () => {
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(req.questions)) answers[key] = q.type === "noul" ? { type: "noul", noul: 0.1 } : { type: "box", box: null };
      return { model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } } as never;
    });
    const fresh = (path: string) => (path === "img/0.png" ? png(0) : png(255));
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(2), mode: "stub", runner, freshCaptures: fresh, maxScreenshots: 1 });
    expect(report.visualSkipped).toEqual([]);
    expect(report.visual.map((v) => [v.imagePath, v.status])).toEqual([
      ["img/0.png", "unchanged"],
      ["img/1.png", "scored"],
    ]);
    expect(calls).toBe(1);
  });
});

describe("docs-drift bounds the deterministic image work", () => {
  test("once the Jev cap is full, a changed pair is dropped before it is decoded", async () => {
    const { runner, counter } = countingRunner();
    // A damaged PNG would come out as invalid-image if it were decoded.
    const broken = png(255).slice(0, 40);
    const fresh = (path: string) => (path === "img/0.png" ? png(255) : broken);
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(2), mode: "stub", runner, freshCaptures: fresh, maxScreenshots: 1 });
    expect(report.visual.map((v) => [v.imagePath, v.status])).toEqual([["img/0.png", "scored"]]);
    expect(report.visualSkipped.map((s) => [s.imagePath, s.reason])).toEqual([["img/1.png", "over-limit"]]);
    expect(counter.calls).toBe(1);
  });

  test("a byte-identical pair past a full Jev cap still comes out unchanged", async () => {
    const { runner } = countingRunner();
    const fresh = (path: string) => (path === "img/1.png" ? png(0) : png(255));
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(2), mode: "stub", runner, freshCaptures: fresh, maxScreenshots: 1 });
    expect(report.visualSkipped).toEqual([]);
    expect(report.visual.map((v) => [v.imagePath, v.status])).toEqual([
      ["img/0.png", "scored"],
      ["img/1.png", "unchanged"],
    ]);
  });

  test("pairs past the pixel budget are over-limit without being compared", async () => {
    const { runner, counter } = countingRunner();
    // Each 2x2 pair decodes 8 pixels, so a 16 pixel budget covers two pairs.
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(3), mode: "stub", runner, freshCaptures: () => png(255), maxScreenshotPixels: 16 });
    expect(report.visual.map((v) => v.imagePath)).toEqual(["img/0.png", "img/1.png"]);
    expect(report.visualSkipped.map((s) => [s.imagePath, s.reason])).toEqual([["img/2.png", "over-limit"]]);
    expect(report.log).toContain("screenshot img/2.png dropped by the deterministic image budget");
    expect(counter.calls).toBe(2);
  });

  test("pairs past the pair budget are over-limit, unchanged ones included", async () => {
    const { runner } = countingRunner();
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(2), mode: "stub", runner, freshCaptures: () => png(0), maxAnalyzedScreenshots: 1 });
    expect(report.visual.map((v) => [v.imagePath, v.status])).toEqual([["img/0.png", "unchanged"]]);
    expect(report.visualSkipped.map((s) => [s.imagePath, s.reason])).toEqual([["img/1.png", "over-limit"]]);
  });

  test("the deterministic-only mode reuses the comparison and skips over-budget pairs too", async () => {
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(2), mode: "deterministic-only", freshCaptures: () => png(255), maxScreenshotPixels: 8 });
    expect(report.visualSkipped.map((s) => [s.imagePath, s.reason, s.changedRatio])).toEqual([
      ["img/1.png", "over-limit", null],
      ["img/0.png", "jev-not-run", 1],
    ]);
  });

  test("evaluateVisualDrift reuses a comparison the caller already ran for the same images", async () => {
    const { runner, counter } = countingRunner();
    const pair = { doc: "README.md", line: 1, imagePath: "img/0.png", stored: png(0), fresh: png(0) };
    const deterministic = analyzeScreenshotPair(pair);
    const result = await evaluateVisualDrift({ ...pair, deterministic }, { runner, thresholds: { low: 0.3, high: 0.75 } });
    expect(result.status).toBe("unchanged");
    expect(result.deterministic).toBe(deterministic);
    expect(counter.calls).toBe(0);
  });

  test("evaluateVisualDrift recomputes a comparison that belongs to different images", async () => {
    const { runner, counter } = countingRunner();
    const pair = { doc: "README.md", line: 1, imagePath: "img/0.png", stored: png(0), fresh: png(255) };
    // A comparison from a byte-identical pair must not clear this changed pair.
    const stale = analyzeScreenshotPair({ ...pair, fresh: png(0) });
    const result = await evaluateVisualDrift({ ...pair, deterministic: stale }, { runner, thresholds: { low: 0.3, high: 0.75 } });
    expect(result.status).not.toBe("unchanged");
    expect(result.deterministic).not.toBe(stale);
    expect(result.deterministic.identical).toBe(false);
    expect(counter.calls).toBe(1);
  });

  test("the pair budget is checked before either image is read", async () => {
    const { runner } = countingRunner();
    const reads: string[] = [];
    const freshCaptures = (path: string) => {
      reads.push(path);
      return png(0);
    };
    const report = await runDocsDrift({ diff: DIFF, repo: repoWithShots(2), mode: "stub", runner, freshCaptures, maxAnalyzedScreenshots: 1 });
    expect(reads).toEqual(["img/0.png"]);
    expect(report.visualSkipped.map((s) => [s.imagePath, s.reason])).toEqual([["img/1.png", "over-limit"]]);
  });
});
