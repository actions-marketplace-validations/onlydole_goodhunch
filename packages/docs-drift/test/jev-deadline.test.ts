import { describe, expect, test } from "bun:test";
import { createLiveJevRunner, createStubJevRunner, type JevRunner, type JevRunnerOptions, type Questions, type SystemOneRequest } from "@goodhunch/core";
import { runDocsDrift, type DocsDriftOptions } from "../src/pipeline.ts";
import { encodePng } from "../src/png.ts";
import { renderMarkdown } from "../src/report.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { fileDiff } from "./helpers.ts";

const DOCS = 4;
const SHOTS = 3;
const DIFF = fileDiff("src/cli.ts", ['  .option("--port <n>", "Port", "8080")'], ['  .option("--port <n>", "Port", "9090")']);
const png = (value: number) => encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(value) });

const files: Record<string, string | Uint8Array> = { "src/cli.ts": '  .option("--port <n>", "Port", "9090")\n' };
for (let i = 0; i < DOCS; i++) files[`docs/${i}.md`] = `# Guide ${i}\n\nThe \`--port\` flag defaults to \`8080\`.\n\n## More\n\nOther text.\n`;
files["docs/shots.md"] = Array.from({ length: SHOTS }, (_, i) => `![shot ${i}](img/${i}.png)`).join("\n\n");
for (let i = 0; i < SHOTS; i++) files[`docs/img/${i}.png`] = png(0);

type Handler = (request: SystemOneRequest<Questions>, options?: JevRunnerOptions) => "answer" | "hang";

/** Answers every question with 0.9, or never settles. A hung call ignores its abort signal. */
function runnerFrom(handler: Handler): { runner: JevRunner; started: () => number } {
  let started = 0;
  const runner = createStubJevRunner((request, options) => {
    started += 1;
    if (handler(request, options) === "hang") return new Promise<never>(() => {});
    const answers = Object.fromEntries(
      Object.entries(request.questions).map(([key, q]) => [
        key,
        q.type === "box" ? { type: "box", box: { top: 0, left: 0, bottom: 1, right: 1 }, confidence: 0.9 } : { type: "noul", noul: 0.9 },
      ]),
    );
    return { model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } } as never;
  });
  return { runner, started: () => started };
}

function run(runner: JevRunner, options: Partial<DocsDriftOptions> = {}) {
  return runDocsDrift({ diff: DIFF, repo: snapshotFromRecord(files), mode: "live", runner, freshCaptures: () => png(255), ...options });
}

const reason = (ms: number) => `overall Jev deadline of ${ms} ms exceeded`;
const isBox = (request: SystemOneRequest<Questions>) => Object.values(request.questions).some((q) => q.type === "box");

describe("docs-drift shares one deadline across every Jev call", () => {
  test.concurrent("a total stall ends at the deadline with every check failed open, and later checks are never sent", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const { runner, started } = runnerFrom((_, options) => {
      signals.push(options?.signal);
      return "hang";
    });
    const report = await run(runner, { concurrency: 1, jevDeadlineMs: 500 });
    expect(report.text.length).toBe(DOCS);
    expect(report.visual.length).toBe(SHOTS);
    for (const r of [...report.text, ...report.visual]) {
      expect([r.status, r.error, r.probability]).toEqual(["failed", reason(500), null]);
    }
    expect(report.summary.failedOpen).toBe(DOCS + SHOTS);
    expect(report.log.filter((l) => l.includes(`failed open (${reason(500)})`)).length).toBe(DOCS + SHOTS);
    expect(started()).toBe(2);
    expect(signals.every((s) => s?.aborted === true)).toBe(true);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain(`| Failed open | ${DOCS + SHOTS} |`);
    expect(markdown).toContain("### Failed open");
  });

  test.concurrent("checks that finished before the deadline keep their results", async () => {
    let text = 0;
    const { runner } = runnerFrom((_, options) => (options?.enableImages === true || text++ < 2 ? "answer" : "hang"));
    const report = await run(runner, { concurrency: 1, jevDeadlineMs: 2000 });
    expect(report.text.map((t) => [t.status, t.probability])).toEqual([["scored", 0.9], ["scored", 0.9], ["failed", null], ["failed", null]]);
    expect(report.visual.map((v) => v.status)).toEqual(["scored", "scored", "scored"]);
    expect([report.summary.flagged, report.summary.failedOpen]).toEqual([5, 2]);
  });

  test.concurrent("a box call cut off by the deadline keeps the screenshot scores and records the reason", async () => {
    const { runner } = runnerFrom((request) => (isBox(request) ? "hang" : "answer"));
    const report = await run(runner, { jevDeadlineMs: 2000 });
    expect(report.visual.map((v) => [v.status, v.probability])).toEqual([["scored", 0.9], ["scored", 0.9], ["scored", 0.9]]);
    for (const v of report.visual) expect(v.checks!.filter((c) => c.boxError === reason(2000)).length).toBeGreaterThan(0);
    expect(report.log.filter((l) => l.includes("box localization failed open")).length).toBe(SHOTS);
  });

  test.concurrent("an xray call cut off by the deadline keeps the doc score and records the reason", async () => {
    const scored = new Set<string>();
    const { runner } = runnerFrom((request, options) => {
      const doc = options?.enableImages === true ? null : (request.state as { doc_path: string }).doc_path;
      if (doc !== null && scored.has(doc)) return "hang";
      if (doc !== null) scored.add(doc);
      return "answer";
    });
    const report = await run(runner, { xray: true, jevDeadlineMs: 2000 });
    expect(report.text.map((t) => [t.status, t.probability])).toEqual(Array.from({ length: DOCS }, () => ["scored", 0.9]));
    for (const t of report.text) expect(t.xray).toMatchObject({ ok: false, error: expect.stringContaining(reason(2000)) });
    expect(report.log.filter((l) => l.startsWith("xray ") && l.includes(reason(2000))).length).toBe(DOCS);
  });

  test.concurrent("the SDK stops waiting on a 60 second Retry-After at the deadline", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests += 1;
        return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
      },
    });
    try {
      const live = createLiveJevRunner({ apiKey: "fake", baseURL: server.url.origin });
      const report = await run(live, { concurrency: 1, jevDeadlineMs: 2000 });
      expect([...report.text, ...report.visual].map((r) => r.error)).toEqual(Array.from({ length: DOCS + SHOTS }, () => reason(2000)));
      expect(requests).toBe(2);
    } finally {
      await server.stop(true);
    }
  });
});
