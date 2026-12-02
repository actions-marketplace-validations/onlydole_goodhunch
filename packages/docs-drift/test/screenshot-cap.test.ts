import { describe, expect, test } from "bun:test";
import { createStubJevRunner } from "@goodhunch/core";
import { runDocsDrift } from "../src/pipeline.ts";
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
