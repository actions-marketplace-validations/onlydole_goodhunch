import type { NamedChunk } from "@goodhunch/core";
import { NAMED_CHARACTER_REFERENCES } from "./html-entities.ts";
import { atxHeading, IGNORE_MARKER, isExternalTarget, parseSrcsetCandidates, type DocLink, type DocSection } from "./markdown.ts";

const IMAGE_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|svg|webp|avif|ico)$/i;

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

export type HtmlSkipReason = "generated" | "minified" | "too-large" | "cap" | "unterminated-raw-text";

/**
 * Says why docs-drift should not scan an HTML doc, or null. A `<meta name="generator">` tag in the
 * first 8 KB marks a site generator's output, such as Sphinx, MkDocs, Hugo, Javadoc, or TypeDoc. A
 * long average line marks minified HTML. A style, script, or text-only element with no end tag would
 * hide the rest of the page from either walker, so that doc is skipped rather than half read.
 */
export function htmlFloodReason(content: string): Exclude<HtmlSkipReason, "cap"> | null {
  if (content.length > MAX_HTML_DOC_BYTES) return "too-large";
  if (hasGeneratorMeta(content.slice(0, GENERATOR_SCAN_CHARS))) return "generated";
  if (content.length >= MINIFIED_MIN_BYTES) {
    const lines = content.split("\n").length;
    if (content.length / lines > MINIFIED_AVG_LINE_CHARS) return "minified";
  }
  if (!walkTags(content, { tag() {} }) || !htmlText(content).complete) return "unterminated-raw-text";
  return null;
}

/**
 * Text mode folds a few named references to ASCII so code-token and wording checks match. It folds
 * only what a named reference produced, never the same character typed literally.
 */
const TEXT_FOLDS: ReadonlyMap<string, string> = new Map([
  ["\u00a0", " "],
  ["\u2014", "-"],
  ["\u2013", "-"],
  ["\u2026", "..."],
  ["\u00a9", "(c)"],
]);

/** What the spec decodes numeric references in 0x80 to 0x9F to, from Windows-1252. */
const C1_REPLACEMENTS: ReadonlyMap<number, number> = new Map([
  [0x80, 0x20ac], [0x82, 0x201a], [0x83, 0x0192], [0x84, 0x201e], [0x85, 0x2026], [0x86, 0x2020], [0x87, 0x2021],
  [0x88, 0x02c6], [0x89, 0x2030], [0x8a, 0x0160], [0x8b, 0x2039], [0x8c, 0x0152], [0x8e, 0x017d], [0x91, 0x2018],
  [0x92, 0x2019], [0x93, 0x201c], [0x94, 0x201d], [0x95, 0x2022], [0x96, 0x2013], [0x97, 0x2014], [0x98, 0x02dc],
  [0x99, 0x2122], [0x9a, 0x0161], [0x9b, 0x203a], [0x9c, 0x0153], [0x9e, 0x017e], [0x9f, 0x0178],
]);

/** The longest name in the table, `CounterClockwiseContourIntegral;`, is 32 characters. */
const MAX_REFERENCE_NAME = 32;

const LINE_BREAK_RE = /[\n\r\v\f\u2028\u2029]/g;

function isAsciiAlphanumeric(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

/** Where a reference sits. In an attribute, a legacy name without `;` before `=` or a letter stays literal. */
type ReferenceContext = "text" | "attribute";

interface CharacterReference {
  /** Source length from the `&` through the last character the reference consumed. */
  readonly length: number;
  readonly value: string;
  readonly named: boolean;
}

/** The numeric reference at `amp`, decoded as the spec says, or null when no digits follow. */
function numericReference(text: string, amp: number): CharacterReference | null {
  const hex = text[amp + 2] === "x" || text[amp + 2] === "X";
  const digitsStart = amp + (hex ? 3 : 2);
  const digit = hex ? /[0-9A-Fa-f]/ : /[0-9]/;
  let i = digitsStart;
  let code = 0;
  while (i < text.length && digit.test(text[i]!)) {
    // Past 0x10FFFF the value only has to stay out of range, so it stops growing there.
    if (code <= 0x10ffff) code = code * (hex ? 16 : 10) + Number.parseInt(text[i]!, 16);
    i++;
  }
  if (i === digitsStart) return null;
  if (text[i] === ";") i++;
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) code = 0xfffd;
  else code = C1_REPLACEMENTS.get(code) ?? code;
  return { length: i - amp, value: String.fromCodePoint(code), named: false };
}

/**
 * The named reference at `amp`, matched the way the spec's tokenizer does. The longest name in the
 * table wins, and a legacy name without `;` stays literal in an attribute when `=` or an ASCII letter
 * or digit follows it.
 */
function namedReference(text: string, amp: number, context: ReferenceContext): CharacterReference | null {
  let run = amp + 1;
  while (run < text.length && run - amp <= MAX_REFERENCE_NAME && isAsciiAlphanumeric(text[run])) run++;
  if (text[run] === ";") {
    const value = NAMED_CHARACTER_REFERENCES.get(text.slice(amp + 1, run + 1));
    if (value !== undefined) return { length: run + 1 - amp, value, named: true };
  }
  for (let end = run; end > amp + 1; end--) {
    const value = NAMED_CHARACTER_REFERENCES.get(text.slice(amp + 1, end));
    if (value === undefined) continue;
    if (context === "attribute" && (text[end] === "=" || isAsciiAlphanumeric(text[end]))) return null;
    return { length: end - amp, value, named: true };
  }
  return null;
}

function characterReference(text: string, amp: number, context: ReferenceContext): CharacterReference | null {
  return text[amp + 1] === "#" ? numericReference(text, amp) : namedReference(text, amp, context);
}

/** A decoded value, with the source offset of each decoded UTF-16 unit. */
interface DecodedValue {
  readonly text: string;
  /** `offsets[k]` is the source offset of `text[k]`. One extra entry marks the end of the value. */
  readonly offsets: readonly number[];
}

/**
 * Decodes every character reference in `raw` in one forward pass. Each decoded unit keeps the source
 * offset of the reference it came from, so a decoded `&#10;` never moves a link to another line.
 * `fold` applies the text-mode ASCII folds to named references.
 */
function decodeReferences(raw: string, rawOffset: number, context: ReferenceContext, fold: boolean): DecodedValue {
  const offsets: number[] = [];
  let text = "";
  let last = 0;
  for (let amp = raw.indexOf("&"); amp !== -1; amp = raw.indexOf("&", amp + 1)) {
    const ref = characterReference(raw, amp, context);
    if (ref === null) continue;
    for (let k = last; k < amp; k++) offsets.push(rawOffset + k);
    text += raw.slice(last, amp);
    const value = fold && ref.named ? (TEXT_FOLDS.get(ref.value) ?? ref.value) : ref.value;
    for (let k = 0; k < value.length; k++) offsets.push(rawOffset + amp);
    text += value;
    last = amp + ref.length;
    amp = last - 1;
  }
  for (let k = last; k < raw.length; k++) offsets.push(rawOffset + k);
  text += raw.slice(last);
  offsets.push(rawOffset + raw.length);
  return { text, offsets };
}

/**
 * Decodes character references with the full WHATWG table. The default text mode reads `text` as
 * element text, folds dashes, ellipses, and spaces to ASCII, and turns any decoded line break into a
 * space, so `&#10;` can't add a line and shift every line number after it. `exact` mode reads `text`
 * as an attribute value and decodes to the real characters, for URLs.
 */
export function decodeHtmlEntities(text: string, mode: "text" | "exact" = "text"): string {
  if (mode === "exact") return decodeReferences(text, 0, "attribute", false).text;
  let out = "";
  let last = 0;
  for (let amp = text.indexOf("&"); amp !== -1; amp = text.indexOf("&", amp + 1)) {
    const ref = characterReference(text, amp, "text");
    if (ref === null) continue;
    const value = ref.named ? (TEXT_FOLDS.get(ref.value) ?? ref.value) : ref.value;
    out += text.slice(last, amp) + value.replace(LINE_BREAK_RE, " ");
    last = amp + ref.length;
    amp = last - 1;
  }
  return out + text.slice(last);
}

function decodeUrl(text: string): string {
  return decodeHtmlEntities(text, "exact");
}

/**
 * Decodes an attribute value the way a browser does before any attribute reads it, so a srcset or
 * a style value is split on the characters the browser sees.
 */
function decodeAttrValue(raw: string, rawOffset: number): DecodedValue {
  return decodeReferences(raw, rawOffset, "attribute", false);
}

function isHtmlSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

/** A decoded value without leading and trailing ASCII whitespace, and the source offset where it starts. */
function stripHtmlSpace(value: DecodedValue): { readonly value: string; readonly offset: number } {
  let start = 0;
  let end = value.text.length;
  while (start < end && isHtmlSpace(value.text[start])) start++;
  while (end > start && isHtmlSpace(value.text[end - 1])) end--;
  return { value: value.text.slice(start, end), offset: value.offsets[start]! };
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

function isCssSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

const CSS_NAME_CHAR_RE = /[\w\\\-\u0080-\uffff]/;

/**
 * Scans a CSS string that starts at the quote `css[q]`. A string ends at its closing quote, at an
 * unescaped line break, which makes it a bad string, or at the end of the input.
 */
function scanCssString(css: string, q: number): { readonly end: number; readonly close: number | null } {
  const quote = css[q];
  let i = q + 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, close: i };
    if (ch === "\n" || ch === "\r" || ch === "\f") return { end: i, close: null };
    i++;
  }
  return { end: css.length, close: null };
}

/**
 * Finds each `url()` value in CSS in one forward pass, with the offset where the value itself
 * starts. Comments are skipped, and one left open hides the rest of the input, as it does in a
 * browser. Quoted strings outside `url()` are skipped too, so neither can invent a URL. A failed
 * `url(` resumes right where it stopped, so a run of unclosed openers stays linear.
 */
function scanCssUrls(css: string): { readonly value: string; readonly at: number }[] {
  const found: { value: string; at: number }[] = [];
  const n = css.length;
  let i = 0;
  while (i < n) {
    const ch = css[i]!;
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanCssString(css, i).end;
      continue;
    }
    if ((ch !== "u" && ch !== "U") || css.slice(i, i + 4).toLowerCase() !== "url(" || (i > 0 && CSS_NAME_CHAR_RE.test(css[i - 1]!))) {
      i++;
      continue;
    }
    let j = i + 4;
    while (j < n && isCssSpace(css[j])) j++;
    if (css[j] === '"' || css[j] === "'") {
      const str = scanCssString(css, j);
      let k = str.end;
      while (k < n && isCssSpace(css[k])) k++;
      if (str.close !== null && css[k] === ")") {
        found.push({ value: css.slice(j + 1, str.close), at: j + 1 });
        i = k + 1;
      } else {
        i = str.end;
      }
      continue;
    }
    const start = j;
    while (j < n && css[j] !== ")" && css[j] !== '"' && css[j] !== "'" && css[j] !== "(" && !isCssSpace(css[j])) j++;
    let k = j;
    while (k < n && isCssSpace(css[k])) k++;
    if (j > start && css[k] === ")") {
      found.push({ value: css.slice(start, j), at: start });
      i = k + 1;
    } else {
      i = j;
    }
  }
  return found;
}

/**
 * Local image URLs in CSS. `sourceOffset(k)` maps an index into `css` back to the document, and
 * each link takes the line where its URL value starts, not the line of its `url(` opener.
 */
function extractCssImageUrls(css: string, sourceOffset: (k: number) => number, newlines: readonly number[]): DocLink[] {
  const links: DocLink[] = [];
  for (const { value, at } of scanCssUrls(css)) {
    const lead = value.length - value.trimStart().length;
    const target = value.trim();
    if (!isLocalImageAsset(target)) continue;
    links.push({ target, line: lineAt(newlines, sourceOffset(at + lead)), isImage: true });
  }
  return links;
}

function extractScriptAssetUrls(script: string, sourceOffset: (k: number) => number, newlines: readonly number[]): DocLink[] {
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
          line: lineAt(newlines, sourceOffset(start)),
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

interface ParsedTag {
  readonly attrs: readonly ParsedAttr[];
  /** A `/` right before `>` that isn't the end of an unquoted value, as in `<svg/>` but not `<svg width=10/>`. */
  readonly selfClosing: boolean;
}

function parseTagAttributes(html: string, attrStart: number, tagEnd: number): readonly ParsedAttr[] {
  return parseTag(html, attrStart, tagEnd).attrs;
}

function parseTag(html: string, attrStart: number, tagEnd: number): ParsedTag {
  const attrs: ParsedAttr[] = [];
  let unquotedEnd = -1;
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
      // Search only inside this tag, so a quote that never closes can't scan the rest of the page.
      let end = i;
      while (end < tagEnd && html[end] !== quote) end++;
      value = html.slice(i, end);
      i = end + 1;
    } else {
      valueOffset = i;
      while (i < tagEnd && !/[\s>]/.test(html[i]!)) i++;
      value = html.slice(valueOffset, i);
      unquotedEnd = i;
    }
    attrs.push({ name, value, valueOffset });
  }
  return { attrs, selfClosing: tagEnd > attrStart && html[tagEnd - 1] === "/" && unquotedEnd !== tagEnd };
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
const END_TAG_NAME_RE = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)/;
/** Elements whose body a browser reads as text, so markup inside them is never a link. */
const TEXT_ONLY_TAGS = new Set(["textarea", "title", "xmp", "iframe", "noembed", "noframes"]);
/** HTML start tags that end svg or math foreign content, from the WHATWG tree construction rules. */
const FOREIGN_BREAKOUT_TAGS = new Set(
  "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var".split(
    " ",
  ),
);
const VOID_ELEMENTS = new Set("area base br col embed hr img input keygen link meta param source track wbr".split(" "));
/** SVG elements whose content is HTML. */
const SVG_HTML_INTEGRATION_POINTS = new Set(["foreignobject", "desc", "title"]);
/** MathML elements whose start tags, other than mglyph and malignmark, are parsed as HTML. */
const MATHML_TEXT_INTEGRATION_POINTS = new Set(["mi", "mo", "mn", "ms", "mtext"]);

type Namespace = "html" | "svg" | "math";

interface OpenElement {
  readonly name: string;
  readonly ns: Namespace;
  /** Start tags right inside it parse as HTML, because it is an HTML element or an integration point. */
  readonly htmlInside: boolean;
  readonly mathText: boolean;
}

/**
 * The open elements that decide how markup inside svg and math parses, as a stack. Plain HTML outside
 * any svg or math element isn't tracked. Inside one, every element is pushed, so an end tag such as
 * `</foreignObject>` returns to the right namespace. Names are lowercase. A count per name lets an
 * end tag with no open match skip the stack, so a run of stray end tags stays linear.
 */
class OpenElements {
  private readonly stack: OpenElement[] = [];
  private readonly counts = new Map<string, number>();

  private get top(): OpenElement | undefined {
    return this.stack.at(-1);
  }

  private push(element: OpenElement): void {
    this.stack.push(element);
    this.counts.set(element.name, (this.counts.get(element.name) ?? 0) + 1);
  }

  private pop(): OpenElement {
    const element = this.stack.pop()!;
    this.counts.set(element.name, this.counts.get(element.name)! - 1);
    return element;
  }

  /** Pops foreign elements until the current node is an HTML element, an integration point, or none. */
  private popForeign(): void {
    while (this.top !== undefined && !this.top.htmlInside) this.pop();
  }

  /** `<![CDATA[` opens a CDATA section only when the current node is an svg or math element. */
  cdataAllowed(): boolean {
    return this.top !== undefined && this.top.ns !== "html";
  }

  /** The current node when it is an svg or math `style` or `script`, whose text is CSS or script. */
  foreignRawText(): "style" | "script" | null {
    const top = this.top;
    return top !== undefined && top.ns !== "html" && (top.name === "style" || top.name === "script") ? top.name : null;
  }

  /**
   * Reads a start tag and says whether it parses as HTML. In foreign content a breakout tag such as
   * `<p>` first closes the foreign elements, and other tags stay foreign. Call `open` next unless the
   * caller consumes the element whole.
   */
  start(name: string, attr: (name: string) => string | undefined): boolean {
    const top = this.top;
    if (top === undefined) return true;
    if (top.htmlInside) return !(top.mathText && (name === "mglyph" || name === "malignmark"));
    if (FOREIGN_BREAKOUT_TAGS.has(name) || (name === "font" && ["color", "face", "size"].some((a) => attr(a) !== undefined))) {
      this.popForeign();
      return true;
    }
    return false;
  }

  open(name: string, html: boolean, selfClosing: boolean, attr: (name: string) => string | undefined): void {
    if (html) {
      if (name === "svg" || name === "math") {
        if (!selfClosing) this.push({ name, ns: name, htmlInside: false, mathText: false });
      } else if (this.stack.length > 0 && !VOID_ELEMENTS.has(name)) {
        this.push({ name, ns: "html", htmlInside: true, mathText: false });
      }
      return;
    }
    if (selfClosing) return;
    const parent = this.top!;
    const ns: Namespace = parent.ns === "math" && parent.name === "annotation-xml" && name === "svg" ? "svg" : parent.ns;
    const mathText = ns === "math" && MATHML_TEXT_INTEGRATION_POINTS.has(name);
    const htmlInside =
      ns === "svg"
        ? SVG_HTML_INTEGRATION_POINTS.has(name)
        : mathText || (name === "annotation-xml" && /^(?:text\/html|application\/xhtml\+xml)$/i.test(attr("encoding") ?? ""));
    this.push({ name, ns, htmlInside, mathText });
  }

  /** Applies an end tag. It closes the nearest open element with its name, and `</p>` or `</br>` breaks out of svg or math. */
  end(name: string): void {
    const top = this.top;
    if (top === undefined) return;
    if (top.ns !== "html" && (name === "p" || name === "br")) {
      this.popForeign();
      return;
    }
    if ((this.counts.get(name) ?? 0) === 0) return;
    while (this.pop().name !== name);
  }
}

/** Lazily parses a start tag, so only the tags that need attributes pay for them. */
function lazyTag(html: string, attrStart: number, tagEnd: number): { readonly tag: () => ParsedTag; readonly attr: (name: string) => string | undefined } {
  let parsed: ParsedTag | null = null;
  const tag = () => (parsed ??= parseTag(html, attrStart, tagEnd));
  return {
    tag,
    attr: (name) => {
      const found = tag().attrs.find((a) => a.name === name);
      return found === undefined ? undefined : decodeUrl(found.value);
    },
  };
}

interface TagVisitor {
  tag(name: string, attrStart: number, tagEnd: number): void;
  /**
   * Text that holds CSS or script. HTML `<style>` and `<script>` bodies are raw text, so `decode` is
   * false. The text of an svg or math `style` or `script` element decodes character references, and
   * it arrives in pieces split by the tags and comments inside it.
   */
  rawText?(name: "style" | "script", bodyStart: number, bodyEnd: number, decode: boolean): void;
}

/**
 * Visits start tags the way a browser's tokenizer and tree builder see them. Comments, bogus
 * comments, end tags, CDATA sections, and the bodies of `<style>`, `<script>`, and text-only HTML
 * elements such as `<textarea>` are never read as start tags.
 *
 * Inside svg and math a stack of open elements tracks the namespace. `<![CDATA[` opens a CDATA
 * section only when the current node is an svg or math element. Under an HTML element, including one
 * in an integration point such as `<foreignObject>`, it is a bogus comment that ends at the first `>`.
 * Text-only and raw text rules, and `<plaintext>`, apply only to HTML elements, so `<svg><title>`
 * holds markup and `<svg><plaintext>` is an ordinary element.
 *
 * Returns false when a style, script, or text-only element has no end tag, so the rest of the
 * content went unread.
 */
function walkTags(content: string, visit: TagVisitor): boolean {
  const findClose = closingTagFinder(content);
  const open = new OpenElements();
  const n = content.length;
  let textStart = 0;
  /** Hands the text since the last token to `rawText` when it sits in a foreign style or script. */
  const flushText = (end: number) => {
    const name = open.foreignRawText();
    if (name !== null && end > textStart) visit.rawText?.(name, textStart, end, true);
    textStart = end;
  };
  let i = 0;
  while (i < n) {
    const lt = content.indexOf("<", i);
    if (lt === -1) break;
    flushText(lt);
    i = lt;

    if (content.startsWith("<!--", i)) {
      const end = content.indexOf("-->", i + 4);
      i = textStart = end === -1 ? n : end + 3;
      continue;
    }
    if (open.cdataAllowed() && content.startsWith("<![CDATA[", i)) {
      const end = content.indexOf("]]>", i + 9);
      const name = open.foreignRawText();
      if (name !== null) visit.rawText?.(name, i + 9, end === -1 ? n : end, false);
      i = textStart = end === -1 ? n : end + 3;
      continue;
    }
    const next = content[i + 1];
    if (next === "!" || next === "?") {
      // A doctype, a bogus comment, or CDATA under an HTML element. Each ends at the first >.
      const gt = content.indexOf(">", i + 2);
      i = textStart = gt === -1 ? n : gt + 1;
      continue;
    }
    if (next === "/") {
      const endMatch = END_TAG_NAME_RE.exec(content.slice(i, i + 64));
      if (endMatch === null) {
        // `</>` is dropped, and `</` before anything but a letter starts a bogus comment.
        const gt = content.indexOf(">", i + 2);
        i = textStart = gt === -1 ? n : gt + 1;
        continue;
      }
      open.end(endMatch[1]!.toLowerCase());
      i = textStart = findTagEnd(content, i) + 1;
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
    const lazy = lazyTag(content, attrStart, tagEnd);
    const html = open.start(name, lazy.attr);

    if (html && name === "plaintext") return true;
    if (html && (name === "style" || name === "script" || TEXT_ONLY_TAGS.has(name))) {
      const closing = findClose(name, tagEnd + 1);
      if (closing === null) return false;
      if (name === "style" || name === "script") visit.rawText?.(name, tagEnd + 1, closing.closeStart, false);
      i = textStart = closing.closeEnd;
      continue;
    }

    open.open(name, html, lazy.tag().selfClosing, lazy.attr);
    visit.tag(name, attrStart, tagEnd);
    i = textStart = tagEnd + 1;
  }
  flushText(n);
  return true;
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
    rawText(name, bodyStart, bodyEnd, decode) {
      // HTML style and script bodies are raw text, so character references in them stay as written.
      // An svg or math style or script holds ordinary text, whose references decode.
      const raw = content.slice(bodyStart, bodyEnd);
      const decoded = decode ? decodeReferences(raw, bodyStart, "text", false) : null;
      const body = decoded?.text ?? raw;
      const sourceOffset = decoded === null ? (k: number) => bodyStart + k : (k: number) => decoded.offsets[k]!;
      rawLinks.push(...(name === "style" ? extractCssImageUrls(body, sourceOffset, newlines) : extractScriptAssetUrls(body, sourceOffset, newlines)));
    },
    tag(tag, attrStart, tagEnd) {
      for (const attr of parseTagAttributes(content, attrStart, tagEnd)) {
        const isImageTag = tag === "img" || tag === "source";
        const reads = (isImageTag && (attr.name === "src" || attr.name === "srcset")) || (tag === "a" && attr.name === "href") || attr.name === "style";
        if (!reads) continue;
        // Decode first, then split, the way a browser hands the value to each attribute's parser.
        const decoded = decodeAttrValue(attr.value, attr.valueOffset);
        if (attr.name === "style") {
          rawLinks.push(...extractCssImageUrls(decoded.text, (k) => decoded.offsets[k]!, newlines));
        } else if (attr.name === "srcset") {
          for (const candidate of parseSrcsetCandidates(decoded.text)) {
            rawLinks.push({ target: candidate.url, line: lineAt(newlines, decoded.offsets[candidate.offset]!), isImage: true });
          }
        } else {
          const { value, offset } = stripHtmlSpace(decoded);
          if (value !== "") rawLinks.push({ target: value, line: lineAt(newlines, offset), isImage: isImageTag });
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
  return htmlText(content).text;
}

/** The text `extractHtmlText` returns, and false for `complete` when a style or script has no end tag. */
function htmlText(content: string): { readonly text: string; readonly complete: boolean } {
  const findClose = closingTagFinder(content);
  const open = new OpenElements();
  const parts: string[] = [];
  let complete = true;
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

    if (open.cdataAllowed() && content.startsWith("<![CDATA[", i)) {
      // A CDATA section in svg or math is text that never holds a heading. It keeps only its line breaks.
      const end = content.indexOf("]]>", i + 9);
      const endIdx = end === -1 ? n : end + 3;
      parts.push(newlinesOnly(content.slice(i, endIdx)));
      i = endIdx;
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
      // A doctype or bogus comment ends at the first >, quotes or not. An end tag can hold quoted
      // attribute values, so it ends where a start tag would.
      const gt = content[i + 1] === "/" ? findTagEnd(content, i) : content.indexOf(">", i + 2);
      const tagEnd = gt === -1 ? n - 1 : gt;
      const endName = content[i + 1] === "/" ? END_TAG_NAME_RE.exec(content.slice(i, i + 64)) : null;
      if (endName !== null) open.end(endName[1]!.toLowerCase());
      const raw = content.slice(i, tagEnd + 1);
      parts.push(raw.includes("\n") ? newlinesOnly(raw) : " ");
      i = tagEnd + 1;
      continue;
    }

    const tag = nameMatch[1]!.toLowerCase();
    const tagEnd = findTagEnd(content, i);
    const lazy = lazyTag(content, i + 1 + nameMatch[1]!.length, tagEnd);
    const html = open.start(tag, lazy.attr);

    if (html && tag === "plaintext") {
      // Everything after <plaintext> is literal text, with no tags and no character references.
      const rawTag = content.slice(i, tagEnd + 1);
      parts.push(rawTag.includes("\n") ? newlinesOnly(rawTag) : " ", content.slice(tagEnd + 1));
      break;
    }

    // A self-closed svg or math style or script is empty, so only an open one starts raw text here.
    if ((tag === "style" || tag === "script") && (html || !lazy.tag().selfClosing)) {
      const closing = findClose(tag, tagEnd + 1);
      if (closing === null) complete = false;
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

    open.open(tag, html, lazy.tag().selfClosing, lazy.attr);
    const rawTag = content.slice(i, tagEnd + 1);
    parts.push(rawTag.includes("\n") ? newlinesOnly(rawTag) : " ");
    i = tagEnd + 1;
  }

  const text = parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n");
  return { text, complete };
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
    const heading = atxHeading(line, false);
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
