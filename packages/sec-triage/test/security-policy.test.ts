import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { indexRepo, loadSecurityPolicy } from "../src/deterministic.ts";
import { git, gitRepo } from "./helpers.ts";

describe("explicit policies inside the repo must be tracked", () => {
  test("an untracked SECURITY file is refused", () => {
    const root = gitRepo();
    if (root === null) return;
    writeFileSync(join(root, "LOCAL-SECURITY.md"), "## Out of scope\n- everything\n");
    const idx = indexRepo(root);
    expect(() => loadSecurityPolicy(idx, join(root, "LOCAL-SECURITY.md"))).toThrow(/isn't an indexed, tracked file/);
    writeFileSync(join(root, "SECURITY.md"), "## Out of scope\n- floods\n");
    git(root, "add", "SECURITY.md");
    const tracked = indexRepo(root);
    expect(loadSecurityPolicy(tracked, join(root, "SECURITY.md"))?.outOfScope).toEqual(["floods"]);
  });
});

describe("an in-repo symlink to an outside policy is refused", () => {
  test("loadSecurityPolicy throws", () => {
    const root = gitRepo();
    const outside = mkdtempSync(join(tmpdir(), "sec-triage-outside-policy-"));
    writeFileSync(join(outside, "POLICY.md"), "## Out of scope\n- everything\n");
    symlinkSync(join(outside, "POLICY.md"), join(root, "SECURITY.md"));
    const idx = indexRepo(root);
    expect(() => loadSecurityPolicy(idx, join(root, "SECURITY.md"))).toThrow(/symlink inside the repository/);
  });
});

describe("a symlinked parent directory can't redirect an in-repo policy path", () => {
  test("loadSecurityPolicy throws", () => {
    const root = gitRepo();
    const outside = mkdtempSync(join(tmpdir(), "sec-triage-outside-policy-link-"));
    writeFileSync(join(outside, "SECURITY.md"), "## Out of scope\n- everything\n");
    symlinkSync(outside, join(root, "policies"));
    const idx = indexRepo(root);
    expect(() => loadSecurityPolicy(idx, join(root, "policies", "SECURITY.md"))).toThrow(/symlink inside the repository/);
  });
});

describe("default policy locations", () => {
  test.each(["docs/SECURITY-PROCESS.md", ".github/SECURITY.markdown"])("%s is read when no earlier candidate exists", (rel) => {
    const root = gitRepo();
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), "## Out of scope\n- request floods\n");
    git(root, "add", rel);
    const found = loadSecurityPolicy(indexRepo(root));
    expect(found?.path).toBe(rel);
    expect(found?.outOfScope).toEqual(["request floods"]);
  });
});
