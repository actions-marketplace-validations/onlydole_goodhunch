import { createHash } from "node:crypto";
import { GITHUB_MARKDOWN_LIMIT, fitMarkdown, markerPrefix, type MarkerTool } from "./gfm.ts";
import { isRecord } from "./helpers.ts";

/**
 * One opt-in pull request comment per tool, kept current by editing it in place. The comment is
 * found by its hidden marker and by its author, so the module never edits or deletes a comment
 * it didn't create. sec-triage is refused outright, because its reports can concern unpublished
 * vulnerabilities and stay on maintainer-only surfaces.
 */

/** Runs `gh` with arguments and optional stdin. Tests pass a fake. */
export type GhExec = (args: readonly string[], options?: { readonly input?: string }) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

export type StickyTool = Exclude<MarkerTool, "sec-triage">;

export interface StickyAttachment {
  /** Local file to upload with `gh pr comment --attach`. */
  readonly path: string;
  readonly alt: string;
}

export interface StickyOptions {
  readonly gh: GhExec;
  readonly tool: StickyTool;
  /** `owner/repo`. */
  readonly repo: string;
  readonly number: number;
  /** The full body, which must start with this tool's marker for this pull request. */
  readonly body: string;
  /** The login the comment belongs to, such as `github-actions[bot]`. */
  readonly author: string;
  /**
   * Attach mode for a user token. The body references each file once, in order, as a Markdown
   * image `![alt](<path>)`, and `gh pr comment --attach` rewrites those references to uploaded URLs. Editing can't upload, so the module edits in
   * place only when the files match the ones already in the comment, and otherwise replaces its
   * own comment with a new one.
   */
  readonly attachments?: readonly StickyAttachment[];
  /** Reads an attachment's bytes, for the digest. Defaults to Bun.file. */
  readonly readFile?: (path: string) => Promise<Uint8Array>;
}

export type StickyOutcome =
  | { readonly action: "created"; readonly id: number | null }
  | { readonly action: "updated"; readonly id: number }
  | { readonly action: "unchanged"; readonly id: number }
  | { readonly action: "replaced"; readonly id: number | null; readonly deleted: number };

export class StickyCommentError extends Error {}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;

interface IssueComment {
  readonly id: number;
  readonly body: string;
  readonly login: string;
}

async function run(gh: GhExec, args: readonly string[], input?: string): Promise<string> {
  const result = await gh(args, input === undefined ? {} : { input });
  if (result.code !== 0) {
    throw new StickyCommentError(`gh ${args.slice(0, 3).join(" ")} exited ${result.code}: ${result.stderr.trim().slice(0, 300)}`);
  }
  return result.stdout;
}

function parseComments(stdout: string): IssueComment[] {
  let pages: unknown;
  try {
    pages = JSON.parse(stdout);
  } catch {
    throw new StickyCommentError("gh api returned comments that aren't JSON");
  }
  if (!Array.isArray(pages)) throw new StickyCommentError("gh api returned comments that aren't a list of pages");
  const out: IssueComment[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) throw new StickyCommentError("gh api returned a comments page that isn't a list");
    for (const c of page) {
      if (!isRecord(c) || typeof c.id !== "number" || typeof c.body !== "string" || !isRecord(c.user) || typeof c.user.login !== "string") continue;
      out.push({ id: c.id, body: c.body, login: c.user.login });
    }
  }
  return out;
}

/** The comments this module owns on the pull request, oldest first. */
export async function findStickyComments(gh: GhExec, tool: StickyTool, repo: string, number: number, author: string): Promise<IssueComment[]> {
  const prefix = markerPrefix(tool, repo, number);
  const stdout = await run(gh, ["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/comments?per_page=100`]);
  return parseComments(stdout)
    .filter((c) => c.login === author && c.body.startsWith(prefix))
    .sort((a, b) => a.id - b.id);
}

const ATTACHED_URL = /https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9-]+/g;
const ATTACH_DIGEST = /^<!-- goodhunch:[a-z-]+:v1 [^\n]*? attach=([0-9a-f]{16}) -->/;

async function attachmentDigest(attachments: readonly StickyAttachment[], read: (path: string) => Promise<Uint8Array>): Promise<string> {
  const hash = createHash("sha256");
  for (const a of attachments) {
    hash.update(createHash("sha256").update(await read(a.path)).digest("hex"));
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 16);
}

/** Adds a field at the end of the marker line, so the marker still starts with its `pr=` prefix. */
function withField(body: string, field: string): string {
  return body.replace(/^(<!-- goodhunch:[a-z-]+:v1 [^\n]*?) -->/, `$1 ${field} -->`);
}

/**
 * Creates the tool's comment, or edits the one it made before. Returns what it did. Throws
 * `StickyCommentError` on any `gh` failure or bad input, and never touches another author's
 * comment or a comment without this tool's marker for this pull request.
 */
export async function upsertStickyComment(options: StickyOptions): Promise<StickyOutcome> {
  const { gh, tool, repo, number, author } = options;
  if ((tool as string) === "sec-triage") throw new StickyCommentError("sec-triage never posts a public comment");
  if (!REPO.test(repo)) throw new StickyCommentError(`repo must be owner/name, got ${JSON.stringify(repo)}`);
  if (!Number.isInteger(number) || number < 1) throw new StickyCommentError(`number must be a positive whole number, got ${number}`);
  if (!LOGIN.test(author)) throw new StickyCommentError(`author must be a GitHub login, got ${JSON.stringify(author)}`);
  const prefix = markerPrefix(tool, repo, number);
  if (!options.body.startsWith(prefix)) throw new StickyCommentError(`body must start with ${prefix}`);
  let body = fitMarkdown(options.body, GITHUB_MARKDOWN_LIMIT - 200, "Comment truncated. The run's job summary has the full report.");

  const existing = await findStickyComments(gh, tool, repo, number, author);
  const mine = existing[0];
  const attachments = options.attachments ?? [];

  if (attachments.length === 0) {
    if (mine === undefined) {
      const out = await run(gh, ["api", "--method", "POST", `repos/${repo}/issues/${number}/comments`, "--input", "-"], JSON.stringify({ body }));
      return { action: "created", id: readId(out) };
    }
    if (mine.body === body) return { action: "unchanged", id: mine.id };
    await run(gh, ["api", "--method", "PATCH", `repos/${repo}/issues/comments/${mine.id}`, "--input", "-"], JSON.stringify({ body }));
    return { action: "updated", id: mine.id };
  }

  const read = options.readFile ?? (async (path: string) => new Uint8Array(await Bun.file(path).arrayBuffer()));
  const digest = await attachmentDigest(attachments, read);
  body = withField(body, `attach=${digest}`);
  if (mine !== undefined && ATTACH_DIGEST.exec(mine.body)?.[1] === digest) {
    // Same files as before, so the uploaded URLs already in the comment still show them. The
    // template references each file once and in order, so the nth URL belongs to the nth file.
    const urls = [...new Set([...mine.body.matchAll(ATTACHED_URL)].map((m) => m[0]))];
    const refs = attachments.map((a) => `](${a.path})`);
    if (urls.length === attachments.length && refs.every((r) => body.split(r).length === 2)) {
      const reused = attachments.reduce((acc, a, k) => acc.replace(`](${a.path})`, `](${urls[k]})`), body);
      if (mine.body === reused) return { action: "unchanged", id: mine.id };
      await run(gh, ["api", "--method", "PATCH", `repos/${repo}/issues/comments/${mine.id}`, "--input", "-"], JSON.stringify({ body: reused }));
      return { action: "updated", id: mine.id };
    }
  }
  const args = ["pr", "comment", String(number), "--repo", repo, "--body-file", "-"];
  for (const a of attachments) args.push("--attach", `${a.path}#${a.alt.replace(/[\r\n#]/g, " ")}`);
  const out = await run(gh, args, body);
  if (mine === undefined) return { action: "created", id: readCommentUrlId(out) };
  await run(gh, ["api", "--method", "DELETE", `repos/${repo}/issues/comments/${mine.id}`]);
  return { action: "replaced", id: readCommentUrlId(out), deleted: mine.id };
}

function readId(stdout: string): number | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isRecord(parsed) && typeof parsed.id === "number" ? parsed.id : null;
  } catch {
    return null;
  }
}

function readCommentUrlId(stdout: string): number | null {
  const m = /#issuecomment-(\d+)/.exec(stdout);
  return m === null ? null : Number(m[1]);
}

/** A `GhExec` that runs the real `gh` binary with the process environment. */
export function createGhExec(binary = "gh"): GhExec {
  return async (args, options = {}) => {
    const proc = Bun.spawn([binary, ...args], {
      stdin: options.input !== undefined ? new TextEncoder().encode(options.input) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  };
}
