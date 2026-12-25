import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type ReportFormat = "markdown" | "json";

export interface CitedPath {
  readonly raw: string;
  readonly path: string;
  readonly line: number | null;
  readonly lineEnd: number | null;
  readonly source: "prose" | "github-url" | "stack-frame";
  /**
   * The report pins the path to the repository root, with a leading `./` or a GitHub blob link,
   * so only that exact path counts. A tail match elsewhere in the tree is a different file.
   */
  readonly anchored?: boolean;
  /** For a GitHub blob link, the `owner/name` and the ref it points at. */
  readonly github?: { readonly repository: string; readonly ref: string };
  /**
   * A bare name in running prose, with no directory, line, or backticks, such as `Node.js`. It
   * counts as a citation only when the repository has it, the same rule weak symbols follow.
   */
  readonly weak?: boolean;
  /** A call such as `parse_header()`, or a name after `function`, sits on the same line next to the path. */
  readonly functionNear?: boolean;
}

export interface CitedSymbol {
  readonly name: string;
  readonly source: "prose" | "stack-frame";
  /**
   * A plain backticked word such as `getparameter`. It counts as a citation only when the
   * repository defines it, because an absent English word proves nothing about the report. A
   * lowercase dotted name with no call, such as `catalog.location.delete`, counts once the
   * repository has it, since it may be a permission or config key rather than code.
   */
  readonly weak?: boolean;
}

export type CodeBlockKind = "shell" | "http-request" | "script" | "stack-trace" | "other";

export interface CodeBlock {
  readonly lang: string | null;
  readonly content: string;
  readonly kind: CodeBlockKind;
  readonly nonEmptyLines: number;
  readonly placeholders: readonly string[];
  readonly concrete: boolean;
}

export interface ReportSection {
  readonly heading: string;
  readonly text: string;
}

export interface ReportClaims {
  readonly severity: string | null;
  readonly cvss: number | null;
  readonly cwe: readonly string[];
}

export interface ParsedReport {
  readonly id: string;
  readonly format: ReportFormat;
  readonly title: string;
  readonly text: string;
  readonly sections: readonly ReportSection[];
  readonly citedPaths: readonly CitedPath[];
  readonly symbols: readonly CitedSymbol[];
  readonly codeBlocks: readonly CodeBlock[];
  readonly claims: ReportClaims;
  readonly speculativePhrases: readonly string[];
  readonly untrustedInputMentions: readonly string[];
  readonly hasReproSection: boolean;
  /** Bare file names the report itself supplies, such as a PoC it compiles or a patch it attaches. */
  readonly reporterFiles: readonly string[];
}

export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".py", ".go", ".rs", ".rb",
  ".java", ".kt", ".php", ".cs", ".swift", ".scala", ".sh",
  ".json", ".yaml", ".yml", ".toml", ".html", ".vue", ".svelte",
]);

const CODE_EXTENSIONS: ReadonlySet<string> = new Set(
  [...SOURCE_EXTENSIONS].filter((e) => ![".json", ".yaml", ".yml", ".toml", ".html"].includes(e)),
);

const CITABLE_EXT_PATTERN = [...SOURCE_EXTENSIONS].map((e) => e.slice(1)).sort((a, b) => b.length - a.length).join("|");

const PATH_PATTERN = new RegExp(
  String.raw`(?<![\w/\\.@-])((?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w@.-]+[\\/])*[\w@-][\w@.-]*\.(?:${CITABLE_EXT_PATTERN}))(?![\w(-]|\.[\w])` +
    String.raw`(?::(\d+)(?:-(\d+)|:\d+)?|#L(\d+)(?:-L?(\d+))?)?`,
  "g",
);

const BACKTICK_PATH = new RegExp(
  "`(/?(?:[^`\\n/]+/)*[^`\\n/]+\\.(?:" +
    CITABLE_EXT_PATTERN +
    "))(?::(\\d+)(?:-(\\d+)|:\\d+)?|#L(\\d+)(?:-L?(\\d+))?)?`",
  "g",
);

const GITHUB_BLOB_URL =
  /https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/blob\/([^/\s]+)\/([^\s#)>\]"'`]+)(?:#L(\d+)(?:-L(\d+))?)?/g;

/** Group 1 is any text before the scheme in the same run, so each run is scanned once. */
const ANY_URL = /(?<![a-z0-9+.-])(?=[a-z0-9+.-]+:\/\/[^\s)>\]"'`])([a-z0-9+.-]*?)(\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]"'`]+)/gi;

const SPECULATIVE_PHRASES = [
  "could potentially",
  "an attacker could potentially",
  "may allow",
  "might allow",
  "could allow",
  "may lead to",
  "could lead to",
  "might lead to",
  "theoretically",
  "in theory",
  "it is possible that",
  "potential privilege escalation",
  "could result in",
  "if an attacker were able",
];

const UNTRUSTED_INPUT_TERMS = [
  "unauthenticated",
  "http request",
  "any request",
  "query string",
  "query parameter",
  "request header",
  "request body",
  "header",
  "url",
  "remote attacker",
  "network client",
  "attacker-controlled",
  "user-supplied",
  "user input",
  "request",
  "query",
];

const EXTERNAL_SYMBOLS: ReadonlySet<string> = new Set([
  "__proto__", "constructor", "prototype", "eval", "fetch", "require",
  "Object.prototype", "Object.assign", "Object.create", "JSON.parse", "JSON.stringify",
  "Math.random", "crypto.randomBytes", "crypto.getRandomValues", "decodeURIComponent",
  "encodeURIComponent", "path.join", "path.resolve", "path.normalize", "setTimeout",
  "memcpy", "strcpy", "strncpy", "malloc", "free", "execSync", "exec", "spawn",
  "child_process.exec", "jwt.decode", "jwt.verify", "performance.now", "console.log",
  "Error", "RangeError", "TypeError", "SyntaxError", "ReferenceError", "Promise", "Buffer",
  "ValueError", "KeyError", "IndexError", "AttributeError", "RuntimeError", "Exception", "BaseException",
  "isinstance", "getattr", "setattr", "print", "len", "str", "dict", "list", "open",
  "fmt.Sprintf", "fmt.Errorf", "errors.New", "os.Open", "filepath.Join", "ioutil.ReadAll", "io.ReadAll",
  "strlen", "strcmp", "sprintf", "snprintf", "printf", "fileno", "realloc", "calloc", "memset", "memmove",
]);

const NON_SYMBOL_WORDS: ReadonlySet<string> = new Set([
  "curl", "wget", "bun", "node", "npm", "npx", "python", "python3", "ab", "nc", "true", "false",
  "null", "undefined", "localhost", "none", "GET", "POST",
]);

const SHELL_LANGS: ReadonlySet<string> = new Set(["sh", "bash", "shell", "zsh", "console", "terminal", "ps", "powershell"]);
const SCRIPT_LANGS: ReadonlySet<string> = new Set([
  "js", "javascript", "ts", "typescript", "mjs", "py", "python", "go", "rb", "ruby", "rust", "rs", "c", "cpp", "java", "php", "html",
]);
const SHELL_COMMAND = /^\s*(?:\$\s+)?(?:curl|wget|nc|ncat|ab|wrk|hey|python3?|node|bun|deno|npm|npx|printf|echo|mkdir|ls|cat|touch|go run|cargo run|http)\b/;
const HTTP_REQUEST_LINE = /^\s*(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+\S+\s+HTTP\/\d(?:\.\d)?\s*$/;
const PLACEHOLDER = /<(?:[A-Z_]{3,}|[a-z]+(?:[_ -][a-z]+)+)>|\[(?:PAYLOAD|TARGET|URL|HOST)\]|\b(?:TARGET_ENDPOINT|VULNERABLE_ENDPOINT|attacker\.com|victim\.com)\b/g;

const NODE_FRAME = /\bat\s+(?:async\s+)?(?:([\w$.<>]+)\s+)?\(?((?:[\w@.-]+\/)*[\w@.-]+\.[a-z]{1,5}):(\d+)(?::\d+)?\)?/g;
const NATIVE_FRAME = /#\d+\s+0x[0-9a-f]+\s+in\s+([\w:$.]+)\s+((?:[\w@.-]+\/)*[\w@.-]+\.[a-z]{1,5}):(\d+)/gi;
const PYTHON_FRAME = /File\s+"([^"]+)",\s+line\s+(\d+),\s+in\s+([\w$.<>]+)/g;

export function reportFormatFromPath(path: string): ReportFormat {
  return extname(path).toLowerCase() === ".json" ? "json" : "markdown";
}

function stringField(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

const JSON_SECTION_FIELDS: readonly (readonly [string, readonly string[]])[] = [
  ["Summary", ["summary", "description", "details", "vulnerability_information", "body"]],
  ["Steps to reproduce", ["steps_to_reproduce", "reproduction", "repro", "proof_of_concept", "poc"]],
  ["Impact", ["impact"]],
  ["Suggested fix", ["suggested_fix", "remediation", "recommendation", "fix"]],
];

export function jsonReportToMarkdown(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Report is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON report must be an object");
  }
  const obj = parsed as Record<string, unknown>;
  const lines: string[] = [];
  lines.push(`# ${stringField(obj, ["title", "name", "summary_title"]) ?? "Untitled report"}`, "");
  const severity = stringField(obj, ["severity", "severity_rating"]);
  if (severity) lines.push(`Severity: ${severity}`);
  const cvss = stringField(obj, ["cvss_score", "cvss"]);
  if (cvss) lines.push(`CVSS: ${cvss}`);
  const weakness = stringField(obj, ["weakness", "cwe"]);
  if (weakness) lines.push(`Weakness: ${weakness}`);
  const version = stringField(obj, ["affected_version", "version"]);
  if (version) lines.push(`Affected version: ${version}`);
  lines.push("");
  for (const [heading, keys] of JSON_SECTION_FIELDS) {
    const values: string[] = [];
    for (const key of keys) {
      const value = obj[key];
      let text: string | null = null;
      if (typeof value === "string" && value.trim().length > 0) text = value;
      else if (Array.isArray(value)) {
        const items = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
        if (items.length > 0) text = items.map((v, i) => `${i + 1}. ${v}`).join("\n");
      }
      if (text !== null && !values.includes(text)) values.push(text);
    }
    if (values.length > 0) {
      lines.push(`## ${heading}`, "", values.join("\n\n"), "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

interface Fence {
  readonly lang: string | null;
  readonly content: string;
}

function splitFences(markdown: string): { prose: string; fences: Fence[] } {
  const fences: Fence[] = [];
  const proseLines: string[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceMarker = "";
  let lang: string | null = null;
  let buffer: string[] = [];
  for (const line of lines) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    if (!inFence && open && open[1] !== undefined) {
      inFence = true;
      fenceMarker = open[1];
      lang = open[2] && open[2].length > 0 ? open[2].toLowerCase() : null;
      buffer = [];
      proseLines.push("");
      continue;
    }
    if (inFence && line.trim().startsWith(fenceMarker) && line.trim().replace(/[`~]/g, "").length === 0) {
      fences.push({ lang, content: buffer.join("\n") });
      inFence = false;
      proseLines.push("");
      continue;
    }
    if (inFence) {
      buffer.push(line);
      proseLines.push("");
    } else {
      proseLines.push(line);
    }
  }
  if (inFence) {
    fences.push({ lang, content: buffer.join("\n") });
  }
  return { prose: proseLines.join("\n"), fences };
}

/** The report text with fenced code blocks blanked out, keeping line positions. */
export function reportProse(markdown: string): string {
  return splitFences(markdown).prose;
}

function stripComments(line: string): string {
  return line.replace(/^\s*(?:\/\/|#(?!\d)|--|;).*$/, "").trim();
}

export function classifyCodeBlock(fence: Fence): CodeBlock {
  const rawLines = fence.content.split(/\r?\n/);
  const meaningful = rawLines.map(stripComments).filter((l) => l.length > 0);
  const frameCount =
    [...fence.content.matchAll(NODE_FRAME)].length +
    [...fence.content.matchAll(NATIVE_FRAME)].length +
    [...fence.content.matchAll(PYTHON_FRAME)].length;
  const placeholders = [...new Set([...fence.content.matchAll(PLACEHOLDER)].map((m) => m[0]))];

  let kind: CodeBlockKind = "other";
  if (frameCount >= 2 || /AddressSanitizer|Traceback \(most recent call last\)/.test(fence.content)) {
    kind = "stack-trace";
  } else if (meaningful.some((l) => HTTP_REQUEST_LINE.test(l))) {
    kind = "http-request";
  } else if ((fence.lang !== null && SHELL_LANGS.has(fence.lang)) || meaningful.some((l) => SHELL_COMMAND.test(l))) {
    kind = "shell";
  } else if (fence.lang !== null && SCRIPT_LANGS.has(fence.lang) && meaningful.length >= 2) {
    kind = "script";
  }

  const executable = kind === "shell" || kind === "http-request" || kind === "script";
  return {
    lang: fence.lang,
    content: fence.content,
    kind,
    nonEmptyLines: meaningful.length,
    placeholders,
    concrete: executable && meaningful.length >= 1 && placeholders.length === 0,
  };
}

function lineNear(prose: string, index: number, length: number): { line: number | null; lineEnd: number | null } {
  const after = prose.slice(index + length, index + length + 24);
  const afterMatch = /^[\s,(]*(?:at\s+)?lines?\s+(\d+)(?:\s*(?:-|to|–)\s*(\d+))?/i.exec(after);
  if (afterMatch && afterMatch[1] !== undefined) {
    return { line: Number(afterMatch[1]), lineEnd: afterMatch[2] !== undefined ? Number(afterMatch[2]) : null };
  }
  const before = prose.slice(Math.max(0, index - 24), index);
  const beforeMatch = /lines?\s+(\d+)(?:\s*(?:-|to)\s*(\d+))?\s+(?:of|in)\s+`?$/i.exec(before);
  if (beforeMatch && beforeMatch[1] !== undefined) {
    return { line: Number(beforeMatch[1]), lineEnd: beforeMatch[2] !== undefined ? Number(beforeMatch[2]) : null };
  }
  return { line: null, lineEnd: null };
}

const FUNCTION_NEAR = /[A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)*\(\)|\b(?:function|func|method|fn|def)\s+`?[A-Za-z_$][\w$]*/;

function functionNear(prose: string, index: number, length: number): boolean {
  const lineStart = prose.lastIndexOf("\n", index - 1) + 1;
  const newline = prose.indexOf("\n", index + length);
  const lineEnd = newline === -1 ? prose.length : newline;
  const before = prose.slice(Math.max(lineStart, index - 80), index);
  const after = prose.slice(index + length, Math.min(lineEnd, index + length + 80));
  return FUNCTION_NEAR.test(before) || FUNCTION_NEAR.test(after);
}

function normalizeCitedPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^[A-Za-z]:\//, "/")
    .replace(/^\.\//, "");
}

function citedPathOf(path: string): { path: string; anchored?: true } {
  return /^\.[\\/]/.test(path) ? { path: normalizeCitedPath(path), anchored: true } : { path: normalizeCitedPath(path) };
}

function pushPath(out: CitedPath[], cited: CitedPath): void {
  const existing = out.findIndex(
    (c) => c.path === cited.path && c.line === cited.line && c.lineEnd === cited.lineEnd && c.anchored === cited.anchored,
  );
  if (existing === -1) {
    out.push(cited);
  }
}

const COMMAND_WORDS: ReadonlySet<string> = new Set([
  "python", "python3", "python2", "node", "bun", "deno", "ruby", "perl", "php", "bash", "sh", "zsh", "go", "cargo",
  "gcc", "cc", "clang", "g++", "clang++", "make", "cmake", "java", "javac", "rustc", "curl", "wget", "sudo", "npm",
  "npx", "pip", "pip3", "uv", "uvx", "chmod", "cat", "echo", "printf", "git", "docker", "kubectl", "helm", "nc",
  "openssl", "valgrind", "gdb", "lldb", "tcc", "source", "export", "env", "time", "ts-node", "tsx",
]);

const BARE_FILE_NAME = /^(?:\.\/)?([\w][\w.+-]*\.[A-Za-z][A-Za-z0-9]{0,5})$/;

const REPORTER_FILE_NAME = /^(?:poc|exploit|repro(?:duce|ducer)?|payload|malicious|evil|rogue|attack(?:er)?|crash|trigger|fuzz|harness|test[_-]?poc|fake)[\w.+-]*$/i;

const REPORTER_FILE_CONTEXT =
  /\b(?:save[sd]?|saving|create[sd]?|creating|writes?|wrote|named|called|attach(?:ed|ment|ments)?|compile[sd]?|compiling|upload(?:ed)?|run(?:ning)?|execute[sd]?)\b[^.\n]{0,40}?`?((?:\.\/)?[\w][\w.+-]*\.[A-Za-z][A-Za-z0-9]{0,5})`?/gi;

const ATTACHMENT_HEADING = /attach|artifact|deliverable|\bfiles?\b|\bpoc\b|proof of concept|exploit/i;

function commandFiles(command: string): string[] {
  const out: string[] = [];
  for (const token of command.split(/[\s|;&<>()"'=]+/)) {
    const m = BARE_FILE_NAME.exec(token);
    if (m?.[1] !== undefined) out.push(m[1]);
  }
  return out;
}

function isCommandSpan(span: string): boolean {
  const first = span.trim().split(/\s+/)[0] ?? "";
  return /\s/.test(span.trim()) && (COMMAND_WORDS.has(first) || first.startsWith("./") || first === "$");
}

function findReporterFiles(text: string, prose: string, fences: readonly CodeBlock[]): string[] {
  const names = new Set<string>();
  for (const block of fences) {
    if (block.kind === "shell") {
      for (const line of block.content.split("\n")) for (const f of commandFiles(line)) names.add(f);
    }
    const header = /^\s*(?:\/\/|#|--|\/\*)\s*((?:\.\/)?[\w][\w.+-]*\.[A-Za-z][A-Za-z0-9]{0,5})\b/.exec(block.content);
    if (header?.[1] !== undefined) names.add(header[1].replace(/^\.\//, ""));
  }
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) {
    if (m[1] !== undefined && isCommandSpan(m[1])) for (const f of commandFiles(m[1])) names.add(f);
  }
  // A `+` or `-` after a run's last extension can't be in a file name. Blanking it keeps each name attempt to one word.
  const nameable = prose.replace(/[\w.+-]+/g, (run) => {
    const end = /^.*\.[A-Za-z]/.exec(run)?.[0].length ?? 0;
    return run.slice(0, end) + run.slice(end).replace(/[+-]/g, " ");
  });
  for (const m of nameable.matchAll(REPORTER_FILE_CONTEXT)) {
    if (m[1] !== undefined) names.add(m[1].replace(/^\.\//, ""));
  }
  let inAttachments = false;
  for (const line of text.split("\n")) {
    const heading = /^#{1,6}\s+(\S.*|.)$/.exec(line) ?? /^\s*\*\*([^*]+)\*\*:?\s*$/.exec(line);
    if (heading?.[1] !== undefined) {
      inAttachments = ATTACHMENT_HEADING.test(heading[1]);
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+`?((?:\.\/)?[\w][\w.+-]*\.[A-Za-z][A-Za-z0-9]{0,5})`?\s*(?:[-:–(]|$)/.exec(line);
    if (inAttachments && item?.[1] !== undefined) names.add(item[1].replace(/^\.\//, ""));
  }
  return [...names].sort();
}

function maskDiffPrefixes(text: string): string {
  return text
    .replace(/^((?:---|\+\+\+)[ \t]+)[ab]\//gm, (_m, lead: string) => `${lead}  `)
    .replace(/^(diff --git[ \t]+)a\/(\S+)[ \t]+b\//gm, (_m, lead: string, first: string) => `${lead}  ${first}   `);
}

function maskSystemIncludes(text: string): string {
  return text.replace(/<[\w./+-]+\.(?:h|hh|hpp|hxx)>/g, (m) => " ".repeat(m.length));
}

function diffHeaderPaths(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(/^(?:---|\+\+\+)[ \t]+[ab]\/(\S+)/gm)) if (m[1] !== undefined) out.push(m[1]);
  for (const m of content.matchAll(/^diff --git[ \t]+a\/(\S+)[ \t]+b\/(\S+)/gm)) {
    if (m[1] !== undefined) out.push(m[1]);
    if (m[2] !== undefined) out.push(m[2]);
  }
  return out;
}

function extractPaths(rawProse: string, fences: readonly CodeBlock[]): CitedPath[] {
  const out: CitedPath[] = [];
  const prose = maskSystemIncludes(maskDiffPrefixes(rawProse));
  for (const m of prose.matchAll(GITHUB_BLOB_URL)) {
    const [, owner, name, ref, path] = m;
    if (owner === undefined || name === undefined || ref === undefined || path === undefined) continue;
    pushPath(out, {
      raw: m[0],
      path: normalizeCitedPath(decodeURIComponent(path)),
      line: m[5] !== undefined ? Number(m[5]) : null,
      lineEnd: m[6] !== undefined ? Number(m[6]) : null,
      source: "github-url",
      anchored: true,
      github: { repository: `${owner}/${name}`.toLowerCase(), ref: decodeURIComponent(ref) },
    });
  }
  let withoutUrls = prose.replace(ANY_URL, (_m, lead: string, url: string) => lead + " ".repeat(url.length));
  withoutUrls = withoutUrls.replace(
    BACKTICK_PATH,
    (span: string, path: string, colonLine: string | undefined, colonEnd: string | undefined, hashLine: string | undefined, hashEnd: string | undefined, offset: number, whole: string) => {
      if (isCommandSpan(path)) return " ".repeat(span.length);
      if (/[<>{}*$]/.test(path)) return " ".repeat(span.length);
      const explicitLine = colonLine ?? hashLine;
      const explicitEnd = colonEnd ?? hashEnd;
      const near = explicitLine === undefined ? lineNear(whole, offset, span.length) : null;
      pushPath(out, {
        raw: span,
        ...citedPathOf(path),
        line: explicitLine !== undefined ? Number(explicitLine) : (near?.line ?? null),
        lineEnd: explicitEnd !== undefined ? Number(explicitEnd) : (near?.lineEnd ?? null),
        source: "prose",
        ...(functionNear(whole, offset, span.length) ? { functionNear: true } : {}),
      });
      return " ".repeat(span.length);
    },
  );
  for (const m of withoutUrls.matchAll(PATH_PATTERN)) {
    const path = m[1];
    if (path === undefined || m.index === undefined) continue;
    const explicitLine = m[2] ?? m[4];
    const explicitEnd = m[3] ?? m[5];
    const near = explicitLine === undefined ? lineNear(withoutUrls, m.index, m[0].length) : null;
    const line = explicitLine !== undefined ? Number(explicitLine) : (near?.line ?? null);
    pushPath(out, {
      raw: m[0],
      ...citedPathOf(path),
      line,
      lineEnd: explicitEnd !== undefined ? Number(explicitEnd) : (near?.lineEnd ?? null),
      source: "prose",
      ...(line === null && !/[\\/]/.test(path) ? { weak: true } : {}),
      ...(functionNear(withoutUrls, m.index, m[0].length) ? { functionNear: true } : {}),
    });
  }
  for (const block of fences) {
    for (const path of diffHeaderPaths(block.content)) {
      pushPath(out, { raw: path, ...citedPathOf(path), line: null, lineEnd: null, source: "prose" });
    }
    if (block.kind !== "stack-trace" && block.kind !== "other") continue;
    for (const m of block.content.matchAll(NODE_FRAME)) {
      if (m[2] === undefined) continue;
      pushPath(out, { raw: m[0], ...citedPathOf(m[2]), line: Number(m[3]), lineEnd: null, source: "stack-frame" });
    }
    for (const m of block.content.matchAll(NATIVE_FRAME)) {
      if (m[2] === undefined) continue;
      pushPath(out, { raw: m[0], ...citedPathOf(m[2]), line: Number(m[3]), lineEnd: null, source: "stack-frame" });
    }
    for (const m of block.content.matchAll(PYTHON_FRAME)) {
      if (m[1] === undefined) continue;
      pushPath(out, { raw: m[0], ...citedPathOf(m[1]), line: Number(m[2]), lineEnd: null, source: "stack-frame" });
    }
  }
  return out;
}

const IDENT = String.raw`[A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)*`;

const FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...SOURCE_EXTENSIONS,
  ".patch", ".diff", ".txt", ".md", ".log", ".pdf", ".zip", ".gz", ".tgz", ".tar", ".png", ".jpg", ".jpeg", ".gif",
  ".htm", ".xml", ".csv", ".pem", ".crt", ".key", ".bin", ".exe", ".so", ".dll", ".o", ".out", ".har", ".pcap",
]);

function looksLikeSymbol(name: string, hadParens: boolean): boolean {
  if (NON_SYMBOL_WORDS.has(name)) return false;
  if (!hadParens && !name.includes("::") && !name.includes("->") && FILE_EXTENSIONS.has(extname(name).toLowerCase())) {
    return false;
  }
  if (hadParens) return true;
  if (name.includes(".") || name.includes("_") || name.includes("::") || name.includes("->")) return true;
  if (/[a-z][A-Z]/.test(name)) return true;
  if (/^[A-Z][a-z]+[A-Z]/.test(name)) return true;
  if (/^[A-Z][A-Z0-9_]{3,}$/.test(name)) return true;
  return false;
}

function looksLikeWeakSymbol(name: string): boolean {
  return /^[a-z][a-z0-9]{4,}$/.test(name) && !NON_SYMBOL_WORDS.has(name);
}

const HOST_SUFFIXES: ReadonlySet<string> = new Set([
  "example", "test", "invalid", "localhost", "com", "org", "net", "edu", "gov", "mil", "uk", "de", "fr", "jp", "cn", "ru", "eu",
]);

function looksLikeHostname(name: string): boolean {
  if (!/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/.test(name)) return false;
  return HOST_SUFFIXES.has(name.slice(name.lastIndexOf(".") + 1));
}

function looksLikeDottedKey(name: string): boolean {
  return /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/.test(name);
}

function extractSymbols(prose: string, fences: readonly CodeBlock[]): CitedSymbol[] {
  const seen = new Set<string>();
  const out: CitedSymbol[] = [];
  const add = (name: string, source: CitedSymbol["source"], weak = false): void => {
    const cleaned = name.replace(/\(\)$/, "");
    if (cleaned.length < 2 || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(weak ? { name: cleaned, source, weak } : { name: cleaned, source });
  };
  const withoutUrls = prose.replace(ANY_URL, "$1 ");
  const weak: string[] = [];
  for (const m of withoutUrls.matchAll(/`([^`\n]+)`/g)) {
    const span = m[1];
    if (span === undefined) continue;
    const whole = new RegExp("^(" + IDENT + ")(\\(\\))?$").exec(span);
    if (whole?.[1] !== undefined) {
      const called = whole[2] !== undefined;
      if (!called && looksLikeHostname(whole[1])) continue;
      if (looksLikeSymbol(whole[1], called)) {
        if (!called && looksLikeDottedKey(whole[1])) weak.push(whole[1]);
        else add(whole[1], "prose");
      } else if (looksLikeWeakSymbol(whole[1])) weak.push(whole[1]);
      continue;
    }
    if (isCommandSpan(span)) continue;
    for (const c of span.matchAll(new RegExp("(?<![\\w$.:>-])(" + IDENT + ")\\s*\\(", "g"))) {
      if (c[1] !== undefined && looksLikeSymbol(c[1], true)) add(c[1], "prose");
    }
    for (const c of span.matchAll(/(?<![\w$.:>-])([A-Za-z_]\w*(?:(?:->|::)[A-Za-z_]\w*)+)/g)) {
      if (c[1] !== undefined) add(c[1], "prose");
    }
  }
  for (const m of withoutUrls.matchAll(new RegExp("(?<![\\w`.$/:>-])(" + IDENT + ")\\(\\)", "g"))) {
    if (m[1] !== undefined && looksLikeSymbol(m[1], true)) add(m[1], "prose");
  }
  for (const m of withoutUrls.replace(/`[^`\n]*`/g, " ").matchAll(/(?<![\w$.:>-])([A-Za-z_]\w*(?:(?:->|::)[A-Za-z_]\w*)+)/g)) {
    if (m[1] !== undefined) add(m[1], "prose");
  }
  for (const name of weak) add(name, "prose", true);
  for (const block of fences) {
    if (block.kind !== "stack-trace" && block.kind !== "other") continue;
    for (const m of block.content.matchAll(NODE_FRAME)) {
      if (m[1] !== undefined && !m[1].startsWith("<")) add(m[1], "stack-frame");
    }
    for (const m of block.content.matchAll(NATIVE_FRAME)) {
      if (m[1] !== undefined) add(m[1], "stack-frame");
    }
    for (const m of block.content.matchAll(PYTHON_FRAME)) {
      if (m[3] !== undefined && !m[3].startsWith("<")) add(m[3], "stack-frame");
    }
  }
  return out;
}

/**
 * The level and text of a Markdown heading, without its closing hashes, or null. It accepts what
 * `/^(#{1,6})\s+(.+?)\s*#*\s*$/` accepts, but that pattern takes cubic time on a run of spaces.
 */
export function parseHeading(line: string): { readonly level: number; readonly text: string } | null {
  const [lead, hashes] = /^(#{1,6})\s+/.exec(line) ?? [];
  if (lead === undefined || hashes === undefined) return null;
  const body = line.slice(lead.length).trimEnd();
  if (body === "") {
    const blank = /^#{1,6}\s+(.)\s*$/.exec(line)?.[1];
    return blank === undefined ? null : { level: hashes.length, text: blank };
  }
  const text = body.replace(/(?<!#)#+$/, "").trimEnd() || body.slice(0, 1);
  return /^.*$/.test(text) ? { level: hashes.length, text } : null;
}

function splitSections(markdown: string): ReportSection[] {
  const sections: ReportSection[] = [];
  let heading = "(preamble)";
  let buffer: string[] = [];
  let inFence = false;
  const flush = (): void => {
    const text = buffer.join("\n").trim();
    if (text.length > 0 || heading !== "(preamble)") {
      sections.push({ heading, text });
    }
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) inFence = !inFence;
    const h = inFence ? null : parseHeading(line);
    if (h !== null) {
      flush();
      heading = h.text;
      buffer = [line];
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function extractClaims(text: string): ReportClaims {
  const sev =
    /\bseverity\b\W{0,4}(critical|high|medium|moderate|low)\b/i.exec(text) ??
    /\b(critical|high|medium|moderate|low)\b\s+severity/i.exec(text) ??
    /^#+\s*(critical)\b/im.exec(text);
  const cvss = /\bCVSS(?:v?3(?:\.\d)?)?\b[^\d\n]{0,12}(\d{1,2}(?:\.\d)?)/i.exec(text);
  const cvssValue = cvss && cvss[1] !== undefined ? Number(cvss[1]) : null;
  const cwe = [...new Set([...text.matchAll(/\bCWE-\d{1,5}\b/g)].map((m) => m[0]))];
  return {
    severity: sev && sev[1] !== undefined ? sev[1].toLowerCase() : null,
    cvss: cvssValue !== null && cvssValue >= 0 && cvssValue <= 10 ? cvssValue : null,
    cwe,
  };
}

function findPhrases(text: string, phrases: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return phrases.filter((p) => new RegExp(`(?<![\\w-])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(lower));
}

function unescapeMarkdown(prose: string): string {
  let out = "";
  let i = 0;
  while (i < prose.length) {
    const ch = prose[i] as string;
    const next = prose[i + 1];
    if (ch === "\\" && next !== undefined && /[!-/:-@[-`{-~]/.test(next)) {
      out += next === "`" ? " " : next;
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(prose.slice(i))?.[0] ?? "`";
      const close = new RegExp(`(?<!\`)${run}(?!\`)`, "g");
      close.lastIndex = i + run.length;
      const end = close.exec(prose);
      const stop = end === null ? i + run.length : end.index + run.length;
      out += prose.slice(i, stop);
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseReport(raw: string, options: { readonly id: string; readonly format?: ReportFormat }): ParsedReport {
  const format = options.format ?? (raw.trimStart().startsWith("{") ? "json" : "markdown");
  const text = format === "json" ? jsonReportToMarkdown(raw) : raw.replace(/\r\n/g, "\n");
  const { prose, fences } = splitFences(text);
  const plain = unescapeMarkdown(prose);
  const codeBlocks = fences.map(classifyCodeBlock);
  const titleMatch = /^#\s+(\S(?:.*\S)?|.)/m.exec(prose);
  const firstLine = prose.split("\n").find((l) => l.trim().length > 0) ?? "";
  const sections = splitSections(text);
  return {
    id: options.id,
    format,
    title: (titleMatch?.[1] ?? firstLine).trim().slice(0, 300),
    text,
    sections,
    citedPaths: extractPaths(plain, codeBlocks),
    symbols: extractSymbols(plain, codeBlocks),
    codeBlocks,
    claims: extractClaims(prose),
    speculativePhrases: findPhrases(prose, SPECULATIVE_PHRASES),
    untrustedInputMentions: findPhrases(prose, UNTRUSTED_INPUT_TERMS),
    hasReproSection: sections.some((s) => /repro|proof of concept|\bpoc\b|steps/i.test(s.heading)),
    reporterFiles: findReporterFiles(text, plain, codeBlocks),
  };
}

export interface RepoIndex {
  readonly root: string;
  /** Other absolute spellings of the root, such as the --repo path before symlinks resolved. */
  readonly rootAliases?: readonly string[];
  /** Names the project goes by, such as "curl", so a cited curl/lib/url.c can drop the prefix. */
  readonly repoNames?: readonly string[];
  /** The `owner/name` of the checkout's GitHub origin, lowercased, or null when there is none. */
  readonly githubRepository?: string | null;
  /**
   * Whether `relPath` at `ref` is the file sec-triage indexed. For a file the index lacks, whether
   * `ref` is the checked-out commit. Without Git, nothing confirms.
   */
  confirmsRevision?(ref: string, relPath: string): boolean;
  readonly files: readonly string[];
  readonly extensions: ReadonlySet<string>;
  readonly truncated: boolean;
  readonly source: "git-tracked" | "directory-walk";
  readonly symbolSearchComplete: boolean;
  readonly opaqueFiles: readonly string[];
  readonly opaqueDirs: readonly string[];
  isOpaque(relPath: string): boolean;
  read(relPath: string, options?: { cache?: boolean }): string | null;
}

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  ".git", "node_modules", "dist", "build", "out", "coverage", "vendor", "target", ".next", ".turbo", ".venv", "__pycache__",
]);

const MAX_INDEXED_FILE_BYTES = 1_000_000;

const NON_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".csv", ".lock", ".lockb", ".log",
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".pdf", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".bmp", ".tif", ".tiff", ".avif", ".heic", ".icns", ".psd", ".pxm", ".xcf", ".fig", ".sketch",
  ".mp3", ".mp4", ".m4a", ".wav", ".ogg", ".flac", ".webm", ".mov", ".avi", ".mkv",
]);

const NON_CODE_BASENAMES: ReadonlySet<string> = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "go.sum",
]);

const MAX_NON_SOURCE_SCAN_BYTES = 64_000_000;

function mayHoldSymbols(rel: string): boolean {
  return !NON_CODE_EXTENSIONS.has(extname(rel).toLowerCase()) && !NON_CODE_BASENAMES.has(basename(rel));
}

function insideGitCheckout(absRoot: string): boolean {
  let dir = absRoot;
  for (;;) {
    try {
      lstatSync(join(dir, ".git"));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return true;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

interface TrackedEntry {
  readonly path: string;
  readonly gitlink: boolean;
  readonly symlink: boolean;
}

function gitWorkTreeState(absRoot: string): "inside" | "outside" | "unknown" {
  const proc = spawnSync("git", ["-C", absRoot, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
  if (proc.error !== undefined) return "unknown";
  if (proc.status === 0 && proc.stdout.trim() === "true") return "inside";
  if (proc.status === 0) return "unknown";
  return /not a git repository/i.test(proc.stderr) ? "outside" : "unknown";
}

function listTrackedFiles(absRoot: string): TrackedEntry[] | null {
  const state = gitWorkTreeState(absRoot);
  const hinted =
    insideGitCheckout(absRoot) || process.env.GIT_DIR !== undefined || process.env.GIT_WORK_TREE !== undefined;
  if (state === "outside" && !hinted) return null;
  if (state !== "inside") {
    throw new Error(
      `${absRoot} may be a Git checkout but sec-triage couldn't confirm it with git rev-parse. ` +
        "sec-triage refuses to fall back to a directory walk because that could send ignored files to Jev.",
    );
  }
  const proc = spawnSync("git", ["-C", absRoot, "ls-files", "-z", "--cached", "--stage"], {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (proc.error !== undefined || proc.status !== 0) {
    const detail = proc.error?.message ?? proc.stderr.toString("utf8").trim();
    throw new Error(
      `${absRoot} is inside a Git checkout but git ls-files failed (${detail}). ` +
        "sec-triage refuses to fall back to a directory walk because that could send ignored files to Jev.",
    );
  }
  const entries: TrackedEntry[] = [];
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(proc.stdout);
  } catch {
    throw new Error(`git ls-files returned a path that isn't valid UTF-8 in ${absRoot}. sec-triage fails closed instead of guessing.`);
  }
  for (const record of decoded.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const mode = record.slice(0, record.indexOf(" "));
    entries.push({ path: record.slice(tab + 1), gitlink: mode === "160000", symlink: mode === "120000" });
  }
  return entries;
}

function within(absRoot: string, p: string): boolean {
  return p === absRoot || p.startsWith(absRoot.endsWith(sep) ? absRoot : absRoot + sep);
}

function linkTarget(absRoot: string, abs: string): string | null {
  try {
    const real = realpathSync(abs);
    return within(absRoot, real) ? relative(absRoot, real).split(sep).join("/") : null;
  } catch {
    return null;
  }
}

function typeOnDisk(absRoot: string, rel: string): "dir" | "file" | null {
  try {
    const st = lstatSync(join(absRoot, rel));
    return st.isDirectory() ? "dir" : st.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

function inIgnoredDir(rel: string): boolean {
  return rel.split("/").slice(0, -1).some((seg) => IGNORED_DIRS.has(seg));
}

function projectNames(absRoot: string, suppliedRoot: string, git: boolean): string[] {
  const names = new Set<string>();
  for (const dir of [absRoot, suppliedRoot]) {
    const base = basename(dir).toLowerCase();
    if (base.length > 0) names.add(base);
    const beforeAt = base.split("@")[0] ?? "";
    if (beforeAt.length > 0) names.add(beforeAt);
  }
  if (git) {
    const proc = spawnSync("git", ["-C", absRoot, "config", "--get", "remote.origin.url"], { encoding: "utf8" });
    const url = proc.status === 0 ? proc.stdout.trim() : "";
    const m = /([^/:]+?)(?:\.git)?\/?$/.exec(url);
    if (m?.[1] !== undefined) names.add(m[1].toLowerCase());
  }
  return [...names].sort();
}

const GIT_LOOKUP_TIMEOUT_MS = 10_000;

/** `GIT_ALLOW_PROTOCOL` stops the fetch on a Git too old for `GIT_NO_LAZY_FETCH`, such as 2.39.3. */
function gitText(absRoot: string, args: readonly string[], timeout = GIT_LOOKUP_TIMEOUT_MS): string | null {
  const proc = spawnSync("git", ["-C", absRoot, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" },
    timeout,
  });
  return proc.status === 0 ? proc.stdout.trim() : null;
}

/** The `owner/name` of a GitHub origin URL, in HTTPS, SSH, or scp form. */
export function githubRepositoryOf(url: string): string | null {
  const m = /github\.com[:/]+([^/\s:]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m?.[1] !== undefined && m[2] !== undefined ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

const SAFE_REF = /^[\w][\w.\-]*$/;

function gitRevisionCheck(
  absRoot: string,
  hasFile: (rel: string) => boolean,
  timeout?: number,
): (ref: string, relPath: string) => boolean {
  const lookup = (args: readonly string[]): string | null => gitText(absRoot, args, timeout);
  let head: string | null | undefined;
  return (ref, relPath) => {
    if (!SAFE_REF.test(ref) || ref.includes("..")) return false;
    const commit =
      lookup(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) ??
      lookup(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${ref}^{commit}`]);
    if (commit === null) return false;
    if (!hasFile(relPath)) {
      head ??= lookup(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      return head !== null && commit === head;
    }
    const cited = lookup(["rev-parse", "--verify", "--quiet", `${commit}:./${relPath}`]);
    const local = lookup(["hash-object", "--", relPath]);
    return cited !== null && cited === local;
  };
}

export function indexRepo(
  root: string,
  options: { readonly maxFiles?: number; readonly useGit?: boolean; readonly gitTimeoutMs?: number } = {},
): RepoIndex {
  const maxFiles = options.maxFiles ?? 50_000;
  const useGit = options.useGit ?? true;
  const suppliedRoot = resolve(root);
  const absRoot = realpathSync(suppliedRoot);
  if (!statSync(absRoot).isDirectory()) {
    throw new Error(`Repository root is not a directory: ${root}`);
  }
  let files: string[] = [];
  let truncated = false;
  let symbolSearchComplete = true;
  const opaqueFiles = new Set<string>();
  const opaqueDirs = new Set<string>();
  const tracked = useGit ? listTrackedFiles(absRoot) : null;
  if (tracked !== null) {
    const trackedFiles = new Set<string>();
    const trackedDirs = new Set<string>([""]);
    for (const entry of tracked) {
      if (entry.gitlink || entry.symlink) continue;
      trackedFiles.add(entry.path);
      for (let p = entry.path; ; ) {
        p = p.slice(0, Math.max(0, p.lastIndexOf("/")));
        if (trackedDirs.has(p)) break;
        trackedDirs.add(p);
      }
    }
    const listings = new Map<string, ReadonlySet<string> | null>();
    const listing = (dir: string): ReadonlySet<string> | null => {
      let names = listings.get(dir);
      if (names === undefined) {
        try {
          names = realpathSync(dir) === dir ? new Set(readdirSync(dir)) : null;
        } catch {
          names = null;
        }
        listings.set(dir, names);
      }
      return names;
    };
    // A case-insensitive disk opens other spellings, and realpathSync on macOS throws for an unreadable file.
    const isRealPath = (abs: string, mode: number): boolean =>
      ((mode & 0o444) === 0o444 && listing(dirname(abs))?.has(basename(abs)) === true) || realpathSync(abs) === abs;
    const ordered = [...tracked.filter((e) => !inIgnoredDir(e.path)), ...tracked.filter((e) => inIgnoredDir(e.path))];
    for (const { path: rel, gitlink, symlink } of ordered) {
      if (gitlink) {
        opaqueDirs.add(rel);
        symbolSearchComplete = false;
        continue;
      }
      const holdsSymbols = mayHoldSymbols(rel);
      const abs = join(absRoot, rel);
      // An index symlink is never source, even when the checkout wrote it out as a plain file
      // holding the link text, as Git does with core.symlinks off.
      let usable = false;
      let inTree: "file" | "absent" | "other" = "other";
      try {
        const st = lstatSync(abs);
        const isFile = st.isFile();
        inTree = isFile ? "file" : "other";
        usable = !symlink && isFile && isRealPath(abs, st.mode);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") inTree = "absent";
        usable = false;
      }
      if (!usable) {
        opaqueFiles.add(rel);
        if (!symlink) {
          if (holdsSymbols || inTree === "other") symbolSearchComplete = false;
          continue;
        }
        const target = linkTarget(absRoot, abs);
        const onDisk = target === null ? null : typeOnDisk(absRoot, target);
        const covered =
          target !== null &&
          (trackedFiles.has(target)
            ? onDisk === "file" && (!holdsSymbols || mayHoldSymbols(target))
            : trackedDirs.has(target) && onDisk === "dir");
        if (!covered) symbolSearchComplete = false;
        continue;
      }
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      files.push(rel);
    }
  }
  const walk = (dir: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      opaqueDirs.add(relative(absRoot, dir).split(sep).join("/"));
      symbolSearchComplete = false;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const rel = relative(absRoot, abs).split(sep).join("/");
        if (extname(entry.name) === "") opaqueDirs.add(rel);
        else opaqueFiles.add(rel);
        if (mayHoldSymbols(rel)) symbolSearchComplete = false;
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) opaqueDirs.add(relative(absRoot, abs).split(sep).join("/"));
        else walk(abs);
      } else if (entry.isFile()) {
        files.push(relative(absRoot, abs).split(sep).join("/"));
      }
    }
  };
  if (tracked === null) walk(absRoot);
  files = [...files].sort();
  const fileSet = new Set(files);
  const extensions = new Set(files.map((f) => extname(f).toLowerCase()).filter((e) => e.length > 0));
  const cache = new Map<string, string | null>();
  return {
    root: absRoot,
    rootAliases: suppliedRoot === absRoot ? [] : [suppliedRoot],
    repoNames: projectNames(absRoot, suppliedRoot, tracked !== null),
    githubRepository: tracked !== null ? githubRepositoryOf(gitText(absRoot, ["config", "--get", "remote.origin.url"]) ?? "") : null,
    ...(tracked !== null ? { confirmsRevision: gitRevisionCheck(absRoot, (rel) => fileSet.has(rel), options.gitTimeoutMs) } : {}),
    files,
    extensions,
    truncated,
    source: tracked !== null ? "git-tracked" : "directory-walk",
    symbolSearchComplete: symbolSearchComplete && !truncated,
    opaqueFiles: [...opaqueFiles].sort(),
    opaqueDirs: [...opaqueDirs].sort(),
    isOpaque(relPath: string): boolean {
      for (let p = relPath; p.length > 0; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) {
        if (opaqueFiles.has(p) || opaqueDirs.has(p)) return true;
      }
      return false;
    },
    read(relPath: string, options?: { cache?: boolean }): string | null {
      if (!fileSet.has(relPath)) return null;
      if (cache.has(relPath)) return cache.get(relPath) ?? null;
      const abs = join(absRoot, relPath);
      let content: string | null = null;
      try {
        // Checked on every read, because the tree can change after it was indexed.
        const st = realpathSync(abs) === abs ? lstatSync(abs) : null;
        if (st?.isFile() && st.size <= MAX_INDEXED_FILE_BYTES) {
          const buf = readFileSync(abs);
          content = buf.includes(0) ? null : buf.toString("utf8");
        }
      } catch {
        content = null;
      }
      if (options?.cache !== false) cache.set(relPath, content);
      return content;
    },
  };
}

export function safeResolve(absRoot: string, relPath: string): string | null {
  if (relPath.length === 0 || relPath.includes("\0") || isAbsolute(relPath)) return null;
  const candidate = resolve(absRoot, relPath);
  if (!within(absRoot, candidate)) return null;
  if (!existsSync(candidate)) return candidate;
  try {
    const real = realpathSync(candidate);
    if (!within(absRoot, real)) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * `ambiguous` means a bare or partial name matches more than one tracked file, such as
 * `Chart.yaml` in a repository full of chart fixtures. `reporter-file` means the report supplies
 * the file itself, such as a PoC it compiles. `unresolved` means a GitHub blob link names another
 * repository or a revision this checkout can't confirm. `runtime-path` means an absolute path under
 * a system directory such as `/tmp` or `/etc` that matches no tracked file, so it names a place on a
 * running machine. None is evidence for or against the report.
 */
export type PathStatus =
  | "found"
  | "missing"
  | "out-of-bounds"
  | "unindexed"
  | "ambiguous"
  | "reporter-file"
  | "unresolved"
  | "runtime-path";

export type PathResolution = "exact" | "suffix" | "basename" | "repo-prefix";

export interface PathCheck {
  readonly cited: string;
  readonly path: string;
  readonly source: CitedPath["source"];
  readonly status: PathStatus;
  readonly resolvedPath: string | null;
  readonly resolution: PathResolution | null;
  /** How many tracked files a bare or partial name matched, when it matched more than one. */
  readonly candidates?: number;
  readonly line: number | null;
  readonly lineEnd: number | null;
  readonly lineCount: number | null;
  readonly lineInRange: boolean | null;
  /** A missing path counts only without this flag. See `sourceCitationContext`. */
  readonly weak?: boolean;
}

/**
 * A cited line the exactly named file doesn't have. A guessed basename or suffix match may be
 * the wrong file, so its line proves nothing.
 */
export function isExactLineFailure(p: PathCheck): boolean {
  return p.status === "found" && p.resolution === "exact" && p.lineInRange === false;
}

export function isPathVerified(p: PathCheck): boolean {
  return p.status === "found" && (p.line === null || p.lineInRange === true);
}

export type SymbolStatus = "found" | "missing" | "external" | "unindexed";

export interface SymbolCheck {
  readonly name: string;
  readonly source: CitedSymbol["source"];
  readonly status: SymbolStatus;
  readonly definedIn: readonly string[];
  readonly foundIn: readonly string[];
  readonly inCitedFile: boolean;
  readonly weak?: boolean;
}

/**
 * Whether a symbol counts as a citation. A weak plain word counts only once the repository
 * defines it, and a weak dotted name once the repository has it, so neither is ever absent.
 */
export function isCountedSymbol(s: SymbolCheck): boolean {
  if (s.status === "external") return false;
  return s.weak !== true || (s.status === "found" && (s.definedIn.length > 0 || s.name.includes(".")));
}

/**
 * Whether a path counts as a citation. A file the report supplies itself does not, nor does a
 * runtime path, nor a missing path that `sourceCitationContext` doesn't back, such as `Node.js`.
 */
export function isCountedPath(p: PathCheck): boolean {
  if (p.status === "reporter-file" || p.status === "runtime-path") return false;
  return p.weak !== true || p.status !== "missing";
}

export interface ReproFacts {
  readonly concrete: boolean;
  readonly hasReproSection: boolean;
  readonly blocks: readonly {
    readonly kind: CodeBlockKind;
    readonly lang: string | null;
    readonly lines: number;
    readonly concrete: boolean;
    readonly placeholders: readonly string[];
  }[];
}

export interface SecurityPolicy {
  readonly path: string;
  readonly text: string;
  readonly inScope: readonly string[];
  readonly outOfScope: readonly string[];
}

export interface ThreatModelMatch {
  /** The item's position in `SecurityPolicy.outOfScope`. Two items can share their opening words. */
  readonly index: number;
  readonly item: string;
  readonly overlap: readonly string[];
}

export type SignalCode =
  | "missing-path"
  | "path-out-of-bounds"
  | "line-out-of-range"
  | "line-unchecked"
  | "path-unindexed"
  | "path-ambiguous"
  | "path-unresolved"
  | "symbol-unindexed"
  | "foreign-language"
  | "missing-symbol"
  | "stack-frame-missing"
  | "severity-without-repro"
  | "placeholder-repro"
  | "no-citations"
  | "no-repro";

export interface Signal {
  readonly code: SignalCode;
  readonly detail: string;
}

export interface CitationSummary {
  readonly citations: number;
  readonly verified: number;
  /** Citations that didn't verify for any reason, including ambiguous and unindexed ones. */
  readonly missing: number;
  /**
   * Citations the repository contradicts: missing or out-of-bounds paths, lines past the end of
   * an exactly named file, and missing symbols. Any of them may come from another revision.
   */
  readonly absent: number;
  readonly allCitationsMissing: boolean;
  readonly allCitationsVerified: boolean;
}

export interface DeterministicFacts {
  readonly reportId: string;
  readonly reportFormat: ReportFormat;
  readonly title: string;
  readonly repo: {
    readonly fileCount: number;
    readonly indexTruncated: boolean;
    readonly indexSource: RepoIndex["source"];
    readonly languages: readonly string[];
  };
  readonly paths: readonly PathCheck[];
  readonly symbols: readonly SymbolCheck[];
  readonly repro: ReproFacts;
  readonly claims: ReportClaims;
  readonly speculativePhrases: readonly string[];
  readonly untrustedInputMentions: readonly string[];
  readonly threatModel: { readonly present: boolean; readonly outOfScopeMatches: readonly ThreatModelMatch[] };
  readonly signals: readonly Signal[];
  readonly summary: CitationSummary;
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const n = content.split("\n").length;
  return content.endsWith("\n") ? n - 1 : n;
}

type Resolved = Pick<PathCheck, "status" | "resolvedPath" | "resolution" | "candidates">;

function resolveRelative(
  repo: RepoIndex,
  segments: readonly string[],
  anchored: boolean,
  exact: (rel: string) => Resolved,
): Resolved {
  const rel = segments.join("/");
  const direct = exact(rel);
  const endsWith = (f: string): boolean => f.endsWith(`/${rel}`);
  if (anchored) {
    if (direct.status !== "missing") return direct;
    const tails = repo.files.filter(endsWith).length;
    return tails > 0 ? { status: "ambiguous", resolvedPath: null, resolution: null, candidates: tails } : direct;
  }
  if (segments.length === 1 && direct.status === "found") {
    const others = repo.files.filter(endsWith).length;
    if (others > 0) return { status: "ambiguous", resolvedPath: null, resolution: null, candidates: others + 1 };
    if (repo.opaqueFiles.some(endsWith)) return { status: "unindexed", resolvedPath: null, resolution: null };
  }
  if (direct.status !== "missing") return direct;
  const first = segments[0]?.toLowerCase();
  if (segments.length >= 3 && first !== undefined && (repo.repoNames ?? []).includes(first)) {
    const stripped = exact(segments.slice(1).join("/"));
    if (stripped.status === "found") return { ...stripped, resolution: "repo-prefix" };
  }
  const hits = repo.files.filter(endsWith);
  const hidden = repo.opaqueFiles.some(endsWith);
  if (hits.length === 1 && hits[0] !== undefined && !hidden) {
    return { status: "found", resolvedPath: hits[0], resolution: segments.length === 1 ? "basename" : "suffix" };
  }
  if (hits.length > 1) return { status: "ambiguous", resolvedPath: null, resolution: null, candidates: hits.length };
  if (hidden) return { status: "unindexed", resolvedPath: null, resolution: null };
  return direct;
}

const RUNTIME_ROOTS: ReadonlySet<string> = new Set(["tmp", "var", "etc", "proc", "dev", "sys", "run", "private"]);

function resolveCitedPath(repo: RepoIndex, cited: CitedPath): Resolved {
  const resolved = resolveCitedPathInRepo(repo, cited);
  if (resolved.status !== "missing" || !cited.path.startsWith("/") || underRoot(repo, cited.path)) return resolved;
  const segments = cited.path.split("/").filter((seg) => seg.length > 0);
  const runtime = RUNTIME_ROOTS.has(segments[0] ?? "") || segments.slice(0, -1).some((seg) => seg.length > 1 && seg.startsWith("."));
  return runtime ? { status: "runtime-path", resolvedPath: null, resolution: null } : resolved;
}

function underRoot(repo: RepoIndex, abs: string): boolean {
  return [repo.root, ...(repo.rootAliases ?? [])].some((r) => within(r, abs));
}

function deepest(paths: readonly string[]): number {
  return paths.reduce((max, path) => Math.max(max, path.split("/").length), 0);
}

function resolveCitedPathInRepo(repo: RepoIndex, cited: CitedPath): Resolved {
  const p = cited.path;
  const segments = p.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.includes("..")) {
    return { status: "out-of-bounds", resolvedPath: null, resolution: null };
  }
  const exact = (rel: string): Pick<PathCheck, "status" | "resolvedPath" | "resolution"> => {
    if (rel.length === 0) return { status: "out-of-bounds", resolvedPath: null, resolution: null };
    if (repo.files.includes(rel)) return { status: "found", resolvedPath: rel, resolution: "exact" };
    if (repo.truncated || repo.isOpaque(rel)) return { status: "unindexed", resolvedPath: null, resolution: null };
    if (safeResolve(repo.root, rel) === null) return { status: "out-of-bounds", resolvedPath: null, resolution: null };
    return { status: "missing", resolvedPath: null, resolution: null };
  };
  if (!p.startsWith("/")) return resolveRelative(repo, segments, cited.anchored === true, exact);
  const roots = [repo.root, ...(repo.rootAliases ?? [])]
    .map((r) => r.split(sep).filter((seg) => seg.length > 0))
    .sort((a, b) => b.length - a.length);
  for (const rootSegments of roots) {
    if (segments.length >= rootSegments.length && rootSegments.every((seg, i) => segments[i] === seg)) {
      return exact(segments.slice(rootSegments.length).join("/"));
    }
  }
  const unknown = { status: "unindexed", resolvedPath: null, resolution: null } as const;
  const endsWith = (f: string, suffix: string): boolean => f === suffix || f.endsWith(`/${suffix}`);
  // Longer paths can't match anything, and a report can cite one with tens of thousands of folders.
  const depth = Math.max(0, ...[repo.files, repo.opaqueFiles, repo.opaqueDirs].map(deepest));
  for (let start = 0; start <= segments.length - 1; start++) {
    if (repo.isOpaque(segments.slice(start, start + depth).join("/"))) return unknown;
  }
  const opaqueNames = new Set(repo.opaqueFiles.map((f) => f.slice(f.lastIndexOf("/") + 1)));
  if (segments.slice(0, -1).some((seg) => opaqueNames.has(seg))) return unknown;
  let ambiguous = false;
  for (let start = Math.max(0, segments.length - depth); start <= segments.length - 1; start++) {
    const suffix = segments.slice(start).join("/");
    const hits = repo.files.filter((f) => endsWith(f, suffix));
    const hidden = repo.opaqueFiles.some((f) => endsWith(f, suffix));
    if (hits.length === 1 && hits[0] !== undefined && !hidden) {
      if (start === segments.length - 1) return unknown;
      return { status: "found", resolvedPath: hits[0], resolution: "suffix" };
    }
    if (hits.length > 1 || hidden) ambiguous = true;
  }
  if (repo.truncated || ambiguous || repo.opaqueDirs.length > 0) return unknown;
  return { status: "missing", resolvedPath: null, resolution: null };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PARAMETER_LIST = String.raw`\((?:[^();{}]|\{(?:[^{}]|\{[^{}]*\})*\}|\((?:[^();{}]|\{[^{}]*\})*\))*\)`;

export function definitionPattern(name: string): RegExp {
  const n = escapeRegExp(name);
  return new RegExp(
    String.raw`(?:\b(?:function\*?|class|interface|type|enum|const|let|var|def|fn|func|struct)\s+${n}\b)` +
      String.raw`|(?:\bfunc\s*\([^()]*\)\s*${n}\s*[[(])` +
      String.raw`|(?:^|[\s,{])${n}\s*(?:[:=]\s*(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>)|${PARAMETER_LIST}\s*(?::[^{;]+)?\{)`,
    "m",
  );
}

const HASH_COMMENT_EXTENSIONS: ReadonlySet<string> = new Set([".py", ".rb", ".sh", ".yaml", ".yml", ".toml"]);
const HASH_AFTER_SPACE_EXTENSIONS: ReadonlySet<string> = new Set([".sh", ".yaml", ".yml"]);

const JS_REGEX_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);

function canStartJsRegex(content: string, slashIndex: number): boolean {
  let k = slashIndex - 1;
  while (k >= 0 && (content[k] === " " || content[k] === "\t" || content[k] === "\r")) k--;
  if (k < 0) return true;
  const prev = content[k]!;
  if ("([{:;,=!?&|+-*%^~<>?\n".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(content[start - 1]!)) start--;
    const word = content.slice(start, k + 1);
    return /^(?:return|case|throw|in|of|typeof|void|delete|new|yield|await|else|do)$/.test(word);
  }
  return false;
}

function maskSource(content: string, file: string | undefined, blankStrings: boolean): string {
  const ext = file === undefined ? "" : extname(file).toLowerCase();
  const hash = HASH_COMMENT_EXTENSIONS.has(ext);
  const hashAfterSpace = HASH_AFTER_SPACE_EXTENSIONS.has(ext);
  const jsRegex = ext === "" || JS_REGEX_EXTENSIONS.has(ext);
  const out = content.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const python = ext === ".py" || ext === ".pyi";
  let i = 0;
  while (i < content.length) {
    const c = content[i];
    if (python && (c === '"' || c === "'") && content[i + 1] === c && content[i + 2] === c) {
      const triple = c.repeat(3);
      let end = i + 3;
      while (end < content.length && !content.startsWith(triple, end)) end += content[end] === "\\" ? 2 : 1;
      end = Math.min(end, content.length);
      if (blankStrings) blank(i + 3, end);
      i = Math.min(end + 3, content.length);
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < content.length && content[j] !== c && (c === "`" || content[j] !== "\n")) j += content[j] === "\\" ? 2 : 1;
      const stop = Math.min(j + 1, content.length);
      if (blankStrings) blank(i + 1, Math.min(j, content.length));
      i = stop;
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (hash) {
      if (c === "#" && (!hashAfterSpace || i === 0 || /\s/.test(content[i - 1] ?? ""))) {
        const end = content.indexOf("\n", i);
        const stop = end === -1 ? content.length : end;
        blank(i, stop);
        i = stop;
        continue;
      }
    } else if (c === "/" && content[i + 1] === "/") {
      const end = content.indexOf("\n", i);
      const stop = end === -1 ? content.length : end;
      blank(i, stop);
      i = stop;
      continue;
    } else if (c === "/" && content[i + 1] === "*") {
      const end = content.indexOf("*/", i + 2);
      if (end !== -1) {
        blank(i, end + 2);
        i = end + 2;
        continue;
      }
    } else if (jsRegex && c === "/" && content[i + 1] !== "/" && content[i + 1] !== "*" && canStartJsRegex(content, i)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < content.length && content[j] !== "\n") {
        const ch = content[j];
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (closed) {
        if (blankStrings) blank(i + 1, j - 1);
        i = j;
        continue;
      }
    }
    i++;
  }
  return out.join("");
}

/**
 * `content` with every comment blanked to spaces. Newlines stay, so line numbers don't move.
 * Quoted and backtick strings and JS regex literals are skipped, so a `//` inside a URL string or
 * `/*` inside `/[/*]/` never blanks following code.
 */
export function maskComments(content: string, file?: string): string {
  return maskSource(content, file, false);
}

/** `content` with comments and the insides of strings and regex literals blanked, keeping newlines. */
export function maskCommentsAndStrings(content: string, file?: string): string {
  return maskSource(content, file, true);
}

const DEFINITION_LOOKAHEAD = 20;

/**
 * The 1-based line where `name` is defined in `content`, or null. The definition has to start on
 * that line, and it may run for up to 20 lines, so a long C signature still counts. Comments and
 * string interiors don't count, so `/* let libcurl decide *\/` or `"function foo() {"` never defines
 * a symbol. Symbol lookup and code windows both use this, so a file listed as defining a symbol
 * always gets its definition window.
 */
export function findDefinitionLine(content: string, name: string, file?: string): number | null {
  return definitionLineIn(definitionLines(content, file), name);
}

function definitionLines(content: string, file?: string): string[] {
  return maskSource(content, file, true).replace(/\n$/, "").split("\n");
}

function definitionLineIn(lines: readonly string[], name: string): number | null {
  const word = new RegExp(String.raw`(?<![\w$])${escapeRegExp(name)}(?![\w$])`);
  const definition = definitionPattern(name);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.includes(name) || !word.test(line)) continue;
    const m = definition.exec(lines.slice(i, i + DEFINITION_LOOKAHEAD + 1).join("\n"));
    if (m !== null && m.index < line.length) return i + 1;
  }
  return null;
}

const VENDORED_DIRS: ReadonlySet<string> = new Set(["vendor", "vendored", "third_party", "third-party", "thirdparty", "node_modules", "external", "deps"]);
const TEST_DIRS: ReadonlySet<string> = new Set([
  "test", "tests", "__tests__", "testing", "testdata", "testutil", "testutils", "integration", "e2e", "fixtures", "__fixtures__",
  "mocks", "__mocks__", "mock", "spec", "specs", "conformance", "benchmark", "benchmarks", "fuzz",
]);
const EXAMPLE_DIRS: ReadonlySet<string> = new Set(["examples", "example", "samples", "sample", "demo", "demos", "docs", "doc", "docs_src", "tutorial", "tutorials"]);
const TEST_FILE = /(?:_test\.go|[._-](?:test|spec)\.[cm]?[jt]sx?|_test\.py|_tests?\.rs|Tests?\.(?:java|kt|cs|swift)|_spec\.rb)$|^test_[^/]*\.py$/;
const DATA_FILE = /\.(?:json|ya?ml|toml)$/i;
const GENERATED_FILE = /(?:\.pb(?:\.gw)?\.go|_pb2(?:_grpc)?\.py|\.pb\.(?:cc|h)|zz_generated[^/]*|[._-]generated\.[a-z]+|\.gen\.[a-z]+|_gen\.go|\.min\.js)$/;

const EXPLICIT_MOCK_TEST_DIRS: ReadonlySet<string> = new Set([
  "test", "tests", "__tests__", "testing", "testdata", "testutil", "testutils", "e2e", "fixtures", "__fixtures__",
  "mocks", "__mocks__", "mock", "spec", "specs", "conformance", "benchmark", "benchmarks", "fuzz",
]);

/** True only for explicit test or mock files/directories, excluding product package names like `integration/`. */
export function isTestOrMockFile(path: string): boolean {
  const segments = path.split("/");
  const name = segments.at(-1) ?? path;
  const dirs = segments.slice(0, -1);
  return TEST_FILE.test(name) || dirs.some((d) => EXPLICIT_MOCK_TEST_DIRS.has(d));
}

/**
 * How likely a file is to hold the project's own code. 0 is product code. Docs, examples, tooling,
 * and data files, then tests, generated code, and vendored copies follow in that order, so a
 * symbol's window lands on the code a report is about before the places that only call or copy it.
 */
export function codeFileRank(path: string): number {
  const segments = path.split("/");
  const name = segments.at(-1) ?? path;
  const dirs = segments.slice(0, -1);
  if (dirs.some((d) => VENDORED_DIRS.has(d))) return 4;
  if (GENERATED_FILE.test(name) || dirs.some((d) => d === "generated" || d === "gen")) return 3;
  if (TEST_FILE.test(name) || dirs.some((d) => TEST_DIRS.has(d))) return 2;
  if (dirs.some((d) => EXAMPLE_DIRS.has(d) || (d.length > 1 && d.startsWith(".")))) return 1;
  if (DATA_FILE.test(name)) return 1;
  return 0;
}

/** Files ordered product code first, keeping index order within each rank. */
export function byCodeFileRank(files: readonly string[]): string[] {
  return files.map((f, i) => ({ f, i, r: codeFileRank(f) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.f);
}

export function symbolParts(name: string): string[] {
  return name.split(/\.|::|->/).filter((s) => s.length > 0);
}

function symbolQuery(symbol: CitedSymbol) {
  const parts = symbolParts(symbol.name);
  const leaf = parts[parts.length - 1] ?? symbol.name;
  const occursIn = (part: string): ((content: string) => boolean) => {
    const word = new RegExp(String.raw`(?<![\w$])${escapeRegExp(part)}(?![\w$])`);
    return (content) => content.includes(part) && word.test(content);
  };
  const rustPath = symbol.name.includes("::") && parts.length >= 2;
  const parent = rustPath ? (parts[parts.length - 2] ?? "") : "";
  const occurrences = (rustPath ? [leaf] : parts).map(occursIn);
  const parentOccurs = occursIn(parent);
  return {
    symbol,
    leaf,
    external: EXTERNAL_SYMBOLS.has(symbol.name) || EXTERNAL_SYMBOLS.has(leaf),
    foundIn: [] as string[],
    definedIn: [] as string[],
    matches: (file: string, content: string): boolean =>
      occurrences.every((occurs) => occurs(content)) &&
      (!rustPath || file.split(/[/.]/).includes(parent) || parentOccurs(content)),
  };
}

function checkSymbols(repo: RepoIndex, symbols: readonly CitedSymbol[], citedFiles: ReadonlySet<string>): SymbolCheck[] {
  if (symbols.length === 0) return [];
  const queries = symbols.map(symbolQuery);
  const nonSource: string[] = [];
  let searchComplete = repo.symbolSearchComplete;
  for (const file of repo.files) {
    if (!SOURCE_EXTENSIONS.has(extname(file).toLowerCase())) {
      nonSource.push(file);
      continue;
    }
    const content = repo.read(file);
    if (content === null) {
      if (mayHoldSymbols(file)) searchComplete = false;
      continue;
    }
    let lines: string[] | undefined;
    for (const query of queries) {
      if (!query.matches(file, content)) continue;
      query.foundIn.push(file);
      lines ??= definitionLines(content, file);
      if (definitionLineIn(lines, query.leaf) !== null) query.definedIn.push(file);
    }
  }
  // Other files only decide between missing and unindexed, so stop once nothing can still be missing.
  let absent = queries.filter((query) => query.foundIn.length === 0 && !query.external);
  let nonSourceBytes = 0;
  for (const file of nonSource) {
    if (nonSourceBytes > MAX_NON_SOURCE_SCAN_BYTES) searchComplete = false;
    if (!searchComplete || absent.length === 0) break;
    const content = repo.read(file, { cache: false });
    if (content === null) {
      if (mayHoldSymbols(file)) searchComplete = false;
      continue;
    }
    nonSourceBytes += content.length;
    absent = absent.filter((query) => !query.matches(file, content));
  }
  const missing = new Set(searchComplete ? absent : []);
  return queries.map((query) => {
    const { symbol, foundIn, definedIn } = query;
    const status: SymbolStatus =
      foundIn.length > 0 ? "found" : query.external ? "external" : missing.has(query) ? "missing" : "unindexed";
    return {
      name: symbol.name,
      source: symbol.source,
      status,
      definedIn: byCodeFileRank(definedIn),
      foundIn: byCodeFileRank(foundIn).slice(0, 20),
      inCitedFile: foundIn.some((f) => citedFiles.has(f)),
      ...(symbol.weak === true ? { weak: true } : {}),
    };
  });
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "about", "above", "after", "also", "and", "any", "are", "because", "been", "being", "but", "by", "can", "cause", "caused",
  "does", "each", "for", "from", "has", "have", "into", "its", "not", "only", "other", "own", "such", "than", "that", "the",
  "their", "them", "then", "there", "these", "they", "this", "those", "through", "under", "using", "when", "where", "which",
  "while", "with", "without", "would", "your", "including", "tinyserve", "server", "code", "default", "development",
]);

function contentTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.replace(/[^a-z0-9-]+/g, " "))
    .split(/[^a-z0-9-]+/)
    .map((t) => t.replace(/^-+|(?<!-)-+$/g, ""))
    .filter((t) => t.length >= 4 && !STOPWORDS.has(t));
  return new Set(tokens.map(stem));
}

function stem(token: string): string {
  return token.replace(/(?:ing|ed|es|s)$/, "");
}

export function sharedContentTokens(a: string, b: string): { readonly shared: readonly string[]; readonly total: number } {
  const aTokens = [...contentTokens(a)];
  const bTokens = contentTokens(b);
  return { shared: aTokens.filter((t) => bTokens.has(t)), total: aTokens.length };
}

export function matchThreatModel(report: ParsedReport, policy: SecurityPolicy | null): ThreatModelMatch[] {
  if (policy === null) return [];
  const prose = splitFences(report.text).prose;
  const reportTokens = contentTokens(prose);
  const matches: ThreatModelMatch[] = [];
  for (const [index, item] of policy.outOfScope.entries()) {
    const itemTokens = [...contentTokens(item)];
    if (itemTokens.length === 0) continue;
    const overlap = itemTokens.filter((t) => reportTokens.has(t));
    if (overlap.length >= 3 && overlap.length / itemTokens.length >= 0.3) {
      matches.push({ index, item, overlap });
    }
  }
  return matches;
}

export function parseSecurityPolicy(text: string, path: string): SecurityPolicy {
  const inScope: string[] = [];
  const outOfScope: string[] = [];
  let bucket: string[] | null = null;
  let current: string | null = null;
  const flushItem = (): void => {
    if (bucket !== null && current !== null) bucket.push(current.trim());
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading && heading[1] !== undefined) {
      flushItem();
      const h = heading[1].toLowerCase();
      if (/out[ -]of[ -]scope|not in scope|non[- ]qualifying|excluded|won't fix|ineligible/.test(h)) bucket = outOfScope;
      else if (/\bin[ -]scope\b|qualifying|eligible/.test(h)) bucket = inScope;
      else bucket = null;
      continue;
    }
    if (bucket === null) continue;
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet && bullet[1] !== undefined) {
      flushItem();
      current = bullet[1];
    } else if (current !== null && line.trim().length > 0 && /^\s+/.test(line)) {
      current += ` ${line.trim()}`;
    } else if (line.trim().length === 0) {
      flushItem();
    }
  }
  flushItem();
  return { path, text, inScope, outOfScope };
}

export const SECURITY_POLICY_CANDIDATES = [
  "SECURITY.md",
  ".github/SECURITY.md",
  "docs/SECURITY.md",
  "docs/SECURITY-PROCESS.md",
  ".github/SECURITY.markdown",
] as const;

export function loadSecurityPolicy(repo: RepoIndex, explicitPath?: string): SecurityPolicy | null {
  if (explicitPath !== undefined) {
    const abs = resolve(explicitPath);
    const real = existsSync(abs) ? realpathSync(abs) : abs;
    const inside = (p: string): boolean => within(repo.root, p);
    let expected: string | null = inside(real) ? real : null;
    const rest: string[] = [];
    for (let cur = abs; expected === null; ) {
      const parent = dirname(cur);
      if (parent === cur) break;
      rest.unshift(basename(cur));
      cur = parent;
      if (!existsSync(cur)) continue;
      const realCur = realpathSync(cur);
      if (inside(realCur)) expected = join(realCur, ...rest);
    }
    if (expected !== null) {
      if (expected !== real) {
        throw new Error(`${explicitPath} goes through a symlink inside the repository, so sec-triage won't follow it to the policy text.`);
      }
      const rel = relative(repo.root, real).split(sep).join("/");
      const text = repo.read(rel);
      if (text === null) {
        throw new Error(`${explicitPath} is inside the repository but isn't an indexed, tracked file, so sec-triage won't send it to Jev.`);
      }
      return parseSecurityPolicy(text, rel);
    }
    return parseSecurityPolicy(readFileSync(abs, "utf8"), explicitPath);
  }
  for (const candidate of SECURITY_POLICY_CANDIDATES) {
    const text = repo.read(candidate);
    if (text !== null) return parseSecurityPolicy(text, candidate);
  }
  return null;
}

function sourceCitationContext(cited: CitedPath, repo: RepoIndex): boolean {
  const path = cited.path;
  if (!path.startsWith("/") && path.includes("/")) return true;
  const ext = extname(path).toLowerCase();
  if (!CODE_EXTENSIONS.has(ext)) return false;
  if (path.startsWith("/") && !repo.extensions.has(ext)) return false;
  return cited.line !== null || cited.functionNear === true;
}

export function verifyReport(report: ParsedReport, repo: RepoIndex, policy: SecurityPolicy | null): DeterministicFacts {
  const signals: Signal[] = [];
  const reporterFiles = new Set(report.reporterFiles.map((f) => f.toLowerCase()));
  const paths: PathCheck[] = report.citedPaths.map((cited) => {
    let resolved = resolveCitedPath(repo, cited);
    const name = cited.path.toLowerCase();
    if (resolved.status === "missing" && !name.includes("/") && (reporterFiles.has(name) || REPORTER_FILE_NAME.test(name))) {
      resolved = { status: "reporter-file", resolvedPath: null, resolution: null };
    }
    if (cited.github !== undefined && resolved.status !== "out-of-bounds") {
      const sameRepository = typeof repo.githubRepository === "string" && cited.github.repository === repo.githubRepository;
      const rel = resolved.resolvedPath ?? cited.path.replace(/^\/+/, "");
      const checkable = resolved.status === "found" || resolved.status === "missing";
      const confirmed = sameRepository && checkable && repo.confirmsRevision?.(cited.github.ref, rel) === true;
      if (!sameRepository || (checkable && !confirmed)) resolved = { status: "unresolved", resolvedPath: null, resolution: null };
    }
    let lineCount: number | null = null;
    let lineInRange: boolean | null = null;
    if (resolved.status === "found" && resolved.resolvedPath !== null) {
      const content = repo.read(resolved.resolvedPath);
      if (content !== null) {
        lineCount = countLines(content);
        if (cited.line !== null) {
          const last = cited.lineEnd ?? cited.line;
          lineInRange = cited.line >= 1 && last <= lineCount && cited.line <= last;
        }
      }
    }
    return {
      cited: cited.raw,
      path: cited.path,
      source: cited.source,
      status: resolved.status,
      resolvedPath: resolved.resolvedPath,
      resolution: resolved.resolution,
      ...(resolved.candidates !== undefined ? { candidates: resolved.candidates } : {}),
      line: cited.line,
      lineEnd: cited.lineEnd,
      lineCount,
      lineInRange,
      ...(cited.weak === true || (resolved.status === "missing" && !sourceCitationContext(cited, repo)) ? { weak: true } : {}),
    };
  });

  const citedFiles = new Set(paths.flatMap((p) => (p.resolvedPath !== null ? [p.resolvedPath] : [])));
  const symbols = checkSymbols(repo, report.symbols, citedFiles);

  for (const p of paths.filter(isCountedPath)) {
    if (p.status === "missing") {
      signals.push({ code: p.source === "stack-frame" ? "stack-frame-missing" : "missing-path", detail: p.path });
    } else if (p.status === "out-of-bounds") {
      signals.push({ code: "path-out-of-bounds", detail: p.path });
    } else if (p.status === "unindexed") {
      signals.push({ code: "path-unindexed", detail: p.path });
    } else if (p.status === "ambiguous") {
      signals.push({ code: "path-ambiguous", detail: `${p.path} matches ${p.candidates ?? 0} tracked files` });
    } else if (p.status === "unresolved") {
      signals.push({ code: "path-unresolved", detail: `${p.cited} points at another repository or a revision sec-triage couldn't confirm` });
    } else if (p.lineInRange === false) {
      signals.push({ code: "line-out-of-range", detail: `${p.resolvedPath}:${p.line} (file has ${p.lineCount} lines)` });
    } else if (p.line !== null && p.lineInRange === null) {
      signals.push({ code: "line-unchecked", detail: `${p.resolvedPath}:${p.line} could not be read` });
    }
  }
  const foreign = [...new Set(paths.filter((p) => isCountedPath(p) && p.status === "missing").map((p) => extname(p.path).toLowerCase()))].filter(
    (ext) => ext.length > 0 && !repo.extensions.has(ext),
  );
  for (const ext of foreign) {
    signals.push({ code: "foreign-language", detail: `${ext} files are cited but the repository has none` });
  }
  for (const s of symbols.filter(isCountedSymbol)) {
    if (s.status === "missing") signals.push({ code: "missing-symbol", detail: s.name });
    if (s.status === "unindexed") signals.push({ code: "symbol-unindexed", detail: s.name });
  }

  const repro: ReproFacts = {
    concrete: report.codeBlocks.some((b) => b.concrete),
    hasReproSection: report.hasReproSection,
    blocks: report.codeBlocks.map((b) => ({
      kind: b.kind,
      lang: b.lang,
      lines: b.nonEmptyLines,
      concrete: b.concrete,
      placeholders: b.placeholders,
    })),
  };
  const placeholderBlocks = report.codeBlocks.filter((b) => b.placeholders.length > 0);
  const proseOnlyPlaceholders = [...new Set([...report.text.matchAll(PLACEHOLDER)].map((m) => m[0]))];
  if (placeholderBlocks.length > 0 || (!repro.concrete && proseOnlyPlaceholders.length > 0)) {
    signals.push({
      code: "placeholder-repro",
      detail: [...new Set([...placeholderBlocks.flatMap((b) => b.placeholders), ...proseOnlyPlaceholders])].join(", "),
    });
  }
  if (!repro.concrete) {
    signals.push({ code: "no-repro", detail: "no runnable shell, HTTP, or script block" });
    const severe = report.claims.severity === "critical" || (report.claims.cvss !== null && report.claims.cvss >= 9);
    if (severe) {
      signals.push({
        code: "severity-without-repro",
        detail: `claims ${report.claims.severity ?? "severity"}${report.claims.cvss !== null ? ` CVSS ${report.claims.cvss}` : ""}`,
      });
    }
  }

  const countedPaths = paths.filter(isCountedPath);
  const countedSymbols = symbols.filter(isCountedSymbol);
  const verifiable = [...countedPaths.map(isPathVerified), ...countedSymbols.map((s) => s.status === "found")];
  const verified = verifiable.filter(Boolean).length;
  const citations = verifiable.length;
  const absent =
    countedPaths.filter((p) => p.status === "missing" || p.status === "out-of-bounds" || isExactLineFailure(p)).length +
    countedSymbols.filter((s) => s.status === "missing").length;
  if (citations === 0) signals.push({ code: "no-citations", detail: "report cites no file paths or symbols" });

  return {
    reportId: report.id,
    reportFormat: report.format,
    title: report.title,
    repo: {
      fileCount: repo.files.length,
      indexTruncated: repo.truncated,
      indexSource: repo.source,
      languages: [...repo.extensions].filter((e) => SOURCE_EXTENSIONS.has(e)).sort(),
    },
    paths,
    symbols,
    repro,
    claims: report.claims,
    speculativePhrases: report.speculativePhrases,
    untrustedInputMentions: report.untrustedInputMentions,
    threatModel: { present: policy !== null, outOfScopeMatches: matchThreatModel(report, policy) },
    signals,
    summary: {
      citations,
      verified,
      missing: citations - verified,
      absent,
      allCitationsMissing: citations > 0 && absent === citations,
      allCitationsVerified: citations > 0 && verified === citations,
    },
  };
}

export function readReportFile(path: string, id?: string): ParsedReport {
  const raw = readFileSync(path, "utf8");
  const base = path.split(/[\\/]/).pop() ?? path;
  return parseReport(raw, { id: id ?? base.replace(/\.(md|markdown|json|txt)$/i, ""), format: reportFormatFromPath(path) });
}
