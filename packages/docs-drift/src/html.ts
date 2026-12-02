import type { NamedChunk } from "@goodhunch/core";
import { IGNORE_MARKER, isExternalTarget, parseSrcsetCandidates, type DocLink, type DocSection } from "./markdown.ts";

const IMAGE_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|svg|webp|avif|ico)$/i;
const CSS_URL_RE = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;

export function isHtmlDocPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/** Most HTML docs one run scans. Docs the PR changed go first, then the rest in path order. */
export const DEFAULT_MAX_HTML_DOCS = 50;
/** HTML files larger than this are skipped as generated output. */
export const MAX_HTML_DOC_BYTES = 1_000_000;
/** Files of at least MINIFIED_MIN_BYTES whose average line is longer than this are treated as minified. */
export const MINIFIED_AVG_LINE_CHARS = 500;
const MINIFIED_MIN_BYTES = 2048;
const GENERATOR_SCAN_CHARS = 8192;

export type HtmlSkipReason = "generated" | "minified" | "too-large" | "cap";

/**
 * Says why an HTML doc looks like generated output that docs-drift should not scan, or null.
 * A `<meta name="generator">` tag in the first 8 KB marks a site generator's output, such as
 * Sphinx, MkDocs, Hugo, Javadoc, or TypeDoc. A long average line marks minified HTML.
 */
export function htmlFloodReason(content: string): Exclude<HtmlSkipReason, "cap"> | null {
  if (content.length > MAX_HTML_DOC_BYTES) return "too-large";
  if (hasGeneratorMeta(content.slice(0, GENERATOR_SCAN_CHARS))) return "generated";
  if (content.length >= MINIFIED_MIN_BYTES) {
    const lines = content.split("\n").length;
    if (content.length / lines > MINIFIED_AVG_LINE_CHARS) return "minified";
  }
  return null;
}

/** Text mode folds common punctuation to ASCII so code-token and wording checks match. */
const TEXT_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "-",
  ndash: "-",
  hellip: "...",
  copy: "(c)",
  middot: "·",
  amp: "&",
};

/** URL mode decodes to the exact characters a browser would put in the URL. Names are case-sensitive. */
const EXACT_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  COPY: "\u00a9",
  middot: "\u00b7",
  amp: "&",
  AMP: "&",
};

const LINE_BREAK_RE = /[\n\r\v\f\u2028\u2029]/g;

function decodeCodePoint(code: number): string | null {
  return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
}

/**
 * Decodes character references. The default text mode folds dashes, ellipses, and spaces to
 * ASCII and turns any decoded line break into a space, so `&#10;` can't add a line and shift
 * every line number after it. `exact` mode decodes to the real characters for URLs.
 */
export function decodeHtmlEntities(text: string, mode: "text" | "exact" = "text"): string {
  const exact = mode === "exact";
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, body: string) => {
    let decoded: string | null;
    if (body.startsWith("#x") || body.startsWith("#X")) decoded = decodeCodePoint(Number.parseInt(body.slice(2), 16));
    else if (body.startsWith("#")) decoded = decodeCodePoint(Number.parseInt(body.slice(1), 10));
    else decoded = (exact ? EXACT_ENTITIES[body] : TEXT_ENTITIES[body.toLowerCase()]) ?? null;
    if (decoded === null) return match;
    return exact ? decoded : decoded.replace(LINE_BREAK_RE, " ");
  });
}

function decodeUrl(text: string): string {
  return decodeHtmlEntities(text, "exact");
}

function newlineOffsets(text: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") offsets.push(i);
  }
  return offsets;
}

function lineAt(newlines: readonly number[], offset: number): number {
  let lo = 0;
  let hi = newlines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (newlines[mid]! < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}

function newlinesOnly(text: string): string {
  return text.replace(/[^\n]/g, "");
}

function cleanAssetPath(target: string): string {
  return target.trim().split("#")[0]!.split("?")[0]!;
}

function isLocalImageAsset(target: string): boolean {
  const trimmed = target.trim();
  if (trimmed === "" || /\s/.test(trimmed) || trimmed.includes("${") || isExternalTarget(trimmed)) return false;
  return IMAGE_ASSET_EXT_RE.test(cleanAssetPath(trimmed));
}

function blankCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function extractCssImageUrls(css: string, baseOffset: number, newlines: readonly number[]): DocLink[] {
  const links: DocLink[] = [];
  const cleaned = blankCssComments(css);
  for (const m of cleaned.matchAll(CSS_URL_RE)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    const target = decodeUrl(raw);
    if (!isLocalImageAsset(target)) continue;
    links.push({
      target,
      line: lineAt(newlines, baseOffset + (m.index ?? 0)),
      isImage: true,
    });
  }
  return links;
}

function extractScriptAssetUrls(script: string, baseOffset: number, newlines: readonly number[]): DocLink[] {
  const links: DocLink[] = [];
  let i = 0;
  const n = script.length;
  while (i < n) {
    const ch = script[i]!;
    if (ch === "/" && script[i + 1] === "/") {
      i += 2;
      while (i < n && script[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      const start = i;
      i++;
      let value = "";
      let dynamic = false;
      while (i < n) {
        const c = script[i]!;
        if (c === "\\" && i + 1 < n) {
          value += script[i + 1]!;
          i += 2;
          continue;
        }
        if (quote === "`" && c === "$" && script[i + 1] === "{") {
          dynamic = true;
        }
        if (c === quote) {
          i++;
          break;
        }
        if (quote !== "`" && (c === "\n" || c === "\r")) break;
        value += c;
        i++;
      }
      if (!dynamic && isLocalImageAsset(value)) {
        links.push({
          target: value.trim(),
          line: lineAt(newlines, baseOffset + start),
          isImage: true,
        });
      }
      continue;
    }
    i++;
  }
  return links;
}

function findTagEnd(html: string, start: number): number {
  let i = start + 1;
  let quote: string | null = null;
  while (i < html.length) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
    i++;
  }
  return html.length - 1;
}

interface ParsedAttr {
  readonly name: string;
  readonly value: string;
  readonly valueOffset: number;
}

function parseTagAttributes(html: string, attrStart: number, tagEnd: number): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  let i = attrStart;
  while (i < tagEnd) {
    while (i < tagEnd && /[\s/]/.test(html[i]!)) i++;
    if (i >= tagEnd) break;
    const nameStart = i;
    while (i < tagEnd && !/[\s=/>]/.test(html[i]!)) i++;
    const name = html.slice(nameStart, i).toLowerCase();
    while (i < tagEnd && /\s/.test(html[i]!)) i++;
    if (html[i] !== "=") continue;
    i++;
    while (i < tagEnd && /\s/.test(html[i]!)) i++;
    if (i >= tagEnd) break;
    const quote = html[i] === '"' || html[i] === "'" ? html[i]! : null;
    let valueOffset: number;
    let value: string;
    if (quote !== null) {
      i++;
      valueOffset = i;
      const close = html.indexOf(quote, i);
      const end = close === -1 || close > tagEnd ? tagEnd : close;
      value = html.slice(i, end);
      i = end + 1;
    } else {
      valueOffset = i;
      while (i < tagEnd && !/[\s>]/.test(html[i]!)) i++;
      value = html.slice(valueOffset, i);
    }
    attrs.push({ name, value, valueOffset });
  }
  return attrs;
}

interface ClosingTag {
  readonly closeStart: number;
  readonly closeEnd: number;
}

/**
 * Returns a `</tag>` finder for one document. A search from `from` finds the first closer at or
 * after it, and that answer holds for every later `from` up to the closer, or for every later
 * `from` when there was none. Remembering the last answer per tag name keeps a page full of
 * unclosed tags linear instead of rescanning the rest of the page once per tag.
 */
function closingTagFinder(html: string): (tagName: string, from: number) => ClosingTag | null {
  const last = new Map<string, { readonly from: number; readonly result: ClosingTag | null }>();
  return (tagName, from) => {
    const cached = last.get(tagName);
    if (cached !== undefined && from >= cached.from && (cached.result === null || from <= cached.result.closeStart)) {
      return cached.result;
    }
    const re = new RegExp(`</${tagName}\\s*>`, "gi");
    re.lastIndex = from;
    const match = re.exec(html);
    const result = match === null ? null : { closeStart: match.index, closeEnd: match.index + match[0].length };
    last.set(tagName, { from, result });
    return result;
  };
}

const TAG_NAME_RE = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/;
/** Elements whose body a browser reads as text, so markup inside them is never a link. */
const TEXT_ONLY_TAGS = new Set(["textarea", "title", "xmp", "iframe", "noembed", "noframes"]);

interface TagVisitor {
  tag(name: string, attrStart: number, tagEnd: number): void;
  rawText?(name: "style" | "script", bodyStart: number, bodyEnd: number): void;
}

/**
 * Visits start tags the way a browser's tokenizer sees them. Comments, CDATA sections, and the
 * bodies of `<style>`, `<script>`, and text-only elements such as `<textarea>` are never read
 * as tags. Style and script bodies go to `rawText` instead.
 */
function walkTags(content: string, visit: TagVisitor): void {
  const findClose = closingTagFinder(content);
  const n = content.length;
  let cdataEndMissing = false;
  let i = 0;
  while (i < n) {
    const lt = content.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    if (content.startsWith("<!--", i)) {
      const end = content.indexOf("-->", i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (content.startsWith("<![CDATA[", i)) {
      // Foreign content ends CDATA at ]]>. Outside it, a browser ends the bogus comment at the
      // next >. Once ]]> is missing it stays missing, which keeps the scan linear.
      const end = cdataEndMissing ? -1 : content.indexOf("]]>", i + 9);
      if (end !== -1) {
        i = end + 3;
        continue;
      }
      cdataEndMissing = true;
      const gt = content.indexOf(">", i + 9);
      i = gt === -1 ? n : gt + 1;
      continue;
    }

    const nameMatch = TAG_NAME_RE.exec(content.slice(i, i + 64));
    if (nameMatch === null) {
      i++;
      continue;
    }
    const name = nameMatch[1]!.toLowerCase();
    const tagEnd = findTagEnd(content, i);
    const attrStart = i + 1 + nameMatch[1]!.length;

    if (name === "style" || name === "script" || TEXT_ONLY_TAGS.has(name)) {
      const closing = findClose(name, tagEnd + 1);
      if (name === "style" || name === "script") visit.rawText?.(name, tagEnd + 1, closing?.closeStart ?? n);
      i = closing?.closeEnd ?? n;
      continue;
    }

    visit.tag(name, attrStart, tagEnd);
    i = tagEnd + 1;
  }
}

function hasGeneratorMeta(head: string): boolean {
  let found = false;
  walkTags(head, {
    tag(name, attrStart, tagEnd) {
      if (found || name !== "meta") return;
      found = parseTagAttributes(head, attrStart, tagEnd).some(
        (a) => a.name === "name" && decodeUrl(a.value).trim().toLowerCase() === "generator",
      );
    },
  });
  return found;
}

/** The trimmed value of an attribute and the source offset where that trimmed value starts. */
function trimmedValue(attr: ParsedAttr): { readonly value: string; readonly offset: number } {
  const lead = attr.value.length - attr.value.trimStart().length;
  return { value: attr.value.trim(), offset: attr.valueOffset + lead };
}

/**
 * Extracts local and external links and image references from an HTML document, covering
 * `<img src>`, `<img srcset>`, `<picture>/<source src|srcset>`, `<a href>`, CSS `url()` in
 * `<style>` blocks and inline `style` attributes, and quoted image asset paths in inline
 * `<script>` blocks. Each URL keeps its own 1-based source line, and URL entities decode exactly.
 */
export function extractHtmlLinks(content: string): DocLink[] {
  const newlines = newlineOffsets(content);
  const rawLinks: DocLink[] = [];

  walkTags(content, {
    rawText(name, bodyStart, bodyEnd) {
      const body = content.slice(bodyStart, bodyEnd);
      rawLinks.push(
        ...(name === "style"
          ? extractCssImageUrls(body, bodyStart, newlines)
          : extractScriptAssetUrls(body, bodyStart, newlines)),
      );
    },
    tag(tag, attrStart, tagEnd) {
      for (const attr of parseTagAttributes(content, attrStart, tagEnd)) {
        if ((tag === "img" || tag === "source") && attr.name === "src") {
          const { value, offset } = trimmedValue(attr);
          if (value !== "") rawLinks.push({ target: decodeUrl(value), line: lineAt(newlines, offset), isImage: true });
        } else if ((tag === "img" || tag === "source") && attr.name === "srcset") {
          for (const candidate of parseSrcsetCandidates(attr.value)) {
            rawLinks.push({
              target: decodeUrl(candidate.url),
              line: lineAt(newlines, attr.valueOffset + candidate.offset),
              isImage: true,
            });
          }
        } else if (tag === "a" && attr.name === "href") {
          const { value, offset } = trimmedValue(attr);
          if (value !== "") rawLinks.push({ target: decodeUrl(value), line: lineAt(newlines, offset), isImage: false });
        }
        if (attr.name === "style") {
          rawLinks.push(...extractCssImageUrls(attr.value, attr.valueOffset, newlines));
        }
      }
    },
  });

  const seen = new Set<string>();
  const out: DocLink[] = [];
  for (const link of rawLinks) {
    const key = `${link.line}:${link.isImage ? "1" : "0"}:${link.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

function wrapInlineCode(text: string): string {
  if (text.trim() === "") return text;
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Replaces each comment and tag in an element body with its newlines, or a space when it has
 * none, then decodes entities. A single forward pass, so a body full of `<` or `<!--` with no
 * end can't backtrack across the rest of the body once per start.
 */
function stripTagsPreserveLines(fragment: string): string {
  const blank = (raw: string) => (raw.includes("\n") ? newlinesOnly(raw) : " ");
  const n = fragment.length;
  let out = "";
  let commentEndMissing = false;
  let gtMissing = false;
  let i = 0;
  while (i < n) {
    const lt = fragment.indexOf("<", i);
    if (lt === -1) {
      out += fragment.slice(i);
      break;
    }
    out += fragment.slice(i, lt);
    if (!commentEndMissing && fragment.startsWith("<!--", lt)) {
      const end = fragment.indexOf("-->", lt + 4);
      if (end !== -1) {
        out += blank(fragment.slice(lt, end + 3));
        i = end + 3;
        continue;
      }
      commentEndMissing = true;
    }
    const gt = gtMissing ? -1 : fragment.indexOf(">", lt + 1);
    if (gt === -1) gtMissing = true;
    if (gt === -1 || gt === lt + 1) {
      out += "<";
      i = lt + 1;
      continue;
    }
    out += blank(fragment.slice(lt, gt + 1));
    i = gt + 1;
  }
  return decodeHtmlEntities(out);
}

/**
 * Converts HTML into a 1:1 line-aligned plain/Markdown-compatible text representation.
 * Strips `<style>` and `<script>` boilerplate, preserves `<!-- docs-drift-ignore -->`,
 * promotes `<h1>`-`<h6>` into `#`-`######` headings, wraps `<code>`/`<pre>` content in
 * inline backtick spans so code-token checks work, and keeps every output line at the
 * exact same 1-based line number as the original HTML file.
 */
export function extractHtmlText(content: string): string {
  const findClose = closingTagFinder(content);
  const parts: string[] = [];
  let i = 0;
  const n = content.length;

  while (i < n) {
    const lt = content.indexOf("<", i);
    if (lt === -1) {
      parts.push(decodeHtmlEntities(content.slice(i)));
      break;
    }
    if (lt > i) {
      parts.push(decodeHtmlEntities(content.slice(i, lt)));
    }
    i = lt;

    if (content.startsWith("<!--", i)) {
      const end = content.indexOf("-->", i + 4);
      const raw = end === -1 ? content.slice(i) : content.slice(i, end + 3);
      if (raw.includes(IGNORE_MARKER)) {
        parts.push(`<!-- ${IGNORE_MARKER} -->${newlinesOnly(raw)}`);
      } else {
        parts.push(newlinesOnly(raw));
      }
      i = end === -1 ? n : end + 3;
      continue;
    }

    const nameMatch = TAG_NAME_RE.exec(content.slice(i, i + 64));
    if (nameMatch === null && !/^<[/!?]/.test(content.slice(i, i + 2))) {
      // A bare "<" in text, as in "a < b", is text. Reading it as a tag could swallow the page.
      parts.push("<");
      i++;
      continue;
    }
    if (nameMatch === null) {
      const tagEnd = findTagEnd(content, i);
      const raw = content.slice(i, tagEnd + 1);
      parts.push(raw.includes("\n") ? newlinesOnly(raw) : " ");
      i = tagEnd + 1;
      continue;
    }

    const tag = nameMatch[1]!.toLowerCase();
    const tagEnd = findTagEnd(content, i);

    if (tag === "style" || tag === "script") {
      const closing = findClose(tag, tagEnd + 1);
      const endIdx = closing?.closeEnd ?? n;
      parts.push(newlinesOnly(content.slice(i, endIdx)));
      i = endIdx;
      continue;
    }

    if (/^h[1-6]$/.test(tag)) {
      const closing = findClose(tag, tagEnd + 1);
      if (closing !== null) {
        const level = Number(tag[1]!);
        const full = content.slice(i, closing.closeEnd);
        const inner = stripTagsPreserveLines(content.slice(tagEnd + 1, closing.closeStart))
          .replace(/\s+/g, " ")
          .trim();
        if (inner !== "") {
          parts.push(`${"#".repeat(level)} ${inner}${newlinesOnly(full)}`);
        } else {
          parts.push(newlinesOnly(full));
        }
        i = closing.closeEnd;
        continue;
      }
    }

    if (tag === "pre") {
      const closing = findClose("pre", tagEnd + 1);
      if (closing !== null) {
        const openNl = newlinesOnly(content.slice(i, tagEnd + 1));
        const inner = stripTagsPreserveLines(content.slice(tagEnd + 1, closing.closeStart));
        const closeNl = newlinesOnly(content.slice(closing.closeStart, closing.closeEnd));
        const wrapped = inner
          .split("\n")
          .map((line) => (line.trim() === "" ? "" : wrapInlineCode(line.trim())))
          .join("\n");
        parts.push(`${openNl}${wrapped}${closeNl}`);
        i = closing.closeEnd;
        continue;
      }
    }

    if (tag === "code") {
      const closing = findClose("code", tagEnd + 1);
      if (closing !== null) {
        const openNl = newlinesOnly(content.slice(i, tagEnd + 1));
        const inner = stripTagsPreserveLines(content.slice(tagEnd + 1, closing.closeStart));
        const closeNl = newlinesOnly(content.slice(closing.closeStart, closing.closeEnd));
        const wrapped = inner
          .split("\n")
          .map((line) => (line.trim() === "" ? "" : wrapInlineCode(line.trim())))
          .join("\n");
        parts.push(`${openNl} ${wrapped} ${closeNl}`);
        i = closing.closeEnd;
        continue;
      }
    }

    const rawTag = content.slice(i, tagEnd + 1);
    parts.push(rawTag.includes("\n") ? newlinesOnly(rawTag) : " ");
    i = tagEnd + 1;
  }

  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n");
}

function slugify(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
  return slug === "" ? "section" : slug;
}

/**
 * Splits an HTML doc into heading-scoped `DocSection` records with exact 1-based line ranges
 * aligned to the original HTML source file.
 */
export function parseHtmlSections(docPath: string, content: string): DocSection[] {
  const lines = extractHtmlText(content).split("\n");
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
    let first = 0;
    while (first < current.lines.length && current.lines[first]!.trim() === "") first++;
    if (first >= current.lines.length) return;
    let last = current.lines.length - 1;
    while (last > first && current.lines[last]!.trim() === "") last--;
    const trimmedLines = current.lines.slice(first, last + 1);
    sections.push({
      id: `${docPath}#${current.id}`,
      heading: current.heading,
      headingPath: [...current.headingPath],
      startLine: current.startLine + first,
      endLine: Math.min(endLine, current.startLine + last),
      text: trimmedLines.join("\n"),
    });
  };

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush(lineNo - 1);
      const level = heading[1]!.length;
      const title = heading[2]!.trim();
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

export function splitHtmlSections(docPath: string, content: string, maxSections = 12): NamedChunk[] {
  const parsed = parseHtmlSections(docPath, content).map((s) => ({
    id: s.id.slice(`${docPath}#`.length),
    lines: s.text.split("\n"),
  }));
  let merged = parsed;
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
