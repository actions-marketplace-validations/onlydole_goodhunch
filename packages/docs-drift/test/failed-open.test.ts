import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JevRunner, JevRunnerOptions, Questions, SystemOneRequest } from "@goodhunch/core";
import { main } from "../src/cli.ts";
import { buildDocsDriftInlineFindings, buildDocsDriftStatus } from "../src/feedback.ts";
import { renderSvgOverlay } from "../src/overlay.ts";
import { runDocsDrift } from "../src/pipeline.ts";
import { formatReplay, loadFixtureCase, runReplay } from "../src/replay.ts";
import { renderAnnotations, renderCheckRun, renderMarkdown } from "../src/report.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { renderRichSummary } from "../src/summary.ts";
import { CASES } from "./helpers.ts";

type FailWhen = (request: SystemOneRequest<Questions>, options?: JevRunnerOptions) => boolean;

const always: FailWhen = () => true;
const textOnly: FailWhen = (_, options) => options?.enableImages !== true;
const imagesOnly: FailWhen = (_, options) => options?.enableImages === true;

/** The offline stub, except that every request `failWhen` picks gets no answer. */
function failing(failWhen: FailWhen): JevRunner {
  const stub = createDocsDriftStubRunner();
  return {
    evaluate: (request, options) =>
      failWhen(request, options)
        ? Promise.resolve({ ok: false, error: "simulated stall", status: undefined, latencyMs: 1 })
        : stub.evaluate(request, options),
  };
}

async function run(id: string, failWhen: FailWhen, freshBytes?: Uint8Array) {
  const fixture = loadFixtureCase(join(CASES, id));
  const report = await runDocsDrift({
    diff: fixture.diff,
    repo: fixture.repo,
    mode: "stub",
    runner: failing(failWhen),
    ...(fixture.fresh ? { freshCaptures: (p: string) => freshBytes ?? fixture.fresh!.readBytes(p) } : {}),
  });
  return { fixture, report, markdown: renderMarkdown(report), rich: renderRichSummary(report, { failOn: "flag" }) };
}

/** Every line that mentions `path` in either report, apart from the log lines under Failed open. */
function linesFor(path: string, ...reports: string[]): string[] {
  return reports.flatMap((r) => r.split("\n")).filter((l) => l.includes(path) && !l.includes("Jev check failed open ("));
}

describe("a check Jev never answered shows only as failed open", () => {
  test("every check failed", async () => {
    const { fixture, report, markdown, rich } = await run("lantern-settings-label", always);
    expect(report.summary).toMatchObject({ flagged: 0, uncertain: 0, clear: 0, failedOpen: 2 });
    expect(markdown).toContain("| Clear | 0 |");
    expect(markdown).toContain("| Failed open | 2 |");
    expect(markdown).toContain("- `docs/settings.md` FAILED OPEN · `simulated stall`");
    expect(markdown).toContain("- `docs/img/settings.png` in `docs/settings.md:5` FAILED OPEN · `simulated stall`");
    expect(markdown).not.toContain("<summary>Clear");
    expect(rich).toContain("| 1 | `docs/settings.md` | Jev failed open, not scored | n/a | **FAILED OPEN** |");
    expect(rich).toContain("scored 0 candidate docs and 0 changed screenshots");
    for (const text of [markdown, rich]) expect(text).not.toContain("CLEAR");

    const svg = renderSvgOverlay(fixture.fresh!.readBytes("docs/img/settings.png")!, report.visual[0]!);
    expect(svg).toContain("docs/img/settings.png  FAILED OPEN</text>");
  });

  test("failures stay advisory in the check run, status, annotations, and inline review", async () => {
    const { fixture, report } = await run("lantern-settings-label", always);
    expect(report.text[0]!.decision.band).toBe("clear");
    expect(renderCheckRun(report).conclusion).toBe("neutral");
    expect(renderCheckRun(report).output.annotations).toEqual([]);
    expect(renderAnnotations(report)).toEqual([]);
    expect(buildDocsDriftStatus(report, "flag")).toEqual({ state: "success", description: "Advisory · 2 failed open · see details" });
    expect(buildDocsDriftInlineFindings(report, fixture.diff).comments).toEqual([]);
  });

  test("a failed doc next to a really clear one", async () => {
    const { report, markdown, rich } = await run("beacon-port-default", (request) => JSON.stringify(request.state).includes("README.md"));
    expect(report.text.map((t) => [t.doc, t.status])).toEqual([
      ["README.md", "failed"],
      ["docs/metrics.md", "scored"],
    ]);
    expect(report.summary).toMatchObject({ clear: 1, failedOpen: 1 });
    const clearList = /<details><summary>Clear \(1\)<\/summary>([\s\S]*?)<\/details>/.exec(markdown)![1]!;
    expect(clearList).toContain("`docs/metrics.md` CLEAR p ");
    expect(clearList).not.toContain("README.md");
    expect(linesFor("README.md", markdown, rich)).toHaveLength(3);
    for (const line of linesFor("README.md", markdown, rich)) expect(line).toContain("FAILED OPEN");
    // The failed doc sorts ahead of the clear one.
    const details = rich.slice(rich.indexOf("Text drift ·"));
    expect(details.indexOf("README.md")).toBeLessThan(details.indexOf("docs/metrics.md"));
  });

  test("only the text checks failed", async () => {
    const { report, markdown, rich } = await run("lantern-settings-label", textOnly);
    expect(report.summary).toMatchObject({ flagged: 1, clear: 0, failedOpen: 1 });
    expect(markdown).toContain("- `docs/settings.md` FAILED OPEN");
    expect(markdown).toContain("- [ ] `docs/img/settings.png` in `docs/settings.md:5` FLAG p ");
    expect(rich).toContain("| `docs/settings.md` | Jev failed open |  | n/a | **FAILED OPEN** |");
  });

  test("only the screenshot checks failed", async () => {
    const { report, markdown, rich } = await run("lantern-settings-label", imagesOnly);
    expect(report.summary).toMatchObject({ flagged: 1, clear: 0, failedOpen: 1 });
    expect(markdown).toContain("- [ ] `docs/settings.md` FLAG p ");
    expect(markdown).toContain("`docs/settings.md:5` FAILED OPEN");
    expect(rich).toContain("Jev failed open, not scored | **FAILED OPEN** |");
    expect(rich).toContain("<code>docs/img/settings.png</code></b> · FAILED OPEN</summary>");
  });

  test("no check failed", async () => {
    const { report, markdown, rich } = await run("beacon-port-default", () => false);
    expect(report.summary).toMatchObject({ flagged: 1, clear: 1, failedOpen: 0 });
    expect(markdown).toContain("<details><summary>Clear (1)</summary>");
    for (const text of [markdown, rich]) expect(text).not.toContain("FAILED OPEN");
  });

  test("unchanged and invalid screenshots keep their labels when Jev is down", async () => {
    const unchanged = await run("lantern-capture-noise", always);
    expect(unchanged.report.visual.map((v) => v.status)).toEqual(["unchanged"]);
    expect(unchanged.report.summary).toMatchObject({ clear: 1, failedOpen: 0 });
    expect(unchanged.markdown).toMatch(/^- `[^`]+` in `[^`]+` CLEAR · /m);

    const invalid = await run("lantern-settings-label", always, new Uint8Array([0, 1, 2, 3]));
    expect(invalid.report.visual.map((v) => v.status)).toEqual(["invalid-image"]);
    expect(invalid.report.summary).toMatchObject({ uncertain: 1, clear: 0, failedOpen: 1 });
    expect(invalid.markdown).toContain("REVIEW · invalid-image · ");
  });
});

describe("replay leaves failed checks out of its scores", () => {
  const settings = loadFixtureCase(join(CASES, "lantern-settings-label"));
  const noise = loadFixtureCase(join(CASES, "lantern-capture-noise"));

  test("rates read n/a when every sample failed", async () => {
    const result = await runReplay([settings], { runner: failing(always), mode: "stub" });
    for (const domain of [result.text, result.visual]) {
      expect(domain.metrics).toMatchObject({ total: 0, clearedCount: 0, missedPositivesInClear: 0 });
    }
    const out = formatReplay(result);
    expect(out).toContain(
      "text    n   0  clear 0  review 0  flag 0  flag precision n/a  recall outside clear n/a  missed in clear 0  brier n/a  failed open 1\n",
    );
    expect(out).toContain("  text   unscored  p n/a   drift  failed-open   lantern-settings-label  docs/settings.md");
  });

  test("an unchanged screenshot still counts as clear next to a failed one", async () => {
    const result = await runReplay([settings, noise], { runner: failing(always), mode: "stub" });
    expect(result.visual.metrics).toMatchObject({ total: 1, clearedCount: 1, missedPositivesInClear: 0 });
    expect(formatReplay(result)).toMatch(/^visual {2}n {3}1 {2}clear 1 .* recall outside clear n\/a .* failed open 1$/m);
  });

  test("the scores don't mention failures when there are none", async () => {
    const out = formatReplay(await runReplay([settings, noise], { runner: failing(() => false), mode: "stub" }));
    expect(out).toMatch(/^text .* brier \d\.\d{3}$/m);
    expect(out).not.toContain("unscored");
  });
});

describe("cli against a local server that rejects every request", () => {
  const saved = { key: process.env.TYPESAFE_API_KEY, url: process.env.TYPESAFE_BASE_URL };
  const write = { out: process.stdout.write, err: process.stderr.write };
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let stdout = "";

  beforeAll(() => {
    server = Bun.serve({ port: 0, fetch: () => Response.json({ error: "rejected" }, { status: 400 }) });
    dir = mkdtempSync(join(tmpdir(), "docs-drift-failed-open-"));
    process.env.TYPESAFE_API_KEY = "local-test";
    process.env.TYPESAFE_BASE_URL = server.url.origin;
    process.stdout.write = ((chunk: string) => ((stdout += chunk), true)) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
  });
  afterAll(() => {
    process.stdout.write = write.out;
    process.stderr.write = write.err;
    for (const [name, value] of [["TYPESAFE_API_KEY", saved.key], ["TYPESAFE_BASE_URL", saved.url]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("check still exits 0 with --fail-on flag", async () => {
    const c = join(CASES, "lantern-settings-label");
    const json = join(dir, "report.json");
    const args = ["check", "--repo", join(c, "repo"), "--diff", join(c, "pr.diff"), "--fresh", join(c, "fresh"), "--json", json, "--fail-on", "flag"];
    expect(await main(args)).toBe(0);
    expect(existsSync(json)).toBe(true);
    expect(JSON.parse(readFileSync(json, "utf8")).summary).toMatchObject({ clear: 0, failedOpen: 2 });
  });

  test("smoke prints failed open instead of a clear band", async () => {
    stdout = "";
    expect(await main(["smoke"])).toBe(1);
    expect(stdout).toContain("text   band failed open  p n/a");
    expect(stdout).toContain("visual band failed open  p n/a");
    expect(stdout).toContain("box   : failed (not sent, the visual check failed open)");
    expect(stdout).not.toContain("clear");
  });
});
