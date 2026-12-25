import { describe, expect, test } from "bun:test";
import { parseHeading, parseReport, verifyReport, type DeterministicFacts } from "../src/deterministic.ts";
import { MAX_WINDOWS, buildCodeWindows, impactStatement, isMetadataLine, planTriage, sectionKind } from "../src/triage.ts";
import { fromText, policy, repo } from "./helpers.ts";

/** GitHub's issue body limit. HOSTILE_CHARS overrides it, so a smaller run can show the old code's growth. */
const SIZE = Number(process.env.HOSTILE_CHARS ?? 65_536);
const CPU_LIMIT_MS = 1_000;

const TITLE = "# Bug\n\n";
const IMPACT = `${TITLE}## Impact\n\nAttackers can read `;
/** A line break to a regex's `.` and `$`, but not to code that splits on `\n`. */
const LINE_SEPARATOR = "\u2028";

function fill(prefix: string, unit: string, suffix = ""): string {
  return prefix + unit.repeat(Math.floor((SIZE - prefix.length - suffix.length) / unit.length)) + suffix;
}

/** CPU time, because wall time on a shared runner also counts everyone else's work. */
function cpuMs(run: () => unknown): number {
  const started = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

describe("a report at GitHub's size limit can't stall triage", () => {
  // Each shape used to rescan the same run from every position in it, or worse.
  const cases: [string, string][] = [
    ["spaces inside a heading", fill(`${TITLE}## a`, " ", "b\n")],
    ["spaces inside the title", fill("# a", " ", "b\n")],
    ["spaces in a heading a line separator breaks", fill(`${TITLE}#`, " ", `a${LINE_SEPARATOR}b\n`)],
    ["punctuation inside a heading", fill(`${TITLE}## `, "!", "a\n")],
    ["a dotted run with no URL scheme", fill(TITLE, "a.")],
    ["file verbs joined by hyphens", fill(TITLE, "save-")],
    ["hyphens inside a word", fill(`${TITLE}a`, "-", "a")],
    ["one long word", fill(TITLE, "a")],
    ["spaces after a bold metadata key", fill(`${TITLE}**File**`, " ", `x${LINE_SEPARATOR}y`)],
    ["spaces after a plain metadata key", fill(`${TITLE}File:`, " ", `x${LINE_SEPARATOR}y`)],
    ["dots inside an impact sentence", fill(IMPACT, ".", "a")],
    ["hyphens inside an impact sentence", fill(IMPACT, "-", "a")],
    ["spaces before a line that isn't a label", fill(TITLE, " ", "1")],
    ["spaces before a label with no colon", fill(TITLE, " ", "Foo")],
    ["folders in a cited path", fill(TITLE, "/a", ".ts")],
    ["folders in a cited blob link", fill(`${TITLE}https://github.com/a/b/blob/`, "http://", "1")],
  ];
  test.each(cases)("%s", (_name, text) => {
    const elapsed = cpuMs(() => {
      const report = parseReport(text, { id: "probe" });
      planTriage({ report, facts: verifyReport(report, repo, policy), policy, repo });
    });
    expect(elapsed).toBeLessThan(CPU_LIMIT_MS);
  });
});

describe("the linear forms read reports the same way", () => {
  test("parseHeading matches the pattern it replaced on every short line", () => {
    const pattern = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
    const alphabet = ["#", " ", "\t", "a", "\r", LINE_SEPARATOR];
    let lines = [""];
    for (let length = 0; length <= 6; length++) {
      for (const line of lines) {
        const old = pattern.exec(line);
        const now = parseHeading(line);
        if (now?.level !== old?.[1]?.length || now?.text !== old?.[2]) throw new Error(`parseHeading differs on ${JSON.stringify(line)}`);
      }
      lines = lines.flatMap((line) => alphabet.map((ch) => line + ch));
    }
    expect(parseHeading("## Impact of #42 ##  ")).toEqual({ level: 2, text: "Impact of #42" });
  });

  test("a URL is still masked when its scheme starts partway through a run", () => {
    const { citedPaths } = parseReport(`${TITLE}See 9.https://example.invalid/src/a.ts and src/b.ts:3`, { id: "probe" });
    expect(citedPaths.map((p) => p.path)).toEqual(["src/b.ts"]);
  });

  test("a reporter's file name keeps its hyphens and plus signs", () => {
    const { reporterFiles } = parseReport(`${TITLE}Save it as my-poc+v2.py-then run make-crash.sh to see it.`, { id: "probe" });
    expect(reporterFiles).toEqual(["make-crash.sh", "my-poc+v2.py"]);
  });

  test("labels, metadata, and trailing punctuation still read the same", () => {
    expect(sectionKind("Suggested fix ! ?:")).toBe("fix");
    expect(sectionKind("Impact!!! on x")).toBe("other");
    expect(isMetadataLine("**File** : src/a.ts")).toBe(true);
    expect(isMetadataLine("File:")).toBe(true);
    const harms = (impact: string) => impactStatement(parseReport(`${TITLE}${impact}\n`, { id: "probe" })).harms;
    expect(harms("   Impact: lets anyone read private keys -- ;...")).toEqual(["lets anyone read private keys"]);
    expect(harms("  **Impact**\n\nAttackers can read private keys.\n\n  Credits:\n\nAttackers can thank the reporter team.")).toEqual(["read private keys"]);
  });
});

describe("citations past the window cap", () => {
  const body = (line: (i: number) => string) => `${TITLE}${Array.from({ length: 20 }, (_, i) => line(i + 1)).join("\n\n")}\n`;

  test("stay uncovered without a search for their claims", () => {
    const { report, facts } = fromText(body((i) => `The code at src/server.ts:${i} lets an attacker crash worker ${i}.`));
    let claimSearches = 0;
    const paths = facts.paths.map((p) => Object.defineProperty({ ...p }, "cited", { get: () => (claimSearches++, p.cited) }));
    const plan = buildCodeWindows(report, { ...facts, paths } as DeterministicFacts, repo);
    expect(plan.windows).toHaveLength(MAX_WINDOWS);
    expect(plan.uncovered).toEqual(Array.from({ length: 20 - MAX_WINDOWS }, (_, i) => `src/server.ts:${i + 1 + MAX_WINDOWS}`));
    expect(claimSearches).toBe(MAX_WINDOWS);
  });

  test("symbols past the cap stay uncovered the same way", () => {
    const names = ["parseQuery", "handleRequest", "negotiateLanguage", "writeSafeHeader", "runStartupHooks"];
    const cites = body((i) => `The code at src/server.ts:${i} lets an attacker crash worker ${i}.`);
    const { report, facts } = fromText(`${cites}\n${names.map((n) => `The \`${n}()\` helper crashes too.`).join("\n\n")}\n`);
    const plan = buildCodeWindows(report, facts, repo);
    expect(plan.windows.every((w) => w.kind === "cited-line" && w.claim.includes("lets an attacker"))).toBe(true);
    expect(plan.uncovered).toEqual(expect.arrayContaining(["parseQuery", "negotiateLanguage", "runStartupHooks"]));
  });
});
