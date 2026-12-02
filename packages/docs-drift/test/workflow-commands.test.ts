import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLogLine, main } from "../src/cli.ts";
import { neutralizeWorkflowCommands } from "../src/report.ts";

async function captured(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
  try {
    return { code: await main(argv), stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

const SKIPPED = "docs/##[warning]guide.html";
const DOC = "docs/guide.md";
const IMAGE = "img/##[error]gone::x.png";

/** A repo with a skipped doc and a broken image link whose names carry both command markers. */
function hostileRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "docs-drift-commands-"));
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, SKIPPED), new Uint8Array([35, 0, 1]));
  writeFileSync(join(dir, DOC), `# Guide\n\n![shot](${IMAGE})\n`);
  writeFileSync(
    join(dir, "pr.diff"),
    [`diff --git a/${DOC} b/${DOC}`, "new file mode 100644", "--- /dev/null", `+++ b/${DOC}`, "@@ -0,0 +1,3 @@", "+# Guide", "+", `+![shot](${IMAGE})`, ""].join("\n"),
  );
  return dir;
}

/** No `##[` anywhere, and no `::` anywhere unless the line is one of our own annotation commands. */
function expectNeutral(text: string, annotations = false) {
  for (const line of text.split("\n")) {
    expect(line).not.toContain("##[");
    const body = annotations && /^::(?:error|warning|notice) /.test(line) ? line.slice(line.indexOf("::", 2) + 2) : line;
    if (!annotations) expect(body).not.toContain("::");
  }
}

describe("repo-controlled text never passes a workflow command marker", () => {
  test("the log sink breaks ##[ and :: anywhere on the line", () => {
    const line = formatLogLine(`doc ${JSON.stringify(SKIPPED)} skipped (symlink) a::b ###[x] :::`);
    expect(line).toBe('docs-drift: doc "docs/%23#[warning]guide.html" skipped (symlink) a%3A:b #%23#[x] %3A%3A:\n');
    expectNeutral(line);
  });

  test("neutralizing keeps every other character", () => {
    expect(neutralizeWorkflowCommands("# Heading\n## [link](x) a:b #[x]")).toBe("# Heading\n## [link](x) a:b #[x]");
  });

  test("stage 1 logs and the stdout report carry no marker", async () => {
    const dir = hostileRepo();
    try {
      const run = await captured(["check", "--deterministic-only", "--repo", dir, "--diff", join(dir, "pr.diff")]);
      expect(run.code).toBe(0);
      expect(run.stderr).toContain("skipped (unreadable)");
      expect(run.stdout).toContain("gone");
      expectNeutral(run.stderr);
      expectNeutral(run.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("annotations carry no legacy marker in the file or the message", async () => {
    const dir = hostileRepo();
    try {
      const run = await captured(["check", "--deterministic-only", "--repo", dir, "--diff", join(dir, "pr.diff"), "--annotations", "--json", join(dir, "r.json")]);
      expect(run.code).toBe(0);
      const lines = run.stdout.split("\n").filter((l) => l !== "");
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).toMatch(/^::(?:error|warning|notice) file=/);
      expectNeutral(run.stdout, true);
      expectNeutral(run.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
