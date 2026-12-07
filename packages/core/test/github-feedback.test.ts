import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as feedbackCli } from "../src/feedback-cli.ts";
import {
  COMMIT_STATUS_DESCRIPTION_LIMIT,
  GitHubFeedbackError,
  inlineFingerprint,
  inlineMarker,
  publishCheckRun,
  publishCommitStatus,
  syncInlineReview,
  type CheckRunAnnotation,
  type GhExec,
} from "../src/index.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("publishCommitStatus", () => {
  test("posts status with clipped description and validated target URL", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const gh: GhExec = async (args, opts = {}) => {
      calls.push({ args: [...args], ...(opts.input !== undefined ? { input: opts.input } : {}) });
      return { code: 0, stdout: JSON.stringify({ id: 42 }), stderr: "" };
    };
    const longDesc = "x".repeat(200);
    const out = await publishCommitStatus({
      gh,
      repo: "onlydole/goodhunch",
      sha: SHA,
      state: "success",
      context: "goodhunch/docs-drift",
      description: longDesc,
      targetUrl: "https://github.com/onlydole/goodhunch/actions/runs/9",
    });
    expect(out.action).toBe("published");
    if (out.action === "published") {
      expect(out.id).toBe(42);
      expect(out.description.length).toBe(COMMIT_STATUS_DESCRIPTION_LIMIT);
    }
    expect(calls[0]!.args).toEqual(["api", "--method", "POST", `repos/onlydole/goodhunch/statuses/${SHA}`, "--input", "-"]);
    const body = JSON.parse(calls[0]!.input!) as Record<string, string>;
    expect(body.context).toBe("goodhunch/docs-drift");
    expect(body.target_url).toBe("https://github.com/onlydole/goodhunch/actions/runs/9");
  });

  test("skips gracefully on HTTP 403 when bestEffort is true, and throws when false", async () => {
    const gh: GhExec = async () => ({ code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" });
    const skipped = await publishCommitStatus({
      gh,
      repo: "o/r",
      sha: SHA,
      state: "success",
      context: "goodhunch/docs-drift",
      description: "Clean",
      bestEffort: true,
    });
    expect(skipped).toEqual({ action: "skipped", reason: "forbidden", message: expect.stringContaining("403") });
    await expect(
      publishCommitStatus({ gh, repo: "o/r", sha: SHA, state: "success", context: "goodhunch/docs-drift", description: "Clean" }),
    ).rejects.toThrow(GitHubFeedbackError);
  });
});

describe("publishCheckRun", () => {
  test("batches annotations past 50 across PATCH updates", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const gh: GhExec = async (args, opts = {}) => {
      calls.push({ args: [...args], ...(opts.input !== undefined ? { input: opts.input } : {}) });
      if (args[2] === "POST") return { code: 0, stdout: JSON.stringify({ id: 77, html_url: "https://github.com/o/r/runs/77" }), stderr: "" };
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const annotations: CheckRunAnnotation[] = Array.from({ length: 65 }, (_, i) => ({
      path: "README.md",
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: "warning",
      title: "docs-drift",
      message: `finding ${i + 1}`,
    }));
    const out = await publishCheckRun({
      gh,
      repo: "o/r",
      headSha: SHA,
      name: "GoodHunch / docs-drift",
      conclusion: "neutral",
      title: "65 warnings",
      summary: "## summary",
      annotations,
    });
    expect(out).toEqual({ action: "published", id: 77, htmlUrl: "https://github.com/o/r/runs/77", annotations: 65 });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toEqual(["api", "--method", "POST", "repos/o/r/check-runs", "--input", "-"]);
    expect(calls[1]!.args).toEqual(["api", "--method", "PATCH", "repos/o/r/check-runs/77", "--input", "-"]);
    expect((JSON.parse(calls[0]!.input!) as { output: { annotations: unknown[] } }).output.annotations).toHaveLength(50);
    expect((JSON.parse(calls[1]!.input!) as { output: { annotations: unknown[] } }).output.annotations).toHaveLength(15);
  });

  test("reports partial annotation uploads when a follow-up PATCH fails", async () => {
    const gh: GhExec = async (args) => {
      if (args[2] === "POST") return { code: 0, stdout: JSON.stringify({ id: 88, html_url: "https://github.com/o/r/runs/88" }), stderr: "" };
      return { code: 1, stdout: "", stderr: "HTTP 500 Internal Server Error" };
    };
    const annotations: CheckRunAnnotation[] = Array.from({ length: 51 }, (_, i) => ({
      path: "README.md",
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: "warning",
      title: "docs-drift",
      message: `finding ${i + 1}`,
    }));
    const partial = await publishCheckRun({
      gh,
      repo: "o/r",
      headSha: SHA,
      name: "GoodHunch / docs-drift",
      conclusion: "neutral",
      title: "51 warnings",
      summary: "## summary",
      annotations,
      bestEffort: true,
    });
    expect(partial).toMatchObject({
      action: "partial",
      id: 88,
      htmlUrl: "https://github.com/o/r/runs/88",
      annotations: 50,
      totalAnnotations: 51,
    });
    await expect(
      publishCheckRun({
        gh,
        repo: "o/r",
        headSha: SHA,
        name: "GoodHunch / docs-drift",
        conclusion: "neutral",
        title: "51 warnings",
        summary: "## summary",
        annotations,
      }),
    ).rejects.toThrow("uploaded 50 of 51 annotations");
  });
});

describe("syncInlineReview", () => {
  interface MockThread {
    id: string;
    isResolved?: boolean;
    isOutdated: boolean;
    path: string;
    line: number | null;
    diffSide: "RIGHT" | "LEFT";
    fullDatabaseId: string | null;
    commentNodeId?: string | null;
    body: string;
    author: { __typename: "Bot" | "User"; login: string };
  }

  function fakeReviewGh(
    initial: MockThread[],
    options: {
      liveHeadSha?: string;
      forbidResolve?: boolean;
      forbidResolveGraphql200?: boolean;
      rateLimitResolve?: boolean;
      errorResolve?: boolean;
      forbidPatch?: boolean;
      failGraphql?: boolean;
      forbidReview?: boolean;
      unprocessableReview?: boolean;
    } = {},
  ) {
    const threads = initial.map((t) => ({ ...t }));
    const calls: { args: string[]; input?: string }[] = [];
    const patches: { id: string; body: string }[] = [];
    const gqlUpdates: { id: string; body: string }[] = [];
    const reviews: unknown[] = [];
    const resolved: string[] = [];
    const deleted: string[] = [];
    let resolveAttempts = 0;
    const liveHead = options.liveHeadSha ?? SHA;
    const gh: GhExec = async (args, opts = {}) => {
      calls.push({ args: [...args], ...(opts.input !== undefined ? { input: opts.input } : {}) });
      if (args[0] === "api" && args[1] === "graphql") {
        const query = args.find((a) => a.startsWith("query=")) ?? "";
        if (query.includes("reviewThreads")) {
          if (options.failGraphql) return { code: 1, stdout: "", stderr: "GraphQL unavailable" };
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: liveHead,
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: threads.map((t) => ({
                        id: t.id,
                        ...(t.isResolved !== undefined ? { isResolved: t.isResolved } : {}),
                        isOutdated: t.isOutdated,
                        path: t.path,
                        line: t.line,
                        originalLine: t.line,
                        diffSide: t.diffSide,
                        comments: {
                          nodes: [
                            {
                              id: t.commentNodeId === undefined ? `PRRC_${t.id}` : t.commentNodeId,
                              fullDatabaseId: t.fullDatabaseId,
                              body: t.body,
                              author: t.author,
                            },
                          ],
                        },
                      })),
                    },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        if (query.includes("headRefOid")) {
          if (options.failGraphql) return { code: 1, stdout: "", stderr: "GraphQL unavailable" };
          return {
            code: 0,
            stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: liveHead } } } }),
            stderr: "",
          };
        }
        if (query.includes("resolveReviewThread")) {
          resolveAttempts++;
          if (options.forbidResolve) return { code: 1, stdout: "", stderr: "FORBIDDEN: Resource not accessible by integration" };
          if (options.forbidResolveGraphql200) {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: { resolveReviewThread: null },
                errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
              }),
              stderr: "",
            };
          }
          if (options.rateLimitResolve) {
            return { code: 1, stdout: "", stderr: "gh: You have exceeded a secondary rate limit (HTTP 403)" };
          }
          if (options.errorResolve) return { code: 1, stdout: "", stderr: "HTTP 500 Internal Server Error" };
          const threadId = args.find((a) => a.startsWith("threadId="))!.slice("threadId=".length);
          resolved.push(threadId);
          return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } }), stderr: "" };
        }
        if (query.includes("updatePullRequestReviewComment")) {
          const commentId = args.find((a) => a.startsWith("commentId="))!.slice("commentId=".length);
          const body = args.find((a) => a.startsWith("body="))!.slice("body=".length);
          gqlUpdates.push({ id: commentId, body });
          return { code: 0, stdout: JSON.stringify({ data: { updatePullRequestReviewComment: { pullRequestReviewComment: { id: commentId } } } }), stderr: "" };
        }
      }
      if (args[0] === "api" && args[1]?.match(/^repos\/[^/]+\/[^/]+\/pulls\/\d+$/) && args[2] === "--jq") {
        return { code: 0, stdout: `${liveHead}\n`, stderr: "" };
      }
      if (args[0] === "api" && args[1] === "--paginate") {
        return {
          code: 0,
          stdout: JSON.stringify([
            threads.map((t) => ({
              id: t.fullDatabaseId !== null ? Number(t.fullDatabaseId) : null,
              node_id: t.commentNodeId === undefined ? `PRRC_${t.id}` : t.commentNodeId,
              body: t.body,
              path: t.path,
              line: t.line,
              side: t.diffSide,
              user: { login: t.author.__typename === "Bot" ? `${t.author.login}[bot]` : t.author.login },
            })),
          ]),
          stderr: "",
        };
      }
      if (args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
        if (options.forbidPatch) return { code: 1, stdout: "", stderr: "HTTP 403 Resource not accessible by integration" };
        const id = args[3]!.split("/").pop()!;
        const body = (JSON.parse(opts.input!) as { body: string }).body;
        patches.push({ id, body });
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (args[0] === "api" && args[1] === "--method" && args[2] === "DELETE") {
        const id = args[3]!.split("/").pop()!;
        deleted.push(id);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "api" && args[1] === "--method" && args[2] === "POST") {
        if (options.forbidReview) return { code: 1, stdout: "", stderr: "HTTP 403 Resource not accessible by integration" };
        if (options.unprocessableReview) return { code: 1, stdout: "", stderr: "HTTP 422 Unprocessable Entity" };
        reviews.push(JSON.parse(opts.input!));
        return { code: 0, stdout: JSON.stringify({ id: 501 }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
    return { gh, calls, patches, gqlUpdates, reviews, resolved, deleted, getResolveAttempts: () => resolveAttempts };
  }

  test("deduplicates unchanged threads, edits changed ones (including 64-bit IDs) in place, auto-resolves fixed ones, and batches new ones", async () => {
    const keepKey = inlineFingerprint(["keep"]);
    const editKey = inlineFingerprint(["edit"]);
    const staleKey = inlineFingerprint(["stale"]);
    const newKey = inlineFingerprint(["new"]);

    const keepBody = `${inlineMarker("docs-drift", keepKey)}\n**GoodHunch · docs-drift** same`;
    const f = fakeReviewGh([
      {
        id: "T_KEEP",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 10,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771775",
        body: keepBody,
        // GitHub GraphQL returns login "github-actions" with __typename "Bot".
        author: { __typename: "Bot", login: "github-actions" },
      },
      {
        id: "T_EDIT",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 15,
        diffSide: "RIGHT",
        // Above signed 32-bit Int max (2147483647), returned by GraphQL fullDatabaseId.
        fullDatabaseId: "4813771776",
        body: `${inlineMarker("docs-drift", editKey)}\n**GoodHunch · docs-drift** old text`,
        author: { __typename: "Bot", login: "github-actions" },
      },
      {
        id: "T_STALE",
        isResolved: false,
        isOutdated: false,
        path: "src/cli.ts",
        line: 3,
        diffSide: "LEFT",
        fullDatabaseId: "4813771777",
        body: `${inlineMarker("docs-drift", staleKey)}\n**GoodHunch · docs-drift** fixed`,
        author: { __typename: "Bot", login: "github-actions" },
      },
      {
        // Spoofed by a human user: must never be edited or resolved.
        id: "T_HUMAN",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 99,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771778",
        body: `${inlineMarker("docs-drift", staleKey)}\nspoofed`,
        author: { __typename: "User", login: "mallory" },
      },
    ]);

    const out = await syncInlineReview({
      gh: f.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      reviewBody: "**GoodHunch · docs-drift** found 1 new issue.",
      comments: [
        { key: keepKey, path: "README.md", line: 10, side: "RIGHT", body: "**GoodHunch · docs-drift** same" },
        { key: editKey, path: "README.md", line: 15, side: "RIGHT", body: "**GoodHunch · docs-drift** updated text" },
        { key: newKey, path: "docs/guide.md", line: 4, side: "RIGHT", body: "**GoodHunch · docs-drift** brand new" },
      ],
    });

    expect(out).toEqual({
      action: "synced",
      created: 1,
      updated: 1,
      unchanged: 1,
      resolved: 1,
      markedResolved: 0,
      resolveSkipped: 0,
      overflow: 0,
      reviewId: 501,
    });
    expect(f.resolved).toEqual(["T_STALE"]);
    expect(f.patches).toEqual([{ id: "4813771776", body: `${inlineMarker("docs-drift", editKey)}\n**GoodHunch · docs-drift** updated text` }]);
    expect(f.reviews).toHaveLength(1);
    const posted = f.reviews[0] as { commit_id: string; event: string; comments: { path: string; line: number }[] };
    expect(posted.commit_id).toBe(SHA);
    expect(posted.event).toBe("COMMENT");
    expect(posted.comments).toHaveLength(1);
    expect(posted.comments[0]!.path).toBe("docs/guide.md");
  });

  test("deduplicates and edits via GraphQL node ID when fullDatabaseId is null", async () => {
    const key = inlineFingerprint(["null-db-id"]);
    const f = fakeReviewGh([
      {
        id: "T_NULL",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 4,
        diffSide: "RIGHT",
        fullDatabaseId: null,
        commentNodeId: "PRRC_kwDO_node",
        body: `${inlineMarker("docs-drift", key)}\nold`,
        author: { __typename: "Bot", login: "github-actions" },
      },
    ]);
    const out = await syncInlineReview({
      gh: f.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [{ key, path: "README.md", line: 4, side: "RIGHT", body: "new" }],
    });
    expect(out).toMatchObject({ action: "synced", created: 0, updated: 1, resolved: 0 });
    expect(f.reviews).toHaveLength(0);
    expect(f.gqlUpdates).toEqual([{ id: "PRRC_kwDO_node", body: `${inlineMarker("docs-drift", key)}\nnew` }]);
  });

  test("does not resolve moved thread when replacement fails 422, nor active thread past cap, nor any thread on stale head", async () => {
    const movedKey = inlineFingerprint(["moved"]);
    const f422 = fakeReviewGh(
      [
        {
          id: "T_MOVED",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 10,
          diffSide: "RIGHT",
          fullDatabaseId: "4813771800",
          body: `${inlineMarker("docs-drift", movedKey)}\nmsg`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { unprocessableReview: true },
    );
    const out422 = await syncInlineReview({
      gh: f422.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [{ key: movedKey, path: "README.md", line: 12, side: "RIGHT", body: "msg" }],
      bestEffort: true,
    });
    expect(out422).toMatchObject({ action: "skipped", reason: "unprocessable" });
    expect(f422.resolved).toEqual([]);

    const k1 = inlineFingerprint(["cap-1"]);
    const k2 = inlineFingerprint(["cap-2"]);
    const fCap = fakeReviewGh([
      {
        id: "T_K2",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 20,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771801",
        body: `${inlineMarker("docs-drift", k2)}\nsecond`,
        author: { __typename: "Bot", login: "github-actions" },
      },
    ]);
    const outCap = await syncInlineReview({
      gh: fCap.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      maxComments: 1,
      comments: [
        { key: k1, path: "README.md", line: 5, side: "RIGHT", body: "first" },
        { key: k2, path: "README.md", line: 20, side: "RIGHT", body: "second" },
      ],
    });
    expect(outCap).toMatchObject({ action: "noop", unchanged: 1, created: 0, resolved: 0, overflow: 1 });
    expect(fCap.resolved).toEqual([]);

    const otherSha = "fedcba9876543210fedcba9876543210fedcba98";
    const fStale = fakeReviewGh(
      [
        {
          id: "T_OLD",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 20,
          diffSide: "RIGHT",
          fullDatabaseId: "4813771802",
          body: `${inlineMarker("docs-drift", k1)}\nold`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { liveHeadSha: otherSha },
    );
    const outStale = await syncInlineReview({
      gh: fStale.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(outStale).toMatchObject({ action: "skipped", reason: "stale-head" });
    expect(fStale.resolved).toEqual([]);
    expect(fStale.reviews).toHaveLength(0);
  });

  test("retains unmatched threads on cap overflow, respects resolveKeyPrefixes, and aborts on mid-pagination or pre-resolve head move", async () => {
    // F11: line move produces a new key that overflows the cap; original thread must stay open.
    const activeKey = `det:${inlineFingerprint(["stay"])}`;
    const oldLineKey = `det:${inlineFingerprint(["line-10"])}`;
    const movedLineKey = `det:${inlineFingerprint(["line-12"])}`;
    const fOverflow = fakeReviewGh([
      {
        id: "T_STAY",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 2,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771900",
        body: `${inlineMarker("docs-drift", activeKey)}\nstay`,
        author: { __typename: "Bot", login: "github-actions" },
      },
      {
        id: "T_OLD_LINE",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 10,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771901",
        body: `${inlineMarker("docs-drift", oldLineKey)}\nmoved`,
        author: { __typename: "Bot", login: "github-actions" },
      },
    ]);
    const outOverflow = await syncInlineReview({
      gh: fOverflow.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      maxComments: 1,
      comments: [
        { key: activeKey, path: "README.md", line: 2, side: "RIGHT", body: "stay" },
        { key: movedLineKey, path: "README.md", line: 12, side: "RIGHT", body: "moved" },
      ],
    });
    expect(outOverflow).toMatchObject({ action: "noop", created: 0, resolved: 0, overflow: 1 });
    expect(fOverflow.resolved).toEqual([]);

    // F12: resolveKeyPrefixes restricts resolution to covered categories only.
    const fixedDetKey = `det:${inlineFingerprint(["fixed-det"])}`;
    const jevTextKey = `text:${inlineFingerprint(["prior-jev"])}`;
    const fPrefix = fakeReviewGh([
      {
        id: "T_DET",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 3,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771902",
        body: `${inlineMarker("docs-drift", fixedDetKey)}\nold det`,
        author: { __typename: "Bot", login: "github-actions" },
      },
      {
        id: "T_JEV",
        isResolved: false,
        isOutdated: false,
        path: "README.md",
        line: 8,
        diffSide: "RIGHT",
        fullDatabaseId: "4813771903",
        body: `${inlineMarker("docs-drift", jevTextKey)}\nprior jev`,
        author: { __typename: "Bot", login: "github-actions" },
      },
    ]);
    const outPrefix = await syncInlineReview({
      gh: fPrefix.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
      resolveKeyPrefixes: ["det:"],
    });
    expect(outPrefix).toMatchObject({ action: "synced", resolved: 1 });
    expect(fPrefix.resolved).toEqual(["T_DET"]);

    // F13a: head moves between page 1 and page 2 of reviewThreads pagination -> abort before mutating.
    const movedSha = "fedcba9876543210fedcba9876543210fedcba98";
    const pageResolved: string[] = [];
    let pageCalls = 0;
    const ghPaged: GhExec = async (args) => {
      const query = args.find((a) => a.startsWith("query=")) ?? "";
      if (query.includes("reviewThreads")) {
        pageCalls++;
        if (pageCalls === 1) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: SHA,
                    reviewThreads: {
                      pageInfo: { hasNextPage: true, endCursor: "CURSOR_2" },
                      nodes: [
                        {
                          id: "T_P1",
                          isResolved: false,
                          isOutdated: false,
                          path: "README.md",
                          line: 1,
                          originalLine: 1,
                          diffSide: "RIGHT",
                          comments: {
                            nodes: [
                              {
                                id: "C1",
                                fullDatabaseId: "4813771910",
                                body: `${inlineMarker("docs-drift", fixedDetKey)}\nold`,
                                author: { __typename: "Bot", login: "github-actions" },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: movedSha,
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (query.includes("resolveReviewThread")) pageResolved.push("BAD");
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const outPaged = await syncInlineReview({
      gh: ghPaged,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(outPaged).toMatchObject({ action: "skipped", reason: "stale-head" });
    expect(pageResolved).toEqual([]);

    // F13b: head moves after listing threads and right before resolving -> skip resolution.
    let headChecks = 0;
    const preResolveResolved: string[] = [];
    const ghRace: GhExec = async (args) => {
      const query = args.find((a) => a.startsWith("query=")) ?? "";
      if (query.includes("reviewThreads")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: SHA,
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "T_RACE",
                        isResolved: false,
                        isOutdated: false,
                        path: "README.md",
                        line: 1,
                        originalLine: 1,
                        diffSide: "RIGHT",
                        comments: {
                          nodes: [
                            {
                              id: "C2",
                              fullDatabaseId: "4813771911",
                              body: `${inlineMarker("docs-drift", fixedDetKey)}\nold`,
                              author: { __typename: "Bot", login: "github-actions" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (query.includes("headRefOid")) {
        headChecks++;
        return {
          code: 0,
          stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: movedSha } } } }),
          stderr: "",
        };
      }
      if (query.includes("resolveReviewThread")) preResolveResolved.push("BAD");
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const outRace = await syncInlineReview({
      gh: ghRace,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(headChecks).toBe(1);
    expect(outRace).toMatchObject({ action: "skipped", reason: "stale-head" });
    expect(preResolveResolved).toEqual([]);

    // F13c: head moves BETWEEN resolving thread 1 and thread 2 -> stop before thread 2 resolves.
    let loopHeadChecks = 0;
    const loopResolved: string[] = [];
    const ghMidLoop: GhExec = async (args) => {
      const query = args.find((a) => a.startsWith("query=")) ?? "";
      if (query.includes("reviewThreads")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: SHA,
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: "T_1",
                        isResolved: false,
                        isOutdated: false,
                        path: "README.md",
                        line: 1,
                        originalLine: 1,
                        diffSide: "RIGHT",
                        comments: {
                          nodes: [
                            {
                              id: "C_1",
                              fullDatabaseId: "4813771920",
                              body: `${inlineMarker("docs-drift", fixedDetKey)}\nold 1`,
                              author: { __typename: "Bot", login: "github-actions" },
                            },
                          ],
                        },
                      },
                      {
                        id: "T_2",
                        isResolved: false,
                        isOutdated: false,
                        path: "README.md",
                        line: 2,
                        originalLine: 2,
                        diffSide: "RIGHT",
                        comments: {
                          nodes: [
                            {
                              id: "C_2",
                              fullDatabaseId: "4813771921",
                              body: `${inlineMarker("docs-drift", `det:${inlineFingerprint(["fixed-2"])}`)}\nold 2`,
                              author: { __typename: "Bot", login: "github-actions" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (query.includes("headRefOid")) {
        loopHeadChecks++;
        return {
          code: 0,
          stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: loopHeadChecks === 1 ? SHA : movedSha } } } }),
          stderr: "",
        };
      }
      if (query.includes("resolveReviewThread")) {
        const id = args.find((a) => a.startsWith("threadId="))!.slice("threadId=".length);
        loopResolved.push(id);
        return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id, isResolved: true } } } }), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    };
    const outMidLoop = await syncInlineReview({
      gh: ghMidLoop,
      tool: "docs-drift",
      repo: "o/r",
      number: 7,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(loopHeadChecks).toBe(2);
    expect(loopResolved).toEqual(["T_1"]);
    expect(outMidLoop).toMatchObject({ action: "synced", resolved: 1, resolveSkipped: 1 });
  });

  test("refuses sec-triage, marks resolved non-destructively when resolveReviewThread is forbidden, and skips on rate limit or missing isResolved", async () => {
    const f = fakeReviewGh(
      [
        {
          id: "T_OLD",
          isResolved: false,
          isOutdated: false,
          path: "package.json",
          line: 4,
          diffSide: "RIGHT",
          fullDatabaseId: "201",
          body: `${inlineMarker("supply-chain", "old1")}\nold`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { forbidResolve: true, forbidPatch: true },
    );
    await expect(
      syncInlineReview({ gh: f.gh, tool: "sec-triage" as never, repo: "o/r", number: 1, headSha: SHA, author: "github-actions[bot]", comments: [] }),
    ).rejects.toThrow("sec-triage never posts inline review comments");

    const out = await syncInlineReview({
      gh: f.gh,
      tool: "supply-chain",
      repo: "o/r",
      number: 1,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(out).toEqual({
      action: "noop",
      created: 0,
      updated: 0,
      unchanged: 0,
      resolved: 0,
      markedResolved: 0,
      resolveSkipped: 1,
      overflow: 0,
      reviewId: null,
    });
    expect(f.deleted).toEqual([]);

    // When GraphQL resolveReviewThread returns explicit FORBIDDEN (least-privilege GITHUB_TOKEN with
    // contents: read), non-destructively mark the bot's own comment resolved in place (stripping stale
    // suggestions and never calling DELETE). Missing isResolved nodes are ignored.
    const fMarkFallback = fakeReviewGh(
      [
        {
          id: "T_SUGG",
          isResolved: false,
          isOutdated: true,
          path: "README.md",
          line: null,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166115",
          body: `${inlineMarker("docs-drift", "det:aaa1")}\n**GoodHunch · docs-drift** · Error: broken link.\n\n\`\`\`suggestion\nfixed line\n\`\`\`\n\n<sub>Fixed template.</sub>`,
          author: { __typename: "Bot", login: "github-actions" },
        },
        {
          id: "T_MISSING_RESOLVED",
          isOutdated: false,
          path: "README.md",
          line: 5,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166116",
          body: `${inlineMarker("docs-drift", "det:aaa2")}\nmissing isResolved must be ignored`,
          author: { __typename: "Bot", login: "github-actions" },
        },
        {
          id: "T_ALREADY_MARKED",
          isResolved: false,
          isOutdated: false,
          path: "src/cli.ts",
          line: 3,
          diffSide: "LEFT",
          fullDatabaseId: "4814166117",
          body: `<!-- goodhunch:docs-drift:inline:v1 key=det:aaa3 status=resolved -->\n**GoodHunch · docs-drift** · Resolved on \`0123456\`. No longer reported.`,
          author: { __typename: "Bot", login: "github-actions" },
        },
        {
          id: "T_SECOND",
          isResolved: false,
          isOutdated: false,
          path: "src/cli.ts",
          line: 3,
          diffSide: "LEFT",
          fullDatabaseId: "4814166118",
          body: `${inlineMarker("docs-drift", "det:aaa4")}\n**GoodHunch · docs-drift** · Removed flag.`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { forbidResolveGraphql200: true },
    );
    const outFallback = await syncInlineReview({
      gh: fMarkFallback.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 8,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(outFallback).toEqual({
      action: "synced",
      created: 0,
      updated: 0,
      unchanged: 0,
      resolved: 0,
      markedResolved: 2,
      resolveSkipped: 0,
      overflow: 0,
      reviewId: null,
    });
    expect(fMarkFallback.deleted).toEqual([]);
    expect(fMarkFallback.patches.map((p) => p.id)).toEqual(["4814166115", "4814166118"]);
    expect(fMarkFallback.patches[0]!.body).toContain("key=det:aaa1 status=resolved -->");
    expect(fMarkFallback.patches[0]!.body).toContain(`Resolved on \`${SHA.slice(0, 7)}\``);
    expect(fMarkFallback.patches[0]!.body).not.toContain("```suggestion");
    expect(fMarkFallback.patches[0]!.body).toContain("<details><summary>Previous finding</summary>");
    // Cached resolveForbidden avoids repeating failed GraphQL resolveReviewThread calls.
    expect(fMarkFallback.getResolveAttempts()).toBe(1);

    // Secondary rate-limit HTTP 403 and 500 errors must NEVER enable the fallback or mutate comments.
    const fRateLimit = fakeReviewGh(
      [
        {
          id: "T_RL",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 5,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166198",
          body: `${inlineMarker("docs-drift", "det:rl1")}\nold`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { rateLimitResolve: true },
    );
    const outRl = await syncInlineReview({
      gh: fRateLimit.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 8,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(outRl).toMatchObject({ action: "noop", resolved: 0, markedResolved: 0, resolveSkipped: 1 });
    expect(fRateLimit.patches).toEqual([]);
    expect(fRateLimit.deleted).toEqual([]);

    const fServerError = fakeReviewGh(
      [
        {
          id: "T_ERR",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 5,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166199",
          body: `${inlineMarker("docs-drift", "det:err1")}\nold`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { errorResolve: true },
    );
    const outErr = await syncInlineReview({
      gh: fServerError.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 8,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(outErr).toMatchObject({ action: "noop", resolved: 0, markedResolved: 0, resolveSkipped: 1 });
    expect(fServerError.patches).toEqual([]);
    expect(fServerError.deleted).toEqual([]);

    // Head moves between marking thread #1 resolved and thread #2 -> stop before mutating thread #2.
    let headPollCount = 0;
    const midPatched: string[] = [];
    const movedSha = "fedcba9876543210fedcba9876543210fedcba98";
    const ghMidMark: GhExec = async (args) => {
      if (args[0] === "api" && args[1] === "graphql") {
        const query = args.find((a) => a.startsWith("query=")) ?? "";
        if (query.includes("reviewThreads")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: SHA,
                    reviewThreads: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "T_M1",
                          isResolved: false,
                          isOutdated: true,
                          path: "README.md",
                          line: null,
                          originalLine: 1,
                          diffSide: "RIGHT",
                          comments: {
                            nodes: [
                              {
                                id: "C_M1",
                                fullDatabaseId: "4814166201",
                                body: `${inlineMarker("docs-drift", "det:m1")}\nold 1`,
                                author: { __typename: "Bot", login: "github-actions" },
                              },
                            ],
                          },
                        },
                        {
                          id: "T_M2",
                          isResolved: false,
                          isOutdated: true,
                          path: "README.md",
                          line: null,
                          originalLine: 2,
                          diffSide: "RIGHT",
                          comments: {
                            nodes: [
                              {
                                id: "C_M2",
                                fullDatabaseId: "4814166202",
                                body: `${inlineMarker("docs-drift", "det:m2")}\nold 2`,
                                author: { __typename: "Bot", login: "github-actions" },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        if (query.includes("headRefOid")) {
          headPollCount++;
          // Poll 1: before resolve attempt on T_M1; Poll 2: re-verify before PATCH on T_M1; Poll 3: before PATCH on T_M2 -> moved!
          return {
            code: 0,
            stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: headPollCount <= 2 ? SHA : movedSha } } } }),
            stderr: "",
          };
        }
        if (query.includes("resolveReviewThread")) {
          return { code: 1, stdout: "", stderr: "FORBIDDEN: Resource not accessible by integration" };
        }
      }
      if (args[0] === "api" && args[1] === "--method" && args[2] === "PATCH") {
        midPatched.push(args[3]!.split("/").pop()!);
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
    const outMidMark = await syncInlineReview({
      gh: ghMidMark,
      tool: "docs-drift",
      repo: "o/r",
      number: 8,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [],
    });
    expect(outMidMark).toMatchObject({ action: "synced", resolved: 0, markedResolved: 1, resolveSkipped: 1 });
    expect(midPatched).toEqual(["4814166201"]);

    // Moved thread in permission fallback must say "Superseded", not "No longer reported".
    const movedKey = "det:moved1";
    const fMoved = fakeReviewGh(
      [
        {
          id: "T_MOVED_FALLBACK",
          isResolved: false,
          isOutdated: true,
          path: "README.md",
          line: 10,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166301",
          body: `${inlineMarker("docs-drift", movedKey)}\n**GoodHunch · docs-drift** · Error: broken link.`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { forbidResolve: true },
    );
    const outMoved = await syncInlineReview({
      gh: fMoved.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 8,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [{ key: movedKey, path: "README.md", line: 14, side: "RIGHT", body: "**GoodHunch · docs-drift** · Error: broken link." }],
    });
    expect(outMoved).toMatchObject({ action: "synced", created: 1, markedResolved: 1 });
    expect(fMoved.patches).toHaveLength(1);
    expect(fMoved.patches[0]!.body).toContain(`Superseded on \`${SHA.slice(0, 7)}\``);
    expect(fMoved.patches[0]!.body).not.toContain("No longer reported");

    // Same-line duplicate thread in permission fallback must say "Duplicate thread", not "Moved to a newer diff line".
    const dupKey = "det:dup1";
    const dupBody = `${inlineMarker("docs-drift", dupKey)}\n**GoodHunch · docs-drift** · Error: broken link.`;
    const fDup = fakeReviewGh(
      [
        {
          id: "T_DUP_KEEP",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 14,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166401",
          body: dupBody,
          author: { __typename: "Bot", login: "github-actions" },
        },
        {
          id: "T_DUP_EXTRA",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 14,
          diffSide: "RIGHT",
          fullDatabaseId: "4814166402",
          body: dupBody,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { forbidResolve: true },
    );
    const outDup = await syncInlineReview({
      gh: fDup.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 8,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [{ key: dupKey, path: "README.md", line: 14, side: "RIGHT", body: "**GoodHunch · docs-drift** · Error: broken link." }],
    });
    expect(outDup).toMatchObject({ action: "synced", unchanged: 1, markedResolved: 1 });
    expect(fDup.patches).toHaveLength(1);
    expect(fDup.patches[0]!.id).toBe("4814166402");
    expect(fDup.patches[0]!.body).toContain("Duplicate thread.");
    expect(fDup.patches[0]!.body).not.toContain("Moved to a newer diff line");

    const f403 = fakeReviewGh([], { forbidReview: true });
    const skipped = await syncInlineReview({
      gh: f403.gh,
      tool: "supply-chain",
      repo: "o/r",
      number: 1,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [{ key: "k1", path: "package.json", line: 2, side: "RIGHT", body: "x" }],
      bestEffort: true,
    });
    expect(skipped.action).toBe("skipped");
  });

  test("falls back to REST comment listing if GraphQL fails", async () => {
    const key = inlineFingerprint(["rest"]);
    const f = fakeReviewGh(
      [
        {
          id: "T1",
          isResolved: false,
          isOutdated: false,
          path: "README.md",
          line: 8,
          diffSide: "RIGHT",
          fullDatabaseId: "301",
          body: `${inlineMarker("docs-drift", key)}\n**GoodHunch · docs-drift** unchanged`,
          author: { __typename: "Bot", login: "github-actions" },
        },
      ],
      { failGraphql: true },
    );
    const out = await syncInlineReview({
      gh: f.gh,
      tool: "docs-drift",
      repo: "o/r",
      number: 5,
      headSha: SHA,
      author: "github-actions[bot]",
      comments: [{ key, path: "README.md", line: 8, side: "RIGHT", body: "**GoodHunch · docs-drift** unchanged" }],
    });
    expect(out).toMatchObject({ action: "noop", unchanged: 1, created: 0 });
  });
});

describe("feedback CLI", () => {
  test("reads --status-json and refuses sec-triage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-feedback-cli-"));
    try {
      const statusFile = join(dir, "status.json");
      writeFileSync(statusFile, JSON.stringify({ state: "success", description: "Clean · 5 docs checked" }));
      const out = { stdout: "", stderr: "" };
      const io = { stdout: (t: string) => (out.stdout += t), stderr: (t: string) => (out.stderr += t) };
      const gh: GhExec = async () => ({ code: 0, stdout: JSON.stringify({ id: 9 }), stderr: "" });

      const code = await feedbackCli(
        ["status", "--repo", "o/r", "--sha", SHA, "--context", "goodhunch/docs-drift", "--status-json", statusFile],
        gh,
        io,
      );
      expect(code).toBe(0);
      expect(JSON.parse(out.stdout)).toMatchObject({ action: "published", state: "success", context: "goodhunch/docs-drift" });

      const bad = await feedbackCli(
        ["inline-review", "--tool", "sec-triage", "--repo", "o/r", "--number", "1", "--head-sha", SHA, "--findings", statusFile],
        gh,
        io,
      );
      expect(bad).toBe(2);
      expect(out.stderr).toContain("sec-triage never posts inline review comments");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
