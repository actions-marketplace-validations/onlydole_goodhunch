import { describe, expect, test } from "bun:test";
import { main as commentCli } from "../src/comment-cli.ts";
import { marker, StickyCommentError, upsertStickyComment, type GhExec } from "../src/index.ts";

interface FakeComment {
  id: number;
  body: string;
  user: { login: string };
}

/** An in-memory issue thread that answers the gh calls the module makes, and records every call. */
function fakeGh(initial: FakeComment[], options: { failOn?: string; tokenLogin?: string } = {}) {
  const comments = initial.map((c) => ({ ...c }));
  const calls: { args: string[]; input?: string }[] = [];
  let nextId = 900;
  const gh: GhExec = async (args, opts = {}) => {
    calls.push({ args: [...args], ...(opts.input !== undefined ? { input: opts.input } : {}) });
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (options.failOn !== undefined && args.join(" ").includes(options.failOn)) return { code: 1, stdout: "", stderr: "HTTP 403" };
    if (args[0] === "api" && args[1] === "user") return ok(`${options.tokenLogin ?? "maintainer"}\n`);
    if (args[0] === "api" && args[1] === "--paginate") {
      return ok(JSON.stringify([comments.slice(0, 2), comments.slice(2)]));
    }
    if (args[0] === "api" && args[1] === "--method") {
      const method = args[2];
      const path = args[3]!;
      if (method === "POST") {
        const body = (JSON.parse(opts.input!) as { body: string }).body;
        const c = { id: nextId++, body, user: { login: "github-actions[bot]" } };
        comments.push(c);
        return ok(JSON.stringify({ id: c.id }));
      }
      const id = Number(path.split("/").pop());
      const c = comments.find((x) => x.id === id);
      if (c === undefined) return { code: 1, stdout: "", stderr: "404" };
      if (method === "PATCH") c.body = (JSON.parse(opts.input!) as { body: string }).body;
      if (method === "DELETE") comments.splice(comments.indexOf(c), 1);
      return ok("{}");
    }
    if (args[0] === "pr" && args[1] === "comment") {
      // gh uploads each attached file and rewrites its reference to the asset URL.
      let body = opts.input!;
      for (let i = args.indexOf("--attach"); i >= 0; i = args.indexOf("--attach", i + 1)) {
        const path = args[i + 1]!.split("#")[0]!;
        body = body.replace(`](${path})`, `](https://github.com/user-attachments/assets/${nextId}-${i})`);
      }
      const c = { id: nextId++, body, user: { login: options.tokenLogin ?? "maintainer" } };
      comments.push(c);
      return ok(`https://github.com/o/r/pull/7#issuecomment-${c.id}\n`);
    }
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  return { gh, calls, comments };
}

const head = (sha: string) => marker("supply-chain", { pr: "o/r#7", head: sha });
const bodyFor = (sha: string, text: string) => `${head(sha)}\n\n${text}\n`;

describe("sticky comment", () => {
  test("creates one comment when none exists", async () => {
    const f = fakeGh([{ id: 1, body: "LGTM", user: { login: "someone" } }]);
    const out = await upsertStickyComment({ gh: f.gh, tool: "supply-chain", repo: "o/r", number: 7, body: bodyFor("aaa1111", "first"), author: "github-actions[bot]" });
    expect(out).toEqual({ action: "created", id: 900 });
    expect(f.comments).toHaveLength(2);
    expect(f.calls[0]!.args).toEqual(["api", "--paginate", "--slurp", "repos/o/r/issues/7/comments?per_page=100"]);
  });

  test("edits its own comment in place when the head changes, and leaves the rest alone", async () => {
    const f = fakeGh([
      { id: 1, body: bodyFor("aaa1111", "spoofed by a person"), user: { login: "mallory" } },
      { id: 2, body: "unrelated bot note", user: { login: "github-actions[bot]" } },
      { id: 3, body: bodyFor("aaa1111", "old"), user: { login: "github-actions[bot]" } },
      { id: 4, body: marker("supply-chain", { pr: "o/r#70", head: "aaa1111" }), user: { login: "github-actions[bot]" } },
    ]);
    const out = await upsertStickyComment({ gh: f.gh, tool: "supply-chain", repo: "o/r", number: 7, body: bodyFor("bbb2222", "new"), author: "github-actions[bot]" });
    expect(out).toEqual({ action: "updated", id: 3 });
    expect(f.comments.find((c) => c.id === 3)!.body).toContain("new");
    expect(f.comments.find((c) => c.id === 1)!.body).toContain("spoofed");
    expect(f.comments.find((c) => c.id === 2)!.body).toBe("unrelated bot note");
    expect(f.comments.find((c) => c.id === 4)!.body).toContain("o/r#70");
    const writes = f.calls.filter((c) => c.args[1] === "--method");
    expect(writes.map((c) => c.args.slice(2, 4))).toEqual([["PATCH", "repos/o/r/issues/comments/3"]]);
  });

  test("skips the write when the body is the same", async () => {
    const f = fakeGh([{ id: 3, body: bodyFor("aaa1111", "same"), user: { login: "github-actions[bot]" } }]);
    const out = await upsertStickyComment({ gh: f.gh, tool: "supply-chain", repo: "o/r", number: 7, body: bodyFor("aaa1111", "same"), author: "github-actions[bot]" });
    expect(out).toEqual({ action: "unchanged", id: 3 });
    expect(f.calls).toHaveLength(1);
  });

  test("refuses sec-triage, a body without its marker, and bad inputs", async () => {
    const f = fakeGh([]);
    const base = { gh: f.gh, repo: "o/r", number: 7, author: "github-actions[bot]" };
    await expect(upsertStickyComment({ ...base, tool: "sec-triage" as never, body: bodyFor("a", "x") })).rejects.toThrow("never posts a public comment");
    await expect(upsertStickyComment({ ...base, tool: "supply-chain", body: "no marker" })).rejects.toThrow(StickyCommentError);
    await expect(upsertStickyComment({ ...base, tool: "docs-drift", body: bodyFor("a", "x") })).rejects.toThrow("must start with");
    await expect(upsertStickyComment({ ...base, tool: "supply-chain", repo: "o/r; rm", body: bodyFor("a", "x") })).rejects.toThrow("owner/name");
    await expect(upsertStickyComment({ ...base, tool: "supply-chain", number: 0, body: bodyFor("a", "x") })).rejects.toThrow("positive");
    expect(f.calls).toHaveLength(0);
  });

  test("surfaces a gh failure instead of guessing", async () => {
    const f = fakeGh([], { failOn: "--paginate" });
    await expect(upsertStickyComment({ gh: f.gh, tool: "supply-chain", repo: "o/r", number: 7, body: bodyFor("a", "x"), author: "github-actions[bot]" })).rejects.toThrow("exited 1");
  });

  test("truncates a body over the comment limit", async () => {
    const f = fakeGh([]);
    await upsertStickyComment({ gh: f.gh, tool: "supply-chain", repo: "o/r", number: 7, body: bodyFor("a", "x\n".repeat(70_000)), author: "github-actions[bot]" });
    expect(f.comments[0]!.body.length).toBeLessThanOrEqual(65_535);
    expect(f.comments[0]!.body).toContain("Comment truncated.");
  });

  describe("attach mode", () => {
    const files: Record<string, Uint8Array> = { "a.png": new Uint8Array([1]), "b.png": new Uint8Array([2]) };
    const readFile = async (p: string) => files[p]!;
    const attachments = [
      { path: "a.png", alt: "first" },
      { path: "b.png", alt: "second" },
    ];
    const attachBody = (sha: string, words: string) => `${head(sha)}\n\n![first](a.png)\n\n![second](b.png)\n\n${words}\n`;

    test("creates with gh pr comment --attach and records the files' digest in the marker", async () => {
      const f = fakeGh([], { tokenLogin: "maintainer" });
      const out = await upsertStickyComment({ gh: f.gh, tool: "supply-chain", repo: "o/r", number: 7, body: attachBody("aaa1111", "one"), author: "maintainer", attachments, readFile });
      expect(out.action).toBe("created");
      const call = f.calls.find((c) => c.args[0] === "pr")!;
      expect(call.args).toEqual(["pr", "comment", "7", "--repo", "o/r", "--body-file", "-", "--attach", "a.png#first", "--attach", "b.png#second"]);
      expect(f.comments[0]!.body).toMatch(/^<!-- goodhunch:supply-chain:v1 pr=o\/r#7 head=aaa1111 attach=[0-9a-f]{16} -->/);
      expect(f.comments[0]!.body).toContain("user-attachments/assets");
    });

    test("edits in place and reuses the uploaded URLs when the files are the same", async () => {
      const f = fakeGh([], { tokenLogin: "maintainer" });
      const opts = { gh: f.gh, tool: "supply-chain" as const, repo: "o/r", number: 7, author: "maintainer", attachments, readFile };
      await upsertStickyComment({ ...opts, body: attachBody("aaa1111", "one") });
      const urls = f.comments[0]!.body.match(/https:\/\/github\.com\/user-attachments\/assets\/[\w-]+/g);
      const out = await upsertStickyComment({ ...opts, body: attachBody("bbb2222", "two") });
      expect(out).toEqual({ action: "updated", id: 900 });
      expect(f.comments).toHaveLength(1);
      expect(f.comments[0]!.body).toContain("two");
      expect(f.comments[0]!.body.match(/https:\/\/github\.com\/user-attachments\/assets\/[\w-]+/g)).toEqual(urls);
    });

    test("replaces only its own comment when the files change", async () => {
      const f = fakeGh([{ id: 5, body: "my own note", user: { login: "maintainer" } }], { tokenLogin: "maintainer" });
      const opts = { gh: f.gh, tool: "supply-chain" as const, repo: "o/r", number: 7, author: "maintainer", attachments, readFile };
      await upsertStickyComment({ ...opts, body: attachBody("aaa1111", "one") });
      files["b.png"] = new Uint8Array([9]);
      const out = await upsertStickyComment({ ...opts, body: attachBody("bbb2222", "two") });
      expect(out.action).toBe("replaced");
      expect(f.comments.map((c) => c.id)).toEqual([5, 901]);
      expect(f.comments[0]!.body).toBe("my own note");
    });
  });
});

describe("comment CLI", () => {
  const io = () => {
    const out = { stdout: "", stderr: "" };
    return { out, io: { stdout: (t: string) => (out.stdout += t), stderr: (t: string) => (out.stderr += t) } };
  };

  test("refuses sec-triage", async () => {
    const f = fakeGh([]);
    const { out, io: sink } = io();
    expect(await commentCli(["--tool", "sec-triage", "--repo", "o/r", "--number", "7", "--body-file", "/dev/null"], f.gh, sink)).toBe(2);
    expect(out.stderr).toContain("never posts a public comment");
    expect(f.calls).toHaveLength(0);
  });

  test("reads the author from the token and prints the outcome", async () => {
    const dir = `${process.env.TMPDIR ?? "/tmp"}/gh-sticky-${process.pid}`;
    await Bun.write(`${dir}/body.md`, bodyFor("aaa1111", "cli"));
    const f = fakeGh([], { tokenLogin: "maintainer" });
    const { out, io: sink } = io();
    const code = await commentCli(["--tool", "supply-chain", "--repo", "o/r", "--number", "7", "--body-file", `${dir}/body.md`, "--author-from-token"], f.gh, sink);
    expect(code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ action: "created", id: 900 });
    expect(f.calls[0]!.args).toEqual(["api", "user", "--jq", ".login"]);
  });

  test("breaks workflow commands in its error log", async () => {
    const f = fakeGh([], { failOn: "--paginate" });
    const dir = `${process.env.TMPDIR ?? "/tmp"}/gh-sticky-${process.pid}`;
    await Bun.write(`${dir}/body2.md`, bodyFor("aaa1111", "x"));
    const { out, io: sink } = io();
    expect(await commentCli(["--tool", "supply-chain", "--repo", "o/r", "--number", "7", "--body-file", `${dir}/body2.md`], f.gh, sink)).toBe(1);
    expect(out.stderr).not.toContain("::");
  });
});
