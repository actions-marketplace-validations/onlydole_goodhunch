import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const GUIDE = readFileSync(join(ROOT, "actions", "README.md"), "utf8");
const SHOWCASE = readFileSync(join(ROOT, "docs", "index.html"), "utf8");

/** YAML blocks from the adoption guide, keyed by the file each "Save this as" line names. */
function guideSnippets(): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of GUIDE.matchAll(/```yaml\n([\s\S]*?)```/g)) {
    const file = [...GUIDE.slice(0, m.index).matchAll(/Save this as `([^`]+)`/g)].at(-1)?.[1];
    if (file === undefined) throw new Error("a YAML block in actions/README.md has no Save this as line before it");
    if (out.has(file)) throw new Error(`actions/README.md has two snippets for ${file}`);
    out.set(file, m[1]!.replace(/\n$/, ""));
  }
  return out;
}

const unescape = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Static snippets from the showcase, keyed by their data-adopt-file attribute. */
function showcaseSnippets(): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of SHOWCASE.matchAll(/<pre class="code-block" data-adopt-file="([^"]+)">([\s\S]*?)<\/pre>/g)) {
    out.set(m[1]!, unescape(m[2]!));
  }
  return out;
}

describe("docs/index.html shows the exact caller workflows from actions/README.md", () => {
  const guide = guideSnippets();
  const showcase = showcaseSnippets();

  test("both list the same four workflow files", () => {
    const files = [
      ".github/workflows/docs-drift-jev.yml",
      ".github/workflows/docs-drift.yml",
      ".github/workflows/sec-triage.yml",
      ".github/workflows/supply-chain.yml",
    ];
    expect([...guide.keys()].sort()).toEqual(files);
    expect([...showcase.keys()].sort()).toEqual(files);
  });

  test("every showcase snippet is byte-identical to the guide", () => {
    for (const [file, yaml] of guide) expect({ file, yaml: showcase.get(file) }).toEqual({ file, yaml });
  });

  test("the snippets grant each call job what its reusable workflow needs", () => {
    const docs = guide.get(".github/workflows/docs-drift-jev.yml")!;
    for (const line of ["actions: read", "checks: write", "contents: write", "pull-requests: write"]) expect(docs).toContain(`      ${line}`);
    expect(guide.get(".github/workflows/supply-chain.yml")).toContain("      pull-requests: write");
    expect(guide.get(".github/workflows/sec-triage.yml")).toContain("      issues: write");
    expect(guide.get(".github/workflows/sec-triage.yml")).toContain("github.event.label.name == 'security-report'");
    expect(guide.get(".github/workflows/supply-chain.yml")).toContain("concurrency:\n  group: supply-chain-");
    for (const yaml of guide.values()) expect(yaml).not.toContain("secrets: inherit");
  });

  test("the showcase has no script-rendered snippet left to drift", () => {
    expect(SHOWCASE).not.toContain("const ADOPT");
    expect(SHOWCASE).not.toContain("FULL_COMMIT_SHA");
  });
});
