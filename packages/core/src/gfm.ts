/**
 * Building blocks for the GitHub Flavored Markdown that goodhunch writes to job summaries, check
 * runs, and opt-in sticky comments. Every surface is a fixed template filled with deterministic
 * values and model scores. Nothing here writes model-generated prose.
 *
 * Any string that comes from a repository, a report, or a pull request goes through `code`,
 * `tcode`, `text`, `ttext`, `htmlCode`, or `escapeHtml` before it reaches Markdown. Those escape
 * table pipes, backticks, HTML, `@` mentions, `#` issue references, and autolinks.
 */

const ZWSP = "\u200B";

/** GitHub caps a check run summary, a comment body, and a job summary step at 65,535 characters or so. */
export const GITHUB_MARKDOWN_LIMIT = 65_535;
/** The Checks API takes at most 50 annotations per request. */
export const CHECK_RUN_ANNOTATION_LIMIT = 50;

/** Folds line breaks, including the Unicode separators, into single spaces. */
export function flatten(value: string): string {
  return value.replace(/[\r\n\u2028\u2029\u0085]+/g, " ");
}

function clip(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

function codeSpan(value: string, max: number, inTable: boolean): string {
  let flat = clip(flatten(value), max);
  if (flat.trim() === "") return "(empty)";
  if (inTable) flat = flat.replace(/\|/g, "\\|");
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = longest > 0 || flat.startsWith(" ") || flat.endsWith(" ");
  return pad ? `${fence} ${flat} ${fence}` : `${fence}${flat}${fence}`;
}

/**
 * A code span for repo-controlled text outside a table. GitHub links no mention, issue reference,
 * or URL inside a code span, and renders no HTML there. Line breaks fold into spaces, and the
 * value is clipped to `max` characters.
 */
export function code(value: string, max = 300): string {
  return codeSpan(value, max, false);
}

/** `code` for a table cell. A pipe inside a code span still splits a GFM table cell, so it is escaped. */
export function tcode(value: string, max = 300): string {
  return codeSpan(value, max, true);
}

/** Escapes `&`, `<`, `>`, `"`, and `'` for HTML text and attribute values. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A `<code>` element for HTML blocks such as `<summary>`. GitHub links no mention or reference inside it. */
export function htmlCode(value: string, max = 200): string {
  return `<code>${escapeHtml(clip(flatten(value), max))}</code>`;
}

function breakAutolinks(value: string): string {
  return value
    .replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWSP}`)
    .replace(/#(?=[0-9])/g, `#${ZWSP}`)
    .replace(/\b(GH)-(?=[0-9])/gi, `$1-${ZWSP}`)
    .replace(/:\/\//g, `:${ZWSP}//`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`)
    .replace(/\b(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}\b/gi, (m) => `${m.slice(0, 6)}${ZWSP}${m.slice(6)}`);
}

/**
 * Inline Markdown text for repo-controlled strings that read better outside a code span. It
 * escapes Markdown punctuation and HTML, and breaks mentions, issue and commit references, and
 * autolinks with a zero-width space.
 */
export function text(value: string, max = 300): string {
  return escapeHtml(breakAutolinks(clip(flatten(value), max)).replace(/[\\`*_{}[\]()#+!|~-]/g, (ch) => `\\${ch}`));
}

/** `text` for a table cell. `text` already escapes pipes, so this only names the use. */
export const ttext = text;

/**
 * Percent-escapes `%`, CR, and LF, so a value can't end a workflow command line or start a new one.
 */
export function escapeLogData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/**
 * Breaks every legacy `##[` and every `::` in text bound for stdout or stderr, so no line reads as a
 * workflow command wherever the marker sits. Line breaks are kept, so a Markdown report keeps its lines.
 */
export function neutralizeLog(value: string): string {
  return value.replace(/#(?=#\[)/g, "%23").replace(/:(?=:)/g, "%3A");
}

const GITHUB_HOSTS = new Set(["github.com", "raw.githubusercontent.com", "api.github.com"]);

/**
 * Returns the URL with characters that end a Markdown link or an HTML attribute percent-escaped,
 * or null when it isn't an https URL. `data:`, `javascript:`, and plain http never pass. With
 * `githubOnly`, the host must be github.com or raw.githubusercontent.com, or the `server` origin.
 */
export function safeUrl(url: string, options: { readonly githubOnly?: boolean; readonly server?: string } = {}): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
  if (options.githubOnly === true) {
    const server = options.server !== undefined ? safeOrigin(options.server) : null;
    if (!GITHUB_HOSTS.has(parsed.hostname) && (server === null || parsed.origin !== server)) return null;
  }
  return url.replace(/[\s()<>"'\\`]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function safeOrigin(server: string): string | null {
  try {
    const u = new URL(server);
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** A Markdown link. The label must already be escaped. An unsafe URL drops the link and keeps the label. */
export function link(label: string, url: string | null): string {
  const safe = url === null ? null : safeUrl(url);
  return safe === null ? label : `[${label}](${safe})`;
}

/** Where a run lives on GitHub. Every field is optional, and a missing one drops the links that need it. */
export interface RunContext {
  /** Defaults to https://github.com. */
  readonly server?: string;
  /** `owner/repo`. */
  readonly repo?: string;
  readonly headSha?: string;
  readonly runId?: string;
  /** The pull request or issue number. */
  readonly number?: number;
}

const REPO_SLUG = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{7,64}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;

function origin(ctx: RunContext): string {
  return (ctx.server !== undefined ? safeOrigin(ctx.server) : null) ?? "https://github.com";
}

function repoBase(ctx: RunContext): string | null {
  if (ctx.repo === undefined || !REPO_SLUG.test(ctx.repo) || ctx.repo.split("/").some((p) => p === "." || p === "..")) return null;
  return `${origin(ctx)}/${ctx.repo}`;
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

/** `blob/<sha>/<path>#Lnn` or `#Lnn-Lmm`, or null when the context lacks a repo or a commit. */
export function blobUrl(ctx: RunContext, path: string, line?: number | null, endLine?: number | null): string | null {
  const base = repoBase(ctx);
  if (base === null || ctx.headSha === undefined || !SHA.test(ctx.headSha)) return null;
  if (path === "" || path.startsWith("/") || path.split("/").some((p) => p === ".." || p === "." || p === "")) return null;
  const anchor =
    line === undefined || line === null || !Number.isInteger(line) || line < 1
      ? ""
      : endLine !== undefined && endLine !== null && Number.isInteger(endLine) && endLine > line
        ? `#L${line}-L${endLine}`
        : `#L${line}`;
  return `${base}/blob/${ctx.headSha}/${encodePath(path)}${anchor}`;
}

/** The run page, or its artifacts section with `#artifacts`. */
export function runUrl(ctx: RunContext, fragment = ""): string | null {
  const base = repoBase(ctx);
  if (base === null || ctx.runId === undefined || !RUN_ID.test(ctx.runId)) return null;
  return `${base}/actions/runs/${ctx.runId}${fragment}`;
}

/** A URL under the repository, such as `security/advisories/new`, or null without a repo. */
export function repoUrl(ctx: RunContext, rest: string): string | null {
  const base = repoBase(ctx);
  return base === null ? null : `${base}/${rest.replace(/^\/+/, "")}`;
}

/** A `path:line` code span that links to the line at the head commit when the context allows it. */
export function fileRef(ctx: RunContext, path: string, line?: number | null, options: { readonly table?: boolean; readonly endLine?: number | null } = {}): string {
  const label = `${path}${line !== undefined && line !== null ? `:${line}` : ""}`;
  const span = options.table === true ? tcode(label) : code(label);
  return link(span, blobUrl(ctx, path, line, options.endLine));
}

export type AlertKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

/** A GitHub alert block. The body lines must already be escaped Markdown. */
export function alert(kind: AlertKind, body: readonly string[]): string {
  return [`> [!${kind}]`, ...body.map((line) => (line === "" ? ">" : `> ${line}`))].join("\n");
}

export type Align = "left" | "center" | "right";

/** A GFM table. Cells must already be escaped for a table, with `tcode` or `ttext`. */
export function table(headers: readonly string[], rows: readonly (readonly string[])[], align: readonly Align[] = []): string {
  const rule = headers.map((_, i) => (align[i] === "center" ? ":-:" : align[i] === "right" ? "---:" : "---"));
  const row = (cells: readonly string[]) => `| ${headers.map((_, i) => (cells[i] ?? "").replace(/\n/g, " ")).join(" | ")} |`;
  return [row(headers), `| ${rule.join(" | ")} |`, ...rows.map(row)].join("\n");
}

/** A collapsed section. `summaryHtml` is HTML, so repo text in it goes through `htmlCode` or `escapeHtml`. */
export function details(summaryHtml: string, body: readonly string[], open = false): string {
  return [`<details${open ? " open" : ""}>`, `<summary>${summaryHtml}</summary>`, "", ...body, "", "</details>"].join("\n");
}

/** An `<img>` for an https image. Returns null for anything else, so a `data:` URI never reaches GitHub, which strips them. */
export function img(src: string, alt: string, width?: number): string | null {
  const safe = safeUrl(src);
  if (safe === null) return null;
  const w = width !== undefined && Number.isInteger(width) && width > 0 ? ` width="${width}"` : "";
  return `<img src="${escapeHtml(safe)}" alt="${escapeHtml(flatten(alt))}"${w}>`;
}

/** Small print under a horizontal rule. The parts must already be escaped. */
export function footer(parts: readonly string[]): string {
  return ["---", "", `<sub>${parts.filter((p) => p !== "").join(" · ")}</sub>`].join("\n");
}

export type MarkerTool = "docs-drift" | "supply-chain" | "sec-triage";

const MARKER_VALUE = /^[A-Za-z0-9._/#:+-]{1,200}$/;

/**
 * The hidden first line that names a surface, such as
 * `<!-- goodhunch:supply-chain:v1 pr=owner/repo#12 head=<sha> decision=human-review -->`.
 * Values outside a small safe alphabet are dropped, so the comment can't close early.
 */
export function marker(tool: MarkerTool, fields: Readonly<Record<string, string | number | null | undefined>>): string {
  const parts = Object.entries(fields)
    .filter((entry): entry is [string, string | number] => entry[1] !== null && entry[1] !== undefined)
    .map(([k, v]) => [k, String(v)] as const)
    .filter(([k, v]) => /^[a-z][a-z0-9-]{0,30}$/.test(k) && MARKER_VALUE.test(v) && !v.includes("--"))
    .map(([k, v]) => `${k}=${v}`);
  return `<!-- goodhunch:${tool}:v1${parts.length > 0 ? ` ${parts.join(" ")}` : ""} -->`;
}

/** The marker prefix that identifies one tool's comment on one pull request, whatever its head. */
export function markerPrefix(tool: MarkerTool, repo: string, number: number): string {
  return `<!-- goodhunch:${tool}:v1 pr=${repo}#${number} `;
}

/**
 * Cuts Markdown to at most `limit` characters at a line break, closes any open code fence and
 * `<details>`, and appends `note`. The same input always gives the same output.
 */
export function fitMarkdown(markdown: string, limit: number, note: string): string {
  if (markdown.length <= limit) return markdown;
  const tail = `\n\n${note}\n`;
  let budget = Math.max(0, limit - tail.length);
  for (;;) {
    let cut = markdown.slice(0, budget);
    const lastBreak = cut.lastIndexOf("\n");
    if (lastBreak > 0) cut = cut.slice(0, lastBreak);
    const closers = closersFor(cut);
    const out = `${cut}${closers.length > 0 ? `\n${closers.join("\n")}` : ""}${tail}`;
    if (out.length <= limit || budget === 0) return out.length <= limit ? out : tail.trimStart().slice(0, limit);
    budget = Math.max(0, budget - (out.length - limit) - 64);
  }
}

/** The lines that close a code fence and every `<details>` left open in `markdown`. */
function closersFor(markdown: string): string[] {
  let fence: string | null = null;
  let open = 0;
  for (const line of markdown.split("\n")) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f !== null) {
      if (fence === null) fence = f[1]!;
      else if (f[1]!.startsWith(fence[0]!) && f[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    open += (line.match(/<details[\s>]/g) ?? []).length;
    open -= (line.match(/<\/details>/g) ?? []).length;
  }
  const closers: string[] = fence !== null ? [fence] : [];
  for (let i = 0; i < Math.max(0, open); i++) closers.push("", "</details>");
  return closers;
}

/** Two decimals, or `n/a`. */
export function p2(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "n/a" : value.toFixed(2);
}

/** `$0.00235`, with at least two and at most six decimals. */
export function usd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  if (value === 0) return "$0.00";
  const fixed = value.toFixed(6).replace(/0+$/, "");
  const [whole, frac = ""] = fixed.split(".");
  return `$${whole}.${frac.padEnd(2, "0")}`;
}

/** `1 doc`, `2 docs`. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `a`, `a and b`, `a, b, and c`. */
export function series(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** Thousands separators, so 5693 becomes 5,693. */
export function count(n: number): string {
  return n.toLocaleString("en-US");
}

/** The closing statement every goodhunch surface ends its footer with. */
export const FIXED_TEMPLATE_NOTE = "Fixed template. No model-written text.";
