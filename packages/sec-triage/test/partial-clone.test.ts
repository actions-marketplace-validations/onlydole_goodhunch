import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { indexRepo, parseReport, verifyReport } from "../src/deterministic.ts";
import { triageReport } from "../src/triage.ts";
import { answering, git, gitRepo } from "./helpers.ts";

const box = mkdtempSync(join(tmpdir(), "sec-triage-partial-"));
const trace = join(box, "trace.json");
const contacts = join(box, "contacts.log");
const realGit = Bun.which("git") ?? "git";
const saved = { PATH: process.env.PATH, GIT_TRACE2_EVENT: process.env.GIT_TRACE2_EVENT };

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const origin = gitRepo();
writeFileSync(join(origin, "src", "keep.ts"), "export function keep() {}\n");
git(origin, "add", "src/keep.ts");
git(origin, "commit", "-q", "-m", "one");
writeFileSync(join(origin, "src", "app.ts"), "export function handle() {}\nexport function second() {}\n");
git(origin, "commit", "-q", "-a", "-m", "two");
git(origin, "config", "uploadpack.allowFilter", "true");
git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
const head = git(origin, "rev-parse", "HEAD").stdout.trim();
const old = git(origin, "rev-parse", "HEAD~1").stdout.trim();
const madeUp = Array.from({ length: 8 }, (_, i) => `deadbeef${String(i).padStart(32, "0")}`);

const dropped = script(join(box, "dropped.sh"), `echo contact >> '${contacts}'\nexit 1`);

function clone(name: string, ...options: string[]): string {
  const root = join(box, name);
  const made = git(box, "clone", "-q", ...options, `file://${origin}`, root);
  if (made.status !== 0) throw new Error(`git clone failed in test fixture: ${made.stderr}`);
  git(root, "config", "remote.origin.url", "https://github.com/acme/app.git");
  git(root, "config", `url.file://${origin}.insteadOf`, "https://github.com/acme/app.git");
  git(root, "config", "remote.origin.uploadpack", dropped);
  return root;
}

const clones = {
  full: clone("full"),
  shallow: clone("shallow", "--depth=1"),
  blobless: clone("blobless", "--filter=blob:none"),
  treeless: clone("treeless", "--filter=tree:0"),
};

const link = (sha: string, file = "app.ts", line = 1) => `https://github.com/acme/app/blob/${sha}/src/${file}#L${line}`;
const statuses = (root: string, urls: readonly string[], gitTimeoutMs?: number) =>
  verifyReport(
    parseReport(`# Bug\n\n${urls.map((u) => `See ${u} for the code.`).join("\n\n")}`, { id: "p" }),
    indexRepo(root, gitTimeoutMs === undefined ? {} : { gitTimeoutMs }),
    null,
  ).paths.map((p) => p.status);
const childProcesses = () => readFileSync(trace, "utf8").split("\n").filter((l) => l.includes('"event":"child_start"'));
const remoteContacts = () => (existsSync(contacts) ? readFileSync(contacts, "utf8").split("\n").length - 1 : 0);

beforeEach(() => {
  process.env.PATH = saved.PATH;
  process.env.GIT_TRACE2_EVENT = trace;
  rmSync(contacts, { force: true });
  writeFileSync(trace, "");
});

afterAll(() => {
  process.env.PATH = saved.PATH;
  if (saved.GIT_TRACE2_EVENT === undefined) delete process.env.GIT_TRACE2_EVENT;
  else process.env.GIT_TRACE2_EVENT = saved.GIT_TRACE2_EVENT;
  rmSync(box, { recursive: true, force: true });
  rmSync(origin, { recursive: true, force: true });
});

function putFirstOnPath(name: string, body: string): void {
  const bin = join(box, name);
  mkdirSync(bin, { recursive: true });
  script(join(bin, "git"), body);
  process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ""}`;
}

describe("a commit a report links never makes Git fetch", () => {
  test("the fixture's partial clones do fetch an unknown commit without the guard", () => {
    git(clones.blobless, "rev-parse", "--verify", "--quiet", `${madeUp[0]}^{commit}`);
    expect(remoteContacts()).toBeGreaterThan(0);
    expect(childProcesses().length).toBeGreaterThan(0);
  });

  for (const [name, root] of Object.entries(clones)) {
    test(`made-up commits in a ${name} clone stay unresolved and start no process`, () => {
      expect(statuses(root, madeUp.map((sha, i) => link(sha, "app.ts", i + 1)))).toEqual(madeUp.map(() => "unresolved"));
      expect(readFileSync(trace, "utf8")).toContain("rev-parse");
      expect(childProcesses()).toEqual([]);
      expect(remoteContacts()).toBe(0);
    });
  }

  test("links verify from local objects alone", () => {
    const urls = [link(head), link(old, "keep.ts"), link(old, "app.ts", 2)];
    expect(statuses(clones.full, urls)).toEqual(["found", "found", "unresolved"]);
    expect(statuses(clones.blobless, urls)).toEqual(["found", "found", "unresolved"]);
    expect(statuses(clones.treeless, urls)).toEqual(["found", "unresolved", "unresolved"]);
    expect(statuses(clones.shallow, urls)).toEqual(["found", "unresolved", "unresolved"]);
    expect(childProcesses()).toEqual([]);
  });

  test("a Git that ignores GIT_NO_LAZY_FETCH still never contacts the remote", () => {
    putFirstOnPath("old-git", `unset GIT_NO_LAZY_FETCH\nexec '${realGit}' "$@"`);
    expect(statuses(clones.blobless, [link(madeUp[0]!), link(head, "app.ts", 2)])).toEqual(["unresolved", "found"]);
    expect(childProcesses().length).toBeGreaterThan(0);
    expect(remoteContacts()).toBe(0);
  });

  test("a lookup that hangs is stopped and leaves the link unresolved", () => {
    putFirstOnPath("hung-git", `case "$*" in *--verify*) exec sleep 60 ;; esac\nexec '${realGit}' "$@"`);
    expect(statuses(clones.full, [link(head)], 100)).toEqual(["unresolved"]);
  });

  test("a commit the clone lacks keeps an otherwise supported report off the fast track", async () => {
    const text = (sha: string) =>
      `# Crash in handle\n\nThe \`handle()\` function in ${link(sha, "keep.ts")} lets an attacker crash the server.\n\n## Steps\n\n\`\`\`sh\ncurl http://localhost:8080/\n\`\`\``;
    const lane = async (sha: string) => {
      const repo = indexRepo(clones.treeless);
      const report = parseReport(text(sha), { id: "p" });
      const facts = verifyReport(report, repo, null);
      return triageReport({ report, facts, policy: null, repo }, { runner: answering(), mode: "stub" });
    };
    expect((await lane(head)).lane).toBe("fast-track-maintainer");
    const missing = await lane(old);
    expect(missing.lane).toBe("escalate-deep-review");
    expect(missing.reasons.map((r) => r.code)).toContain("fast-track-needs-verified-citations");
  });
});
