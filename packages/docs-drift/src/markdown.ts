import type { NamedChunk } from "@goodhunch/core";
import { extractHtmlLinks, isHtmlDocPath, parseHtmlSections, splitHtmlSections } from "./html.ts";
import type { RepoSnapshot } from "./repo.ts";

type GlobToken =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "segment-char" | "segment-run" | "any-run" | "dirs" };

function globTokens(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      const dirs = pattern[i + 2] === "/";
      tokens.push({ kind: dirs ? "dirs" : "any-run" });
      i += dirs ? 3 : 2;
    } else {
      tokens.push(ch === "*" ? { kind: "segment-run" } : ch === "?" ? { kind: "segment-char" } : { kind: "char", char: ch });
      i++;
    }
  }
  return tokens;
}

/** A character `.` in a regular expression won't match. */
function isLineTerminator(ch: string | undefined): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

/**
 * The case folding of a non-Unicode `/i` regex, which the glob matcher used before it ran as a state
 * set. A code unit folds to its uppercase only when that is one code unit, and a non-ASCII one never
 * folds to ASCII, so dotless ı, dotted İ, and the Kelvin sign stay distinct from i and k.
 */
function canonicalize(ch: string): string {
  const upper = ch.toUpperCase();
  if (upper.length !== 1) return ch;
  return ch.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128 ? ch : upper;
}

function sameCaseless(a: string, b: string): boolean {
  return a === b || canonicalize(a) === canonicalize(b);
}

/**
 * Matches a repo path against a doc glob, case-insensitively. A double star and a slash match any
 * number of directories, `**` matches anything, `*` anything inside one segment, and `?` one
 * character in a segment. The glob runs as a set of states over one forward pass of the path, so a
 * glob full of stars costs the path length times the glob length and never backtracks.
 */
export function matchDocGlob(path: string, pattern: string): boolean {
  const normPath = path.replace(/^\.\/+/, "").replace(/^\/+/, "");
  const normPattern = pattern.trim().replace(/^\.\/+/, "").replace(/^\/+/, "");
  if (normPattern === "") return false;
  const tokens = globTokens(normPattern);
  const t = tokens.length;
  // State k waits on token k and state t accepts. State t + 1 + k sits inside the directories of a
  // dirs token k, where it has consumed at least one character and still needs a closing slash.
  let current = new Uint8Array(2 * t + 1);
  let next = new Uint8Array(2 * t + 1);
  const skipEmpty = (states: Uint8Array) => {
    for (let k = 0; k < t; k++) {
      if (states[k] !== 1) continue;
      const kind = tokens[k]!.kind;
      if (kind !== "char" && kind !== "segment-char") states[k + 1] = 1;
      if (kind === "dirs") states[t + 1 + k] = 1;
    }
  };
  current[0] = 1;
  skipEmpty(current);
  for (let i = 0; i < normPath.length; i++) {
    const ch = normPath[i]!;
    next.fill(0);
    let alive = false;
    const reach = (state: number) => {
      next[state] = 1;
      alive = true;
    };
    for (let k = 0; k < t; k++) {
      const token = tokens[k]!;
      if (current[k] === 1) {
        if (token.kind === "char" && sameCaseless(ch, token.char)) reach(k + 1);
        if (token.kind === "segment-char" && ch !== "/") reach(k + 1);
        if (token.kind === "segment-run" && ch !== "/") reach(k);
        if (token.kind === "any-run" && !isLineTerminator(ch)) reach(k);
      }
      if (token.kind === "dirs" && current[t + 1 + k] === 1) {
        if (!isLineTerminator(ch)) reach(t + 1 + k);
        if (ch === "/") reach(k + 1);
      }
    }
    if (!alive) return false;
    skipEmpty(next);
    [current, next] = [next, current];
  }
  return current[t] === 1;
}

export function isDocPath(path: string, docGlobs?: readonly string[]): boolean {
  const parts = path.split("/");
  const dirs = parts.slice(0, -1);
  if (dirs.some((p) => /^(?:testdata|__tests__)$/i.test(p))) return false;
  if (docGlobs !== undefined && docGlobs.some((glob) => matchDocGlob(path, glob))) return true;
  const base = parts.at(-1) ?? "";
  if (/^readme(?:\.[\w-]+)?\.mdx?$/i.test(base)) return true;
  if (/^(?:agents|contributing)\.md$/i.test(base)) return true;
  return /\.(?:mdx?|html?)$/i.test(base) && dirs.some((p) => p.toLowerCase() === "docs");
}

interface Fence {
  readonly char: string;
  readonly length: number;
}

/** A CommonMark fence opener. Backtick fences can't carry a backtick in their info string. */
function openingFence(line: string): Fence | null {
  const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!m) return null;
  if (m[1]![0] === "`" && m[2]!.includes("`")) return null;
  return { char: m[1]![0]!, length: m[1]!.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  return m !== null && m[1]![0] === fence.char && m[1]!.length >= fence.length;
}

/** True for each 0-based line index that sits inside a fenced code block (fence lines included). */
export function fencedLineMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let fence: Fence | null = null;
  for (const line of lines) {
    if (fence !== null) {
      mask.push(true);
      if (closesFence(line, fence)) fence = null;
    } else {
      fence = openingFence(line);
      mask.push(fence !== null);
    }
  }
  return mask;
}

export interface DocLink {
  readonly target: string;
  /** 1-based line number. */
  readonly line: number;
  readonly isImage: boolean;
}

const WHITESPACE_RE = /\s/;

/** JavaScript's `\s`, the whitespace these scanners treat as a separator. */
function isSpace(ch: string | undefined): boolean {
  return ch !== undefined && WHITESPACE_RE.test(ch);
}

/**
 * The text inside each code span on one line, CommonMark style. A run of N backticks opens a span
 * that the next run of exactly N backticks closes, and a run with no partner stays literal.
 */
function codeSpanTexts(line: string): string[] {
  const runs = backtickRuns(line);
  const texts: string[] = [];
  for (let i = line.indexOf("`"); i !== -1; ) {
    let n = 1;
    while (line[i + n] === "`") n++;
    const close = runs.closeFor(i);
    if (close !== -1) texts.push(line.slice(i + n, close));
    i = line.indexOf("`", close === -1 ? i + n : close + n);
  }
  return texts;
}

/** For each index, the next index at or after it whose character `matches` accepts, or -1. */
function nextIndexOf(text: string, matches: (ch: string) => boolean): Int32Array {
  const out = new Int32Array(text.length + 1);
  out[text.length] = -1;
  for (let i = text.length - 1; i >= 0; i--) out[i] = matches(text[i]!) ? i : out[i + 1]!;
  return out;
}

/**
 * Inline links and images on one line, `[text](target "title")` with an optional `!`. Link text runs
 * to the first unescaped `]`. Every lookup comes from tables built in one backward pass, and the part
 * after each `]` is matched once however many `[` share it, so the scan stays linear.
 */
function inlineLinks(line: string): { readonly target: string; readonly isImage: boolean }[] {
  const n = line.length;
  if (!line.includes("[")) return [];
  // textEnd[p] is the `]` that closes link text starting at p, or -1. An escape skips a character,
  // and an escape before a line terminator ends the text with no close.
  const textEnd = new Int32Array(n + 2).fill(-1);
  for (let p = n - 1; p >= 0; p--) {
    const ch = line[p]!;
    if (ch === "]") textEnd[p] = p;
    else if (ch === "\\") textEnd[p] = p + 1 < n && !isLineTerminator(line[p + 1]) ? textEnd[p + 2]! : -1;
    else textEnd[p] = textEnd[p + 1]!;
  }
  const notSpace = nextIndexOf(line, (ch) => !isSpace(ch));
  const nextGt = nextIndexOf(line, (ch) => ch === ">");
  const nextDouble = nextIndexOf(line, (ch) => ch === '"');
  const nextSingle = nextIndexOf(line, (ch) => ch === "'");
  const bareEnd = new Int32Array(n + 1);
  bareEnd[n] = n;
  for (let i = n - 1; i >= 0; i--) bareEnd[i] = line[i] === ")" || isSpace(line[i]) ? i : bareEnd[i + 1]!;
  const skipSpace = (i: number) => (i >= n || notSpace[i] === -1 ? n : notSpace[i]!);

  /** Where `\s*)` or `\s+"title"\s*)` ends after a target that ends at p, or -1. */
  const afterTarget = (p: number): number => {
    const q = skipSpace(p);
    const quote = line[q];
    if (q > p && (quote === '"' || quote === "'")) {
      const close = (quote === '"' ? nextDouble : nextSingle)[q + 1] ?? -1;
      if (close !== -1) {
        const r = skipSpace(close + 1);
        if (line[r] === ")") return r + 1;
      }
    }
    return line[q] === ")" ? q + 1 : -1;
  };
  const tails = new Map<number, { readonly target: string; readonly end: number } | null>();
  const tailAt = (close: number) => {
    const cached = tails.get(close);
    if (cached !== undefined) return cached;
    let result: { target: string; end: number } | null = null;
    if (line[close + 1] === "(") {
      const k = skipSpace(close + 2);
      if (line[k] === "<") {
        const gt = nextGt[k + 1] ?? -1;
        const end = gt > k + 1 ? afterTarget(gt + 1) : -1;
        if (end !== -1) result = { target: line.slice(k, gt + 1), end };
      }
      if (result === null && k < n && bareEnd[k]! > k) {
        const end = afterTarget(bareEnd[k]!);
        if (end !== -1) result = { target: line.slice(k, bareEnd[k]!), end };
      }
    }
    tails.set(close, result);
    return result;
  };

  const links: { target: string; isImage: boolean }[] = [];
  let pos = 0;
  for (let s = line.indexOf("["); s !== -1; s = line.indexOf("[", Math.max(s + 1, pos))) {
    const close = textEnd[s + 1]!;
    const tail = close === -1 ? null : tailAt(close);
    if (tail === null) continue;
    links.push({ target: tail.target, isImage: s > pos && line[s - 1] === "!" });
    pos = tail.end;
  }
  return links;
}

/** True when `text` holds the lowercase ASCII `word` at `at`, ignoring ASCII case only, as a regex `i` flag does. */
function asciiStartsWith(text: string, word: string, at: number): boolean {
  if (at < 0 || at + word.length > text.length) return false;
  for (let i = 0; i < word.length; i++) {
    let c = text.charCodeAt(at + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== word.charCodeAt(i)) return false;
  }
  return true;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /\w/.test(ch);
}

/**
 * Values of one attribute on raw HTML tags in a Markdown line. From each opener such as `<img`, the
 * first whitespace followed by `name = "` before the tag's `>` gives the value. `quoted` values run to
 * the next quote and need one, and other values run to whitespace or a quote. Openers and attributes
 * are each found once in a forward pass, so a line full of openers with no `>` stays linear.
 */
function tagAttributeValues(line: string, tags: readonly string[], name: string, quoted: boolean): string[] {
  if (!line.includes("<")) return [];
  const n = line.length;
  const nextQuote = nextIndexOf(line, (ch) => ch === '"' || ch === "'");
  const attrs: { at: number; value: string; end: number }[] = [];
  for (let w = 0; w < n; w++) {
    if (!isSpace(line[w]) || !asciiStartsWith(line, name, w + 1)) continue;
    let k = w + 1 + name.length;
    while (isSpace(line[k])) k++;
    if (line[k] !== "=") continue;
    k++;
    while (isSpace(line[k])) k++;
    if (line[k] !== '"' && line[k] !== "'") continue;
    const start = k + 1;
    if (quoted) {
      const end = nextQuote[start] ?? -1;
      if (end > start) attrs.push({ at: w, value: line.slice(start, end), end: end + 1 });
    } else {
      let end = start;
      while (end < n && line[end] !== '"' && line[end] !== "'" && !isSpace(line[end])) end++;
      if (end > start) attrs.push({ at: w, value: line.slice(start, end), end });
    }
  }
  if (attrs.length === 0) return [];
  const nextGt = nextIndexOf(line, (ch) => ch === ">");
  const values: string[] = [];
  let pos = 0;
  let a = 0;
  for (let o = line.indexOf("<"); o !== -1; o = line.indexOf("<", Math.max(o + 1, pos))) {
    const tag = tags.find((t) => asciiStartsWith(line, t, o + 1) && !isWordChar(line[o + 1 + t.length]));
    if (tag === undefined) continue;
    const from = o + 1 + tag.length;
    while (a < attrs.length && attrs[a]!.at < from) a++;
    if (a === attrs.length) break;
    const gt = nextGt[from] ?? -1;
    const attr = attrs[a]!;
    if (gt !== -1 && attr.at > gt) continue;
    values.push(attr.value);
    pos = attr.end;
  }
  return values;
}

const blank = (text: string) => text.replace(/[^\n]/g, " ");

/**
 * Finds the closing run for a backtick run that starts at `start`, which is the next run of exactly
 * the same length. Each run links to its partner once, so a text full of unmatched runs stays linear.
 */
function backtickRuns(text: string): { closeFor(start: number): number } {
  const starts: number[] = [];
  const lengths: number[] = [];
  for (let i = text.indexOf("`"); i !== -1; ) {
    let j = i + 1;
    while (text[j] === "`") j++;
    starts.push(i);
    lengths.push(j - i);
    i = text.indexOf("`", j);
  }
  const partner = new Map<number, number>();
  const nextOfLength = new Map<number, number>();
  for (let r = starts.length - 1; r >= 0; r--) {
    const next = nextOfLength.get(lengths[r]!);
    if (next !== undefined) partner.set(starts[r]!, next);
    nextOfLength.set(lengths[r]!, starts[r]!);
  }
  return { closeFor: (start) => partner.get(start) ?? -1 };
}

function blankInline(text: string, startInComment: boolean): { text: string; inComment: boolean } {
  if (!startInComment && !text.includes("`") && !text.includes("<!--")) return { text, inComment: false };
  const runs = backtickRuns(text);
  let out = "";
  let i = 0;
  let inComment = startInComment;
  while (i < text.length) {
    if (inComment) {
      const end = text.indexOf("-->", i);
      if (end === -1) {
        out += blank(text.slice(i));
        i = text.length;
      } else {
        out += blank(text.slice(i, end + 3));
        i = end + 3;
        inComment = false;
      }
      continue;
    }
    if (text[i] === "`") {
      let n = 1;
      while (text[i + n] === "`") n++;
      const close = runs.closeFor(i);
      if (close === -1) {
        out += "`".repeat(n);
        i += n;
      } else {
        out += blank(text.slice(i, close + n));
        i = close + n;
      }
      continue;
    }
    if (text.startsWith("<!--", i)) {
      inComment = true;
      continue;
    }
    let end = i + 1;
    while (end < text.length && text[end] !== "`" && text[end] !== "<") end++;
    out += text.slice(i, end);
    i = end;
  }
  return { text: out, inComment };
}

function linkScanLines(raw: readonly string[]): { lines: string[]; fenced: boolean[] } {
  const lines = [...raw];
  const fenced = raw.map(() => false);
  let fence: Fence | null = null;
  let inComment = false;
  let i = 0;
  while (i < raw.length) {
    const line = raw[i]!;
    if (fence !== null) {
      fenced[i] = true;
      if (closesFence(line, fence)) fence = null;
      i++;
      continue;
    }
    if (!inComment) {
      const open = openingFence(line);
      if (open !== null) {
        fence = open;
        fenced[i] = true;
        i++;
        continue;
      }
      if (line.trim() === "") {
        i++;
        continue;
      }
    }
    let j = i + 1;
    while (j < raw.length && raw[j]!.trim() !== "" && openingFence(raw[j]!) === null) j++;
    const scanned = blankInline(raw.slice(i, j).join("\n"), inComment);
    scanned.text.split("\n").forEach((text, k) => {
      lines[i + k] = text;
    });
    inComment = scanned.inComment;
    i = j;
  }
  return { lines, fenced };
}

export function parseSrcset(value: string): string[] {
  return parseSrcsetCandidates(value).map((c) => c.url);
}

/**
 * Each srcset URL with its offset into `value`, so HTML callers can keep per-URL line numbers.
 * Candidates split on ASCII whitespace only, as the HTML spec says, so a no-break space stays in a URL.
 */
export function parseSrcsetCandidates(value: string): { readonly url: string; readonly offset: number }[] {
  const candidates: { url: string; offset: number }[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\t\n\f\r ,]/.test(value[i]!)) i++;
    if (i >= value.length) break;
    const start = i;
    while (i < value.length && !/[\t\n\f\r ]/.test(value[i]!)) i++;
    let url = value.slice(start, i);
    let ended = false;
    if (url.endsWith(",")) {
      let end = url.length;
      while (end > 0 && url[end - 1] === ",") end--;
      url = url.slice(0, end);
      ended = true;
    }
    if (url !== "") candidates.push({ url, offset: start });
    if (ended) continue;
    let depth = 0;
    while (i < value.length) {
      const ch = value[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        i++;
        break;
      }
      i++;
    }
  }
  return candidates;
}

const IMAGE_TAGS = ["img", "source"] as const;
const REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)/;

export function extractLinks(content: string): DocLink[] {
  const { lines, fenced: mask } = linkScanLines(content.split("\n"));
  const links: DocLink[] = [];
  lines.forEach((raw, index) => {
    if (mask[index]) return;
    const line = raw;
    const lineNo = index + 1;
    for (const link of inlineLinks(line)) {
      links.push({ target: link.target.replace(/^<|>$/g, ""), line: lineNo, isImage: link.isImage });
    }
    for (const value of tagAttributeValues(line, IMAGE_TAGS, "srcset", true)) {
      for (const url of parseSrcset(value)) links.push({ target: url, line: lineNo, isImage: true });
    }
    for (const value of tagAttributeValues(line, IMAGE_TAGS, "src", false)) {
      links.push({ target: value, line: lineNo, isImage: true });
    }
    for (const value of tagAttributeValues(line, ["a"], "href", true)) {
      links.push({ target: value, line: lineNo, isImage: false });
    }
    const ref = REF_DEF_RE.exec(line);
    if (ref) {
      const target = ref[1]!.replace(/^<|>$/g, "");
      links.push({ target, line: lineNo, isImage: /\.(?:png|jpe?g|gif|svg|webp)$/i.test(target) });
    }
  });
  return links;
}

export function extractDocLinks(docPath: string, content: string): DocLink[] {
  return isHtmlDocPath(docPath) ? extractHtmlLinks(content) : extractLinks(content);
}

export function isExternalTarget(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\{\{|\$\{)/i.test(target);
}

/**
 * Resolves a doc-relative link target to a repo-relative path. Returns null when the target
 * escapes the repository root.
 */
export function resolveDocTarget(docPath: string, target: string): string | null {
  let clean = target.split("#")[0]!.split("?")[0]!;
  try {
    clean = decodeURIComponent(clean);
  } catch {
  }
  if (clean === "") return null;
  const baseParts = clean.startsWith("/") ? [] : docPath.split("/").slice(0, -1);
  const parts = [...baseParts];
  for (const segment of clean.replace(/^\/+/, "").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

const KNOWN_SITE_ROOTS = [
  "docs",
  "documentation",
  "documentation/docs",
  "documentation/static",
  "site/content",
  "site/static",
  "website/docs",
  "website/static",
  "public",
  "static",
  "assets",
] as const;

const SITE_CONFIG_RE = /(?:^|\/)(?:mint\.json|docs\.json|docusaurus\.config\.[cm]?[jt]s|hugo\.toml|mkdocs\.yml|\.vitepress\/config\.[cm]?[jt]s)$/i;

export function detectSiteRoots(repo: RepoSnapshot): string[] {
  const roots = new Set<string>();
  for (const candidate of KNOWN_SITE_ROOTS) {
    if (repo.isDirectory(candidate)) roots.add(candidate);
  }
  for (const file of repo.listFiles()) {
    if (!SITE_CONFIG_RE.test(file)) continue;
    const slash = file.lastIndexOf("/");
    const dir = slash === -1 ? "" : file.slice(0, slash);
    if (dir !== "") roots.add(dir);
    for (const sub of ["docs", "content", "static", "public"]) {
      const p = dir === "" ? sub : `${dir}/${sub}`;
      if (repo.isDirectory(p)) roots.add(p);
    }
  }
  return [...roots];
}

export interface TargetResolution {
  readonly resolved: string | null;
  readonly exists: boolean;
  readonly matchedPath: string | null;
  readonly isRootRelative: boolean;
}

const DOC_ROUTE_SUFFIXES = [".md", ".mdx", "/index.md", "/index.mdx", "/_index.md", "/README.md"] as const;

export function targetCandidatePaths(
  resolved: string,
  isRootRelative: boolean,
  isImage: boolean,
  siteRoots: readonly string[] = [],
): string[] {
  if (resolved === "") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const addVariants = (basePath: string) => {
    const push = (candidate: string) => {
      if (candidate !== "" && !seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    };
    push(basePath);
    if (isImage) return;
    let cleanEnd = basePath.length;
    while (cleanEnd > 0 && basePath[cleanEnd - 1] === "/") cleanEnd--;
    const clean = basePath.slice(0, cleanEnd);
    for (const suffix of DOC_ROUTE_SUFFIXES) {
      push(`${clean}${suffix}`);
    }
  };

  addVariants(resolved);
  if (isRootRelative) {
    for (const root of siteRoots) {
      addVariants(`${root}/${resolved}`);
      const rootLeaf = root.split("/").at(-1) ?? "";
      if (rootLeaf !== "" && resolved.startsWith(`${rootLeaf}/`)) {
        addVariants(`${root}/${resolved.slice(rootLeaf.length + 1)}`);
      }
    }
  }
  return out;
}

export function resolveRepoTarget(
  repo: RepoSnapshot,
  docPath: string,
  target: string,
  isImage: boolean,
  siteRoots: readonly string[] = [],
): TargetResolution {
  const clean = target.split("#")[0]!.split("?")[0]!;
  const isRootRelative = clean.startsWith("/");
  const resolved = resolveDocTarget(docPath, target);
  if (resolved === null || resolved === "") {
    return { resolved, exists: false, matchedPath: null, isRootRelative };
  }
  for (const candidate of targetCandidatePaths(resolved, isRootRelative, isImage, siteRoots)) {
    if (repo.exists(candidate) && (!isRootRelative || !repo.isDirectory(candidate))) {
      return { resolved, exists: true, matchedPath: candidate, isRootRelative };
    }
  }
  return { resolved, exists: false, matchedPath: null, isRootRelative };
}

export interface Mention {
  /** 1-based line number. */
  readonly line: number;
  readonly text: string;
  readonly inCode: boolean;
  readonly ignored: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const IGNORE_MARKER = "docs-drift-ignore";

export function findMentions(
  content: string,
  needle: string,
  options: { caseInsensitive?: boolean; leadingLineIgnored?: boolean } = {},
): Mention[] {
  const re = new RegExp(`(?<![\\w-])${escapeRegExp(needle)}(?![\\w-])`, options.caseInsensitive ? "i" : "");
  if (!re.test(content)) return [];
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const out: Mention[] = [];
  lines.forEach((line, index) => {
    if (!re.test(line)) return;
    const inlineCode = codeSpanTexts(line).some((code) => re.test(code));
    out.push({
      line: index + 1,
      text: line.trim(),
      inCode: mask[index]! || inlineCode,
      ignored:
        line.includes(IGNORE_MARKER) ||
        (index > 0 ? (lines[index - 1]?.includes(IGNORE_MARKER) ?? false) : options.leadingLineIgnored === true),
    });
  });
  return out;
}

export function codeText(content: string): string {
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const parts: string[] = [];
  lines.forEach((line, index) => {
    if (mask[index]) parts.push(line);
    else parts.push(...codeSpanTexts(line));
  });
  return parts.join("\n");
}

function slugify(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
  return slug === "" ? "section" : slug;
}

export interface DocSection {
  readonly id: string;
  readonly heading: string;
  readonly headingPath: readonly string[];
  /** 1-based inclusive line range in the source document. */
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

/**
 * Parses an ATX heading line forward. With `markdown` it reads up to three spaces of indent and drops
 * closing `#` characters, as `/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/` does. Without it the line must
 * start at `#` and only trailing whitespace is dropped, as `/^(#{1,6})\s+(.+?)\s*$/` does. The
 * title is the same text those patterns capture, found from both ends instead of by backtracking.
 */
export function atxHeading(line: string, markdown: boolean): { readonly level: number; readonly title: string } | null {
  const n = line.length;
  let w = 0;
  if (markdown) while (w < n && isSpace(line[w])) w++;
  if (w > 3 || line[w] !== "#") return null;
  let h = w;
  while (line[h] === "#") h++;
  const level = h - w;
  if (level > 6 || !isSpace(line[h])) return null;
  let m = h;
  while (m < n && isSpace(line[m])) m++;
  if (m === n) {
    // Only whitespace follows. The title is then one whitespace character the pattern gives back.
    for (let j = n - 1; j > h; j--) if (!isLineTerminator(line[j])) return { level, title: line[j]! };
    return null;
  }
  let e = n;
  while (e > m && isSpace(line[e - 1])) e--;
  if (markdown) {
    while (e > m && line[e - 1] === "#") e--;
    while (e > m && isSpace(line[e - 1])) e--;
  }
  const title = line.slice(m, Math.max(m + 1, e));
  for (let k = 0; k < title.length; k++) if (isLineTerminator(title[k])) return null;
  return { level, title };
}

export function parseDocSections(docPath: string, content: string): DocSection[] {
  if (isHtmlDocPath(docPath)) return parseHtmlSections(docPath, content);
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const sections: DocSection[] = [];
  const seen = new Map<string, number>();
  const stack: { level: number; text: string }[] = [];
  let current: {
    id: string;
    heading: string;
    headingPath: string[];
    startLine: number;
    lines: string[];
  } = {
    id: "preamble",
    heading: "Preamble",
    headingPath: [],
    startLine: 1,
    lines: [],
  };

  const flush = (endLine: number) => {
    if (!current.lines.some((l) => l.trim() !== "")) return;
    sections.push({
      id: `${docPath}#${current.id}`,
      heading: current.heading,
      headingPath: [...current.headingPath],
      startLine: current.startLine,
      endLine,
      text: current.lines.join("\n").trim(),
    });
  };

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const heading = !mask[index] ? atxHeading(line, true) : null;
    if (heading) {
      flush(lineNo - 1);
      const level = heading.level;
      const title = heading.title.trim();
      while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
      stack.push({ level, text: title });
      const base = slugify(title);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      current = {
        id: n === 0 ? base : `${base}-${n}`,
        heading: title,
        headingPath: stack.map((s) => s.text),
        startLine: lineNo,
        lines: [line],
      };
    } else {
      current.lines.push(line);
    }
  });
  flush(lines.length);
  return sections;
}

const TRIMMED_MARKER = "\n[section trimmed]";

function trimToMaxChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRIMMED_MARKER.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - TRIMMED_MARKER.length)}${TRIMMED_MARKER}`;
}

function renderKeptLines(lines: readonly string[], kept: ReadonlySet<number>): string {
  const sorted = [...kept].sort((a, b) => a - b);
  const out: string[] = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) out.push("...");
    out.push(lines[idx]!);
    prev = idx;
  }
  return out.join("\n");
}

export function windowSectionText(
  section: DocSection,
  focusLines: readonly number[],
  maxChars = 4000,
): { readonly text: string; readonly truncated: boolean } {
  if (section.text.length <= maxChars) return { text: section.text, truncated: false };
  const lines = section.text.split("\n");
  if (focusLines.length === 0) {
    return { text: trimToMaxChars(section.text, maxChars), truncated: true };
  }
  const headingLine = /^#{1,6}\s/.test(lines[0] ?? "") ? lines[0]! : null;
  const relativeFocus = [
    ...new Set(
      focusLines
        .map((l) => l - section.startLine)
        .filter((i) => i >= 0 && i < lines.length),
    ),
  ].sort((a, b) => a - b);
  if (relativeFocus.length === 0) {
    return { text: trimToMaxChars(section.text, maxChars), truncated: true };
  }

  // The rendered length is tracked as lines are added, so each candidate costs O(1) instead of a
  // full render. It equals renderKeptLines(lines, keep).length at every step.
  const keep = new Set<number>();
  let keptChars = 0;
  let gaps = 0;
  let lowest = Infinity;
  let highest = -Infinity;
  const gapsWith = (idx: number) => {
    if (keep.size === 0) return 0;
    const below = lowest < idx;
    const above = highest > idx;
    return gaps - (below && above ? 1 : 0) + (below && !keep.has(idx - 1) ? 1 : 0) + (above && !keep.has(idx + 1) ? 1 : 0);
  };
  const lengthWith = (idx: number) => {
    const g = gapsWith(idx);
    return keptChars + lines[idx]!.length + 3 * g + keep.size + g;
  };
  /** Keeps `idx` when the render still fits, and says whether it did. */
  const tryKeep = (idx: number) => {
    if (lengthWith(idx) > maxChars) return false;
    gaps = gapsWith(idx);
    keptChars += lines[idx]!.length;
    keep.add(idx);
    lowest = Math.min(lowest, idx);
    highest = Math.max(highest, idx);
    return true;
  };
  for (const idx of relativeFocus) tryKeep(idx);
  if (keep.size === 0) {
    return { text: trimToMaxChars(lines[relativeFocus[0]!]!, maxChars), truncated: true };
  }

  if (headingLine !== null && !keep.has(0)) tryKeep(0);

  const radius = 20;
  for (let d = 1; d <= radius; d++) {
    let addedAny = false;
    for (const idx of relativeFocus) {
      for (const candidate of [idx - d, idx + d]) {
        if (candidate < 0 || candidate >= lines.length || keep.has(candidate)) continue;
        if (tryKeep(candidate)) addedAny = true;
      }
    }
    if (!addedAny) break;
  }

  return { text: renderKeptLines(lines, keep), truncated: true };
}

export function splitSections(docPath: string, content: string, maxSections = 12): NamedChunk[] {
  if (isHtmlDocPath(docPath)) return splitHtmlSections(docPath, content, maxSections);
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const sections: { id: string; lines: string[] }[] = [];
  const seen = new Map<string, number>();
  let current: { id: string; lines: string[] } = { id: "preamble", lines: [] };
  lines.forEach((line, index) => {
    const heading = !mask[index] ? atxHeading(line, true) : null;
    if (heading) {
      if (current.lines.some((l) => l.trim() !== "")) sections.push(current);
      const base = slugify(heading.title);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      current = { id: n === 0 ? base : `${base}-${n}`, lines: [line] };
    } else {
      current.lines.push(line);
    }
  });
  if (current.lines.some((l) => l.trim() !== "")) sections.push(current);

  let merged = sections;
  while (merged.length > maxSections) {
    const next: { id: string; lines: string[] }[] = [];
    for (let i = 0; i < merged.length; i += 2) {
      const a = merged[i]!;
      const b = merged[i + 1];
      next.push(b === undefined ? a : { id: `${a.id}+${b.id}`, lines: [...a.lines, ...b.lines] });
    }
    merged = next;
  }
  return merged.map((s) => ({ id: `${docPath}#${s.id}`, text: s.lines.join("\n").trim() }));
}
