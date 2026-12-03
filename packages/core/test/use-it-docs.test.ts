import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** Docs that show callers a pinned GoodHunch uses line. */
const DOCS = ["README.md", "actions/README.md", "docs/index.html", "packages/docs-drift/README.md"];
const PLACEHOLDER = "0".repeat(40);

/** Every onlydole/goodhunch reference in a doc, with its ref and trailing comment. */
function references(path: string) {
  const text = read(path);
  return [...text.matchAll(/onlydole\/goodhunch((?:\/[\w.-]+)*)@(\S+)( # [^\n|`<]*)?/g)].map((m) => ({
    path,
    target: m[1] === "" ? "." : m[1]!.slice(1),
    ref: m[2]!,
    comment: (m[3] ?? "").trim(),
  }));
}

/** Everything a caller can pin, from the files on disk. */
function pinnable(): string[] {
  const actions = readdirSync(join(ROOT, "actions"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(ROOT, "actions", d.name, "action.yml")))
    .map((d) => `actions/${d.name}`);
  const workflows = readdirSync(join(ROOT, ".github", "workflows"))
    .filter((f) => /\.ya?ml$/.test(f) && /^on:\n(?:.*\n)*?  workflow_call:/m.test(read(`.github/workflows/${f}`)))
    .map((f) => `.github/workflows/${f}`);
  return [".", ...actions, ...workflows].sort();
}

describe("pinned GoodHunch uses lines in the docs", () => {
  const all = DOCS.flatMap(references);

  test("the docs pin GoodHunch somewhere", () => {
    expect(all.length).toBeGreaterThan(10);
  });

  test("every reference pins a full SHA with a version comment", () => {
    for (const r of all) {
      expect({ ...r, sha: /^[0-9a-f]{40}$/.test(r.ref) }).toEqual({ ...r, sha: true });
      expect(r.comment).toMatch(/^# v\d+\.\d+\.\d+\b/);
      if (r.ref === PLACEHOLDER) expect(r.comment).toContain("placeholder SHA");
    }
  });

  test("every reference names the same SHA and version, so one swap updates them all", () => {
    expect(new Set(all.map((r) => `${r.ref} ${r.comment}`)).size).toBe(1);
  });

  test("every reference points at something a caller can pin", () => {
    const targets = new Set(pinnable());
    for (const r of all) expect({ target: r.target, exists: targets.has(r.target) }).toEqual({ target: r.target, exists: true });
  });

  test("the README Use it section and the adoption guide list every pinnable target", () => {
    const readme = read("README.md");
    const section = readme.slice(readme.indexOf("## Use it"), readme.indexOf("\n## ", readme.indexOf("## Use it") + 1));
    const guide = read("actions/README.md");
    const block = guide.match(/```text\n([\s\S]*?)```/)![1]!;
    for (const text of [section, block]) {
      const listed = [...new Set([...text.matchAll(/onlydole\/goodhunch((?:\/[\w.-]+)*)@/g)].map((m) => (m[1] === "" ? "." : m[1]!.slice(1))))];
      expect(listed.sort()).toEqual(pinnable());
    }
  });

  test("the Pages note explains the placeholder only while the docs still use it", () => {
    const usesPlaceholder = all.some((r) => r.ref === PLACEHOLDER);
    expect(read("docs/index.html").includes("all-zero SHA is a placeholder")).toBe(usesPlaceholder);
  });
});
