import { createHash } from "node:crypto";
import {
  CHECK_RUN_ANNOTATION_LIMIT,
  GITHUB_MARKDOWN_LIMIT,
  fitMarkdown,
  flatten,
  safeUrl,
} from "./gfm.ts";
import { isRecord } from "./helpers.ts";
import type { GhExec, StickyTool } from "./sticky-comment.ts";

/**
 * Shared GitHub PR feedback publishers for commit statuses, named check runs, and deduplicated,
 * auto-resolving inline pull request review comments. Every surface uses fixed templates only,
 * works with standard `GITHUB_TOKEN` (no GitHub App installation required), and degrades cleanly
 * when a read-only token (such as a public fork PR) lacks write permissions.
 */

export class GitHubFeedbackError extends Error {}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;
const INLINE_KEY = /^[A-Za-z0-9._:-]{1,64}$/;
const DECIMAL_ID = /^[1-9][0-9]{0,29}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** GitHub's hard cap on Commit Status descriptions. */
export const COMMIT_STATUS_DESCRIPTION_LIMIT = 140;
/** Default cap on new/active inline comments per PR review run to prevent flooding huge PRs. */
export const DEFAULT_MAX_INLINE_COMMENTS = 15;
/** Hard upper bound on inline comments in one review batch. */
export const HARD_MAX_INLINE_COMMENTS = 50;
/** Hard cap on total annotations uploaded across batched check-run requests. */
export const MAX_CHECK_RUN_TOTAL_ANNOTATIONS = 150;

export type CommitStatusState = "error" | "failure" | "pending" | "success";

export interface CommitStatusOptions {
  readonly gh: GhExec;
  readonly repo: string;
  readonly sha: string;
  readonly state: CommitStatusState;
  readonly context: string;
  readonly description: string;
  readonly targetUrl?: string | null;
  readonly bestEffort?: boolean;
}

export type CommitStatusOutcome =
  | {
      readonly action: "published";
      readonly id: number | null;
      readonly state: CommitStatusState;
      readonly context: string;
      readonly description: string;
    }
  | { readonly action: "skipped"; readonly reason: "forbidden"; readonly message: string };

export interface CheckRunAnnotation {
  readonly path: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly annotation_level: "failure" | "warning" | "notice";
  readonly title: string;
  readonly message: string;
}

export interface CheckRunOptions {
  readonly gh: GhExec;
  readonly repo: string;
  readonly headSha: string;
  readonly name: string;
  readonly conclusion: "success" | "neutral" | "failure";
  readonly title: string;
  readonly summary: string;
  readonly annotations?: readonly CheckRunAnnotation[];
  readonly detailsUrl?: string | null;
  readonly bestEffort?: boolean;
}

export type CheckRunOutcome =
  | {
      readonly action: "published";
      readonly id: number | null;
      readonly htmlUrl: string | null;
      readonly annotations: number;
    }
  | {
      readonly action: "partial";
      readonly id: number | null;
      readonly htmlUrl: string | null;
      readonly annotations: number;
      readonly totalAnnotations: number;
      readonly message: string;
    }
  | { readonly action: "skipped"; readonly reason: "forbidden"; readonly message: string };

export interface InlineCommentInput {
  readonly key: string;
  readonly path: string;
  readonly line: number;
  readonly side: "RIGHT" | "LEFT";
  readonly startLine?: number;
  readonly startSide?: "RIGHT" | "LEFT";
  readonly body: string;
}

export interface InlineReviewOptions {
  readonly gh: GhExec;
  readonly tool: StickyTool;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly author: string;
  readonly comments: readonly InlineCommentInput[];
  readonly reviewBody?: string;
  readonly maxComments?: number;
  readonly resolveOutdated?: boolean;
  /** When set, only cleared threads whose key starts with one of these prefixes may auto-resolve. */
  readonly resolveKeyPrefixes?: readonly string[];
  readonly bestEffort?: boolean;
}

export type InlineReviewOutcome =
  | {
      readonly action: "synced" | "noop";
      readonly created: number;
      readonly updated: number;
      readonly unchanged: number;
      readonly resolved: number;
      readonly markedResolved: number;
      readonly resolveSkipped: number;
      readonly overflow: number;
      readonly reviewId: number | null;
    }
  | { readonly action: "skipped"; readonly reason: "forbidden" | "unprocessable" | "stale-head"; readonly message: string };

export function isPermissionError(stderr: string): boolean {
  if (/rate limit/i.test(stderr)) return false;
  return (
    /\bHTTP\s+403\b/i.test(stderr) ||
    /Resource not accessible by integration/i.test(stderr) ||
    /\bFORBIDDEN\b/.test(stderr) ||
    /does not have permission/i.test(stderr) ||
    /Must have (?:admin|write|push) rights/i.test(stderr)
  );
}

function isResolvePermissionDenied(msg: string): boolean {
  if (/rate limit/i.test(msg)) return false;
  return (
    /Resource not accessible by integration/i.test(msg) ||
    /\bFORBIDDEN\b/.test(msg) ||
    /does not have permission/i.test(msg) ||
    /Must have (?:admin|write|push) rights/i.test(msg)
  );
}

function isUnprocessableError(stderr: string): boolean {
  return /\bHTTP\s+422\b/i.test(stderr) || /Unprocessable Entity/i.test(stderr);
}

function clipText(value: string, max: number): string {
  const flat = flatten(value).trim();
  const chars = [...flat];
  return chars.length <= max ? flat : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

function assertRepo(repo: string): void {
  if (!REPO.test(repo) || repo.split("/").some((p) => p === "." || p === "..")) {
    throw new GitHubFeedbackError(`repo must be owner/name, got ${JSON.stringify(repo)}`);
  }
}

function assertSha(sha: string, label = "sha"): void {
  if (!FULL_SHA.test(sha)) {
    throw new GitHubFeedbackError(`${label} must be a 40-character lowercase SHA, got ${JSON.stringify(sha)}`);
  }
}

function assertRelPath(path: string): void {
  if (path === "" || path.startsWith("/") || CONTROL_CHARS.test(path) || path.split("/").some((p) => p === "" || p === "." || p === "..")) {
    throw new GitHubFeedbackError(`path must be repo-relative, got ${JSON.stringify(path)}`);
  }
}

/** Stable 16-hex fingerprint for an inline review comment key. */
export function inlineFingerprint(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** Hidden HTML marker that identifies one GoodHunch inline review comment by tool and key. */
export function inlineMarker(tool: StickyTool, key: string): string {
  if (!INLINE_KEY.test(key)) throw new GitHubFeedbackError(`inline comment key is invalid: ${JSON.stringify(key)}`);
  return `<!-- goodhunch:${tool}:inline:v1 key=${key} -->`;
}

function resolvedInlineMarker(tool: StickyTool, key: string): string {
  if (!INLINE_KEY.test(key)) throw new GitHubFeedbackError(`inline comment key is invalid: ${JSON.stringify(key)}`);
  return `<!-- goodhunch:${tool}:inline:v1 key=${key} status=resolved -->`;
}

function parseInlineMarker(tool: StickyTool, body: string): { readonly key: string; readonly resolved: boolean } | null {
  const prefix = `<!-- goodhunch:${tool}:inline:v1 key=`;
  if (!body.startsWith(prefix)) return null;
  const end = body.indexOf(" -->", prefix.length);
  if (end < 0) return null;
  const parts = body.slice(prefix.length, end).split(" ");
  const key = parts[0];
  if (key === undefined || !INLINE_KEY.test(key)) return null;
  const flags = parts.slice(1);
  if (flags.some((f) => f !== "status=resolved")) return null;
  return { key, resolved: flags.includes("status=resolved") };
}

function buildResolvedCommentBody(
  tool: StickyTool,
  key: string,
  originalBody: string,
  headSha: string,
  reason: "cleared" | "moved" | "duplicate" | "superseded",
): string {
  const withoutMarker = originalBody.replace(/^<!-- goodhunch:[^>]+ -->\r?\n?/, "");
  const withoutSuggestions = withoutMarker
    .replace(/\r?\n?```suggestion\r?\n[\s\S]*?\r?\n```\r?\n?/g, "\n")
    .replace(/<\/details>/gi, "&lt;/details&gt;")
    .trim();
  const shortSha = headSha.slice(0, 7);
  const headline =
    reason === "moved"
      ? `**GoodHunch · ${tool}** · Superseded on \`${shortSha}\`. Moved to a newer diff line.`
      : reason === "duplicate"
        ? `**GoodHunch · ${tool}** · Superseded on \`${shortSha}\`. Duplicate thread.`
        : reason === "superseded"
          ? `**GoodHunch · ${tool}** · Superseded on \`${shortSha}\`. See current review comments on this file.`
          : `**GoodHunch · ${tool}** · Resolved on \`${shortSha}\`. No longer reported.`;
  const lines = [
    resolvedInlineMarker(tool, key),
    headline,
    ...(withoutSuggestions !== ""
      ? ["", "<details><summary>Previous finding</summary>", "", withoutSuggestions, "", "</details>"]
      : []),
  ];
  return fitMarkdown(lines.join("\n"), GITHUB_MARKDOWN_LIMIT - 200, "Resolved comment truncated.");
}

/** Publishes a GitHub Commit Status on `sha`. */
export async function publishCommitStatus(options: CommitStatusOptions): Promise<CommitStatusOutcome> {
  assertRepo(options.repo);
  assertSha(options.sha);
  const context = flatten(options.context).trim();
  if (context === "" || context.length > 255 || CONTROL_CHARS.test(context)) {
    throw new GitHubFeedbackError(`status context is invalid: ${JSON.stringify(options.context)}`);
  }
  const description = clipText(options.description, COMMIT_STATUS_DESCRIPTION_LIMIT);
  const targetUrl = options.targetUrl !== undefined && options.targetUrl !== null ? safeUrl(options.targetUrl) : null;
  const payload: Record<string, string> = {
    state: options.state,
    context,
    description,
    ...(targetUrl !== null ? { target_url: targetUrl } : {}),
  };
  const res = await options.gh(["api", "--method", "POST", `repos/${options.repo}/statuses/${options.sha}`, "--input", "-"], {
    input: JSON.stringify(payload),
  });
  if (res.code !== 0) {
    if (options.bestEffort === true && isPermissionError(res.stderr)) {
      return { action: "skipped", reason: "forbidden", message: res.stderr.trim().slice(0, 300) };
    }
    throw new GitHubFeedbackError(`gh api POST statuses exited ${res.code}: ${res.stderr.trim().slice(0, 300)}`);
  }
  let id: number | null = null;
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (isRecord(parsed) && typeof parsed.id === "number") id = parsed.id;
  } catch {
    // Non-fatal: the status was created even if stdout was empty.
  }
  return { action: "published", id, state: options.state, context, description };
}

/**
 * Publishes a named GitHub Check Run on `headSha`, batching annotations across follow-up PATCH
 * calls when more than 50 annotations are provided.
 */
export async function publishCheckRun(options: CheckRunOptions): Promise<CheckRunOutcome> {
  assertRepo(options.repo);
  assertSha(options.headSha, "headSha");
  const name = flatten(options.name).trim();
  if (name === "" || name.length > 255 || CONTROL_CHARS.test(name)) {
    throw new GitHubFeedbackError(`check run name is invalid: ${JSON.stringify(options.name)}`);
  }
  const title = clipText(options.title, 255) || name;
  const all = (options.annotations ?? []).slice(0, MAX_CHECK_RUN_TOTAL_ANNOTATIONS);
  const dropped = (options.annotations?.length ?? 0) - all.length;
  const note = dropped > 0 ? `\n\n${dropped} more annotations are in the JSON report artifact.\n` : "";
  const summary = fitMarkdown(`${options.summary}${note}`, GITHUB_MARKDOWN_LIMIT, "Summary truncated. See the JSON report artifact.");
  const detailsUrl = options.detailsUrl !== undefined && options.detailsUrl !== null ? safeUrl(options.detailsUrl) : null;

  const firstBatch = all.slice(0, CHECK_RUN_ANNOTATION_LIMIT);
  const payload: Record<string, unknown> = {
    name,
    head_sha: options.headSha,
    status: "completed",
    conclusion: options.conclusion,
    ...(detailsUrl !== null ? { details_url: detailsUrl } : {}),
    output: {
      title,
      summary,
      annotations: firstBatch,
    },
  };
  const res = await options.gh(["api", "--method", "POST", `repos/${options.repo}/check-runs`, "--input", "-"], {
    input: JSON.stringify(payload),
  });
  if (res.code !== 0) {
    if (options.bestEffort === true && isPermissionError(res.stderr)) {
      return { action: "skipped", reason: "forbidden", message: res.stderr.trim().slice(0, 300) };
    }
    throw new GitHubFeedbackError(`gh api POST check-runs exited ${res.code}: ${res.stderr.trim().slice(0, 300)}`);
  }
  let id: number | null = null;
  let htmlUrl: string | null = null;
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (isRecord(parsed)) {
      if (typeof parsed.id === "number") id = parsed.id;
      if (typeof parsed.html_url === "string") htmlUrl = parsed.html_url;
    }
  } catch {
    // Ignore non-JSON stdout; creation already succeeded.
  }

  let uploaded = firstBatch.length;
  let partialError: string | null = null;
  if (all.length > CHECK_RUN_ANNOTATION_LIMIT) {
    if (id === null) {
      partialError = "check run response had no numeric id for follow-up annotation batches";
    } else {
      for (let offset = CHECK_RUN_ANNOTATION_LIMIT; offset < all.length; offset += CHECK_RUN_ANNOTATION_LIMIT) {
        const batch = all.slice(offset, offset + CHECK_RUN_ANNOTATION_LIMIT);
        const patch = await options.gh(["api", "--method", "PATCH", `repos/${options.repo}/check-runs/${id}`, "--input", "-"], {
          input: JSON.stringify({ output: { title, summary, annotations: batch } }),
        });
        if (patch.code !== 0) {
          partialError = `gh api PATCH check-runs/${id} exited ${patch.code}: ${patch.stderr.trim().slice(0, 300)}`;
          break;
        }
        uploaded += batch.length;
      }
    }
  }
  if (partialError !== null) {
    if (options.bestEffort === true) {
      return {
        action: "partial",
        id,
        htmlUrl,
        annotations: uploaded,
        totalAnnotations: all.length,
        message: partialError,
      };
    }
    throw new GitHubFeedbackError(`check run uploaded ${uploaded} of ${all.length} annotations (${partialError})`);
  }
  return { action: "published", id, htmlUrl, annotations: uploaded };
}

interface ExistingThread {
  readonly threadId: string | null;
  readonly commentId: string | null;
  readonly commentNodeId: string | null;
  readonly key: string;
  readonly path: string;
  readonly line: number | null;
  readonly side: "RIGHT" | "LEFT" | null;
  readonly body: string;
  readonly isResolved: boolean;
  readonly isOutdated: boolean;
}

interface ExistingThreadsLookup {
  readonly headSha: string | null;
  readonly threads: readonly ExistingThread[];
}

function parseCommentId(value: unknown): string | null {
  if (typeof value === "string") return DECIMAL_ID.test(value) ? value : null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

function graphqlAuthorMatches(authorObj: unknown, expected: string): boolean {
  if (!isRecord(authorObj) || typeof authorObj.login !== "string") return false;
  const login = authorObj.login;
  if (login === expected) return true;
  if (expected.endsWith("[bot]") && authorObj.__typename === "Bot" && `${login}[bot]` === expected) return true;
  return false;
}

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          diffSide
          comments(first: 1) {
            nodes {
              id
              fullDatabaseId
              body
              author { __typename login }
            }
          }
        }
      }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const UPDATE_COMMENT_MUTATION = `mutation($commentId: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $commentId, body: $body }) {
    pullRequestReviewComment { id }
  }
}`;

const LIVE_HEAD_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
    }
  }
}`;

function graphqlErrorSummary(res: { readonly code: number; readonly stdout: string; readonly stderr: string }): string {
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (isRecord(parsed) && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      return parsed.errors
        .map((e) => (isRecord(e) ? [e.type, e.message].filter((v) => typeof v === "string").join(": ") : String(e)))
        .join("; ")
        .slice(0, 300);
    }
  } catch {
    // Fall through to stderr/stdout.
  }
  return (res.stderr || res.stdout).trim().slice(0, 300);
}

async function fetchLiveHeadSha(gh: GhExec, repo: string, number: number): Promise<string | null> {
  const [owner, name] = repo.split("/");
  if (owner !== undefined && name !== undefined) {
    const res = await gh([
      "api",
      "graphql",
      "-f",
      `query=${LIVE_HEAD_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ]);
    if (res.code === 0) {
      try {
        const parsed: unknown = JSON.parse(res.stdout);
        const data = isRecord(parsed) && !Array.isArray(parsed.errors) && isRecord(parsed.data) ? parsed.data : null;
        const repoNode = data && isRecord(data.repository) ? data.repository : null;
        const prNode = repoNode && isRecord(repoNode.pullRequest) ? repoNode.pullRequest : null;
        if (typeof prNode?.headRefOid === "string" && FULL_SHA.test(prNode.headRefOid)) {
          return prNode.headRefOid;
        }
      } catch {
        // Fall through to REST lookup.
      }
    }
  }
  const prRes = await gh(["api", `repos/${repo}/pulls/${number}`, "--jq", ".head.sha"]);
  if (prRes.code !== 0) return null;
  const candidate = prRes.stdout.trim();
  return FULL_SHA.test(candidate) ? candidate : null;
}

async function fetchExistingThreadsGraphQL(
  gh: GhExec,
  tool: StickyTool,
  repo: string,
  number: number,
  author: string,
  expectedHeadSha: string,
): Promise<ExistingThreadsLookup | null> {
  const [owner, name] = repo.split("/");
  if (owner === undefined || name === undefined) return null;
  const out: ExistingThread[] = [];
  let headSha: string | null = null;
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${REVIEW_THREADS_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
      ...(cursor !== null ? ["-f", `after=${cursor}`] : []),
    ];
    const res = await gh(args);
    if (res.code !== 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return null;
    }
    if (!isRecord(parsed) || Array.isArray(parsed.errors)) return null;
    const data = isRecord(parsed.data) ? parsed.data : null;
    const repoNode = data && isRecord(data.repository) ? data.repository : null;
    const prNode = repoNode && isRecord(repoNode.pullRequest) ? repoNode.pullRequest : null;
    const conn = prNode && isRecord(prNode.reviewThreads) ? prNode.reviewThreads : null;
    if (conn === null || !Array.isArray(conn.nodes)) return null;
    if (typeof prNode?.headRefOid !== "string" || !FULL_SHA.test(prNode.headRefOid)) return null;
    if (prNode.headRefOid !== expectedHeadSha || (headSha !== null && prNode.headRefOid !== headSha)) {
      return { headSha: prNode.headRefOid, threads: out };
    }
    headSha = prNode.headRefOid;

    for (const node of conn.nodes) {
      if (!isRecord(node) || typeof node.id !== "string" || typeof node.path !== "string" || typeof node.isResolved !== "boolean") continue;
      const commentsObj = isRecord(node.comments) ? node.comments : null;
      const commentsConn = commentsObj !== null && Array.isArray(commentsObj.nodes) ? commentsObj.nodes : [];
      const root = commentsConn[0];
      if (!isRecord(root) || typeof root.body !== "string") continue;
      if (!graphqlAuthorMatches(root.author, author)) continue;
      const marker = parseInlineMarker(tool, root.body);
      if (marker === null) continue;
      const commentId = parseCommentId(root.fullDatabaseId);
      const commentNodeId = typeof root.id === "string" && root.id !== "" ? root.id : null;
      const side = node.diffSide === "LEFT" || node.diffSide === "RIGHT" ? node.diffSide : null;
      const line = typeof node.line === "number" ? node.line : typeof node.originalLine === "number" ? node.originalLine : null;
      out.push({
        threadId: node.id,
        commentId,
        commentNodeId,
        key: marker.key,
        path: node.path,
        line,
        side,
        body: root.body,
        isResolved: node.isResolved || marker.resolved,
        isOutdated: node.isOutdated === true,
      });
    }
    const pageInfo = isRecord(conn.pageInfo) ? conn.pageInfo : null;
    if (pageInfo?.hasNextPage === true && typeof pageInfo.endCursor === "string") {
      cursor = pageInfo.endCursor;
    } else {
      break;
    }
  }
  return { headSha, threads: out };
}

async function fetchExistingThreadsRest(
  gh: GhExec,
  tool: StickyTool,
  repo: string,
  number: number,
  author: string,
): Promise<ExistingThreadsLookup> {
  const prRes = await gh(["api", `repos/${repo}/pulls/${number}`, "--jq", ".head.sha"]);
  if (prRes.code !== 0) {
    throw new GitHubFeedbackError(`gh api pulls/${number} exited ${prRes.code}: ${prRes.stderr.trim().slice(0, 300)}`);
  }
  const candidate = prRes.stdout.trim();
  if (!FULL_SHA.test(candidate)) {
    throw new GitHubFeedbackError(`gh api pulls/${number} did not return a valid head SHA`);
  }
  const headSha = candidate;

  const res = await gh(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/comments?per_page=100`]);
  if (res.code !== 0) {
    throw new GitHubFeedbackError(`gh api pulls/${number}/comments exited ${res.code}: ${res.stderr.trim().slice(0, 300)}`);
  }
  let pages: unknown;
  try {
    pages = JSON.parse(res.stdout);
  } catch {
    throw new GitHubFeedbackError("gh api returned pull request review comments that aren't JSON");
  }
  if (!Array.isArray(pages)) throw new GitHubFeedbackError("gh api returned review comments that aren't a list of pages");
  const out: ExistingThread[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) continue;
    for (const c of page) {
      if (
        !isRecord(c) ||
        typeof c.body !== "string" ||
        typeof c.path !== "string" ||
        !isRecord(c.user) ||
        c.user.login !== author ||
        (c.in_reply_to_id !== undefined && c.in_reply_to_id !== null)
      ) {
        continue;
      }
      const marker = parseInlineMarker(tool, c.body);
      if (marker === null) continue;
      const commentId = parseCommentId(c.id);
      const commentNodeId = typeof c.node_id === "string" && c.node_id !== "" ? c.node_id : null;
      const side = c.side === "LEFT" || c.side === "RIGHT" ? c.side : null;
      const line = typeof c.line === "number" ? c.line : null;
      out.push({
        threadId: null,
        commentId,
        commentNodeId,
        key: marker.key,
        path: c.path,
        line,
        side,
        body: c.body,
        isResolved: marker.resolved,
        isOutdated: line === null,
      });
    }
  }
  return { headSha, threads: out };
}

function normalizeInlineComment(tool: StickyTool, c: InlineCommentInput): InlineCommentInput & { readonly fullBody: string } {
  if (!INLINE_KEY.test(c.key)) throw new GitHubFeedbackError(`inline comment key is invalid: ${JSON.stringify(c.key)}`);
  assertRelPath(c.path);
  if (!Number.isInteger(c.line) || c.line < 1) throw new GitHubFeedbackError(`inline comment line must be >= 1, got ${c.line}`);
  if (c.startLine !== undefined && (!Number.isInteger(c.startLine) || c.startLine < 1 || c.startLine > c.line)) {
    throw new GitHubFeedbackError(`inline comment startLine must be in [1, ${c.line}], got ${c.startLine}`);
  }
  const tag = inlineMarker(tool, c.key);
  const raw = c.body.startsWith(tag) ? c.body : `${tag}\n${c.body}`;
  const fullBody = fitMarkdown(raw, GITHUB_MARKDOWN_LIMIT - 200, "Comment truncated. See the GoodHunch summary.");
  return { ...c, fullBody };
}

async function editExistingComment(
  gh: GhExec,
  repo: string,
  active: ExistingThread,
  body: string,
): Promise<{ readonly ok: boolean; readonly forbidden: boolean; readonly error: string }> {
  if (active.commentId !== null) {
    const patch = await gh(["api", "--method", "PATCH", `repos/${repo}/pulls/comments/${active.commentId}`, "--input", "-"], {
      input: JSON.stringify({ body }),
    });
    if (patch.code === 0) return { ok: true, forbidden: false, error: "" };
    return {
      ok: false,
      forbidden: isPermissionError(patch.stderr),
      error: `gh api PATCH pulls/comments/${active.commentId} exited ${patch.code}: ${patch.stderr.trim().slice(0, 300)}`,
    };
  }
  if (active.commentNodeId !== null) {
    const res = await gh([
      "api",
      "graphql",
      "-f",
      `query=${UPDATE_COMMENT_MUTATION}`,
      "-f",
      `commentId=${active.commentNodeId}`,
      "-f",
      `body=${body}`,
    ]);
    if (res.code === 0) {
      try {
        const parsed: unknown = JSON.parse(res.stdout);
        if (!isRecord(parsed) || !Array.isArray(parsed.errors) || parsed.errors.length === 0) {
          return { ok: true, forbidden: false, error: "" };
        }
        const msg = JSON.stringify(parsed.errors).slice(0, 300);
        return { ok: false, forbidden: isPermissionError(msg), error: `graphql updatePullRequestReviewComment failed: ${msg}` };
      } catch {
        return { ok: false, forbidden: false, error: "graphql updatePullRequestReviewComment returned non-JSON" };
      }
    }
    return {
      ok: false,
      forbidden: isPermissionError(res.stderr),
      error: `gh api graphql updatePullRequestReviewComment exited ${res.code}: ${res.stderr.trim().slice(0, 300)}`,
    };
  }
  return { ok: false, forbidden: false, error: `existing comment for key ${active.key} has no REST or GraphQL id` };
}

/**
 * Syncs GoodHunch inline PR review comments without spamming:
 * - Verifies the live PR head still matches `headSha` before mutating threads.
 * - Matches existing open threads against the full findings set so active threads outside the
 *   new-comment cap are never resolved.
 * - Unchanged findings on the same diff line are skipped; updated ones edit in place.
 * - New findings post together as a single `COMMENT` review batch.
 * - Cleared threads and replaced moved threads auto-resolve via GraphQL only after publishing
 *   succeeds (and never when `resolveOutdated` is false).
 * Refuses `sec-triage` outright because security triage never posts to public PR threads.
 */
export async function syncInlineReview(options: InlineReviewOptions): Promise<InlineReviewOutcome> {
  const { gh, tool, repo, number, headSha, author } = options;
  if ((tool as string) === "sec-triage") throw new GitHubFeedbackError("sec-triage never posts inline review comments");
  assertRepo(repo);
  if (!Number.isInteger(number) || number < 1) throw new GitHubFeedbackError(`number must be a positive whole number, got ${number}`);
  assertSha(headSha, "headSha");
  if (!LOGIN.test(author)) throw new GitHubFeedbackError(`author must be a GitHub login, got ${JSON.stringify(author)}`);

  const cap = Math.max(1, Math.min(options.maxComments ?? DEFAULT_MAX_INLINE_COMMENTS, HARD_MAX_INLINE_COMMENTS));
  const seenKeys = new Set<string>();
  const deduped: (InlineCommentInput & { readonly fullBody: string })[] = [];
  for (const item of options.comments) {
    if (seenKeys.has(item.key)) continue;
    seenKeys.add(item.key);
    deduped.push(normalizeInlineComment(tool, item));
  }
  const allByKey = new Map(deduped.map((w) => [w.key, w] as const));

  let lookup: ExistingThreadsLookup;
  try {
    const gql = await fetchExistingThreadsGraphQL(gh, tool, repo, number, author, headSha);
    lookup = gql !== null ? gql : await fetchExistingThreadsRest(gh, tool, repo, number, author);
  } catch (err) {
    if (options.bestEffort === true && err instanceof GitHubFeedbackError && isPermissionError(err.message)) {
      return { action: "skipped", reason: "forbidden", message: err.message };
    }
    throw err;
  }

  if (lookup.headSha === null || lookup.headSha !== headSha) {
    return {
      action: "skipped",
      reason: "stale-head",
      message:
        lookup.headSha === null
          ? "pull request head could not be verified"
          : `pull request head moved to ${lookup.headSha.slice(0, 12)} (analyzed ${headSha.slice(0, 12)})`,
    };
  }

  const activeByKey = new Map<string, ExistingThread>();
  const duplicateActive: ExistingThread[] = [];
  const movedThreads: ExistingThread[] = [];
  const clearedThreads: ExistingThread[] = [];
  for (const thread of lookup.threads) {
    if (thread.isResolved) continue;
    const match = allByKey.get(thread.key);
    if (match === undefined) {
      clearedThreads.push(thread);
      continue;
    }
    const sameAnchor =
      !thread.isOutdated &&
      thread.path === match.path &&
      thread.line === match.line &&
      (thread.side === null || thread.side === match.side);
    if (sameAnchor) {
      if (!activeByKey.has(thread.key)) activeByKey.set(thread.key, thread);
      else duplicateActive.push(thread);
    } else {
      movedThreads.push(thread);
    }
  }

  const missingFromActive = deduped.filter((item) => !activeByKey.has(item.key));
  const remainingSlots = Math.max(0, cap - activeByKey.size);
  const toCreate = missingFromActive.slice(0, remainingSlots);
  const overflow = Math.max(0, missingFromActive.length - toCreate.length);

  let unchanged = 0;
  let updated = 0;
  for (const [key, active] of activeByKey) {
    const item = allByKey.get(key)!;
    if (active.body === item.fullBody) {
      unchanged++;
      continue;
    }
    const edit = await editExistingComment(gh, repo, active, item.fullBody);
    if (!edit.ok) {
      if (options.bestEffort === true && edit.forbidden) {
        return { action: "skipped", reason: "forbidden", message: edit.error };
      }
      if (options.bestEffort === true && active.commentId === null && active.commentNodeId === null) {
        unchanged++;
        continue;
      }
      throw new GitHubFeedbackError(edit.error);
    }
    updated++;
  }

  let created = 0;
  let reviewId: number | null = null;
  const createdKeys = new Set<string>();
  if (toCreate.length > 0) {
    const baseBody = options.reviewBody?.trim() ?? `**GoodHunch · ${tool}**`;
    const body =
      overflow > 0
        ? `${baseBody}\n\n${overflow} additional ${overflow === 1 ? "finding is" : "findings are"} listed in the check run and job summary.`
        : baseBody;
    const payload = {
      commit_id: headSha,
      event: "COMMENT",
      body,
      comments: toCreate.map((c) => ({
        path: c.path,
        line: c.line,
        side: c.side,
        ...(c.startLine !== undefined && c.startLine < c.line
          ? { start_line: c.startLine, start_side: c.startSide ?? c.side }
          : {}),
        body: c.fullBody,
      })),
    };
    const post = await gh(["api", "--method", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"], {
      input: JSON.stringify(payload),
    });
    if (post.code !== 0) {
      if (options.bestEffort === true && isPermissionError(post.stderr)) {
        return { action: "skipped", reason: "forbidden", message: post.stderr.trim().slice(0, 300) };
      }
      if (options.bestEffort === true && isUnprocessableError(post.stderr)) {
        return { action: "skipped", reason: "unprocessable", message: post.stderr.trim().slice(0, 300) };
      }
      throw new GitHubFeedbackError(`gh api POST pulls/${number}/reviews exited ${post.code}: ${post.stderr.trim().slice(0, 300)}`);
    }
    created = toCreate.length;
    for (const item of toCreate) createdKeys.add(item.key);
    try {
      const parsed: unknown = JSON.parse(post.stdout);
      if (isRecord(parsed) && typeof parsed.id === "number") reviewId = parsed.id;
    } catch {
      // Ignore non-JSON response.
    }
  }

  let resolved = 0;
  let markedResolved = 0;
  let resolveSkipped = 0;
  if (options.resolveOutdated !== false) {
    const prefixes = options.resolveKeyPrefixes;
    const prefixAllows = (key: string) =>
      prefixes === undefined ? true : prefixes.some((p) => p !== "" && key.startsWith(p));
    // When any replacement overflowed the cap, retain unmatched threads so a line-moved finding
    // whose fingerprint changed isn't closed while its replacement couldn't post.
    const eligibleCleared = overflow === 0 ? clearedThreads.filter((t) => prefixAllows(t.key)) : [];
    const createdPaths = new Set(toCreate.map((c) => c.path));
    const toResolve: { readonly thread: ExistingThread; readonly reason: "cleared" | "moved" | "duplicate" | "superseded" }[] = [
      ...eligibleCleared.map((thread) => ({
        thread,
        reason: createdPaths.has(thread.path) ? ("superseded" as const) : ("cleared" as const),
      })),
      ...duplicateActive.map((thread) => ({ thread, reason: "duplicate" as const })),
      ...movedThreads
        .filter((t) => activeByKey.has(t.key) || createdKeys.has(t.key))
        .map((thread) => ({ thread, reason: "moved" as const })),
    ];
    let resolveForbidden = false;
    for (let i = 0; i < toResolve.length; i++) {
      const { thread, reason } = toResolve[i]!;
      if (thread.threadId === null) {
        resolveSkipped++;
        continue;
      }
      const liveHead = await fetchLiveHeadSha(gh, repo, number);
      if (liveHead !== headSha) {
        if (created === 0 && updated === 0 && resolved === 0 && markedResolved === 0) {
          return {
            action: "skipped",
            reason: "stale-head",
            message:
              liveHead === null
                ? "pull request head could not be re-verified before resolving threads"
                : `pull request head moved to ${liveHead.slice(0, 12)} before resolving threads`,
          };
        }
        resolveSkipped += toResolve.length - i;
        break;
      }
      if (!resolveForbidden) {
        const res = await gh([
          "api",
          "graphql",
          "-f",
          `query=${RESOLVE_THREAD_MUTATION}`,
          "-f",
          `threadId=${thread.threadId}`,
        ]);
        let ok = false;
        if (res.code === 0) {
          try {
            const parsed: unknown = JSON.parse(res.stdout);
            const hasErrors = isRecord(parsed) && Array.isArray(parsed.errors) && parsed.errors.length > 0;
            const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null;
            const payload = data && isRecord(data.resolveReviewThread) ? data.resolveReviewThread : null;
            const resolvedThread = payload && isRecord(payload.thread) ? payload.thread : null;
            if (!hasErrors && resolvedThread?.isResolved === true) ok = true;
          } catch {
            ok = false;
          }
        }
        if (ok) {
          resolved++;
          continue;
        }
        const errMsg = graphqlErrorSummary(res);
        if (!isResolvePermissionDenied(errMsg)) {
          resolveSkipped++;
          continue;
        }
        // GitHub's GraphQL resolveReviewThread requires contents: write in addition to pull-requests: write.
        // On least-privilege GITHUB_TOKEN runs, keep threads open and non-destructively mark the bot's own
        // comment resolved so human replies and thread history are never deleted.
        resolveForbidden = true;
        const recheckHead = await fetchLiveHeadSha(gh, repo, number);
        if (recheckHead !== headSha) {
          if (created === 0 && updated === 0 && resolved === 0 && markedResolved === 0) {
            return {
              action: "skipped",
              reason: "stale-head",
              message:
                recheckHead === null
                  ? "pull request head could not be re-verified before marking threads resolved"
                  : `pull request head moved to ${recheckHead.slice(0, 12)} before marking threads resolved`,
            };
          }
          resolveSkipped += toResolve.length - i;
          break;
        }
      }

      const resolvedBody = buildResolvedCommentBody(tool, thread.key, thread.body, headSha, reason);
      const edit = await editExistingComment(gh, repo, thread, resolvedBody);
      if (edit.ok) {
        markedResolved++;
      } else {
        resolveSkipped++;
      }
    }
  }

  const changed = created > 0 || updated > 0 || resolved > 0 || markedResolved > 0;
  return {
    action: changed ? "synced" : "noop",
    created,
    updated,
    unchanged,
    resolved,
    markedResolved,
    resolveSkipped,
    overflow,
    reviewId,
  };
}
