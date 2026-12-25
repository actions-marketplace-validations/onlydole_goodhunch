export type FileStatus = "added" | "deleted" | "modified" | "renamed";

export interface DiffLine {
  readonly kind: "add" | "remove" | "context";
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface DiffHunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly DiffLine[];
}

export interface FileDiff {
  /** Path at the PR head (or the old path when the file was deleted). */
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: FileStatus;
  readonly binary: boolean;
  readonly hunks: readonly DiffHunk[];
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

export function unquoteGitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  let literal = "";
  const flush = () => {
    if (literal !== "") bytes.push(...encoder.encode(literal));
    literal = "";
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      literal += ch;
      continue;
    }
    flush();
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else {
      const next = body[i + 1] ?? "";
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  flush();
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripPrefix(raw: string): string | null {
  const field = raw.split("\t")[0]!;
  const value = unquoteGitPath(field.startsWith('"') ? field.trimEnd() : field);
  if (value === "/dev/null") return null;
  return value.replace(/^[ab]\//, "");
}

function parseGitHeader(rest: string): { oldPath: string; newPath: string } | null {
  if (!rest.includes('"')) {
    const plain = /^a\/(.+) b\/(.+)$/.exec(rest);
    return plain ? { oldPath: plain[1]!, newPath: plain[2]! } : null;
  }
  const tokens = [...rest.matchAll(/"(?:[^"\\]|\\.)*"|\S+/g)].map((m) => m[0]);
  if (tokens.length !== 2) return null;
  const oldPath = stripPrefix(tokens[0]!);
  const newPath = stripPrefix(tokens[1]!);
  return oldPath === null || newPath === null ? null : { oldPath, newPath };
}

export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  interface Pending {
    path: string | null;
    oldPath: string | null;
    status: FileStatus;
    binary: boolean;
    hunks: { oldStart: number; newStart: number; lines: DiffLine[] }[];
    renameFrom?: string;
    renameTo?: string;
  }
  let current: Pending | undefined;
  let oldCursor = 0;
  let newCursor = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const flush = () => {
    if (!current) return;
    const path = current.renameTo ?? current.path ?? current.oldPath;
    if (path !== null) {
      files.push({
        path,
        oldPath: current.renameFrom ?? current.oldPath,
        status: current.renameTo !== undefined ? "renamed" : current.status,
        binary: current.binary,
        hunks: current.hunks,
      });
    }
    current = undefined;
  };

  for (const line of lines) {
    const inHunk = current !== undefined && (oldRemaining > 0 || newRemaining > 0);
    if (inHunk) {
      const hunk = current!.hunks.at(-1)!;
      if (line.startsWith("+")) {
        hunk.lines.push({ kind: "add", text: line.slice(1), oldLine: null, newLine: newCursor++ });
        newRemaining -= 1;
      } else if (line.startsWith("-")) {
        hunk.lines.push({ kind: "remove", text: line.slice(1), oldLine: oldCursor++, newLine: null });
        oldRemaining -= 1;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file"
      } else {
        hunk.lines.push({ kind: "context", text: line.slice(1), oldLine: oldCursor++, newLine: newCursor++ });
        oldRemaining -= 1;
        newRemaining -= 1;
      }
      continue;
    }

    if (line.startsWith("diff --git ")) {
      flush();
      const header = parseGitHeader(line.slice("diff --git ".length));
      current = {
        path: header?.newPath ?? null,
        oldPath: header?.oldPath ?? null,
        status: "modified",
        binary: false,
        hunks: [],
      };
      continue;
    }
    if (line.startsWith("--- ") && (current === undefined || current.hunks.length > 0)) {
      flush();
      current = { path: null, oldPath: null, status: "modified", binary: false, hunks: [] };
    }
    if (!current) continue;

    if (line.startsWith("new file mode")) current.status = "added";
    else if (line.startsWith("deleted file mode")) current.status = "deleted";
    else if (line.startsWith("rename from ")) current.renameFrom = unquoteGitPath(line.slice("rename from ".length));
    else if (line.startsWith("rename to ")) current.renameTo = unquoteGitPath(line.slice("rename to ".length));
    else if (line.startsWith("Binary files ")) current.binary = true;
    else if (line.startsWith("--- ")) {
      const oldPath = stripPrefix(line.slice(4));
      if (oldPath === null) current.status = "added";
      else current.oldPath = oldPath;
    } else if (line.startsWith("+++ ")) {
      const newPath = stripPrefix(line.slice(4));
      if (newPath === null) current.status = "deleted";
      else current.path = newPath;
    } else if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match) {
        oldCursor = Number(match[1]);
        oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
        newCursor = Number(match[3]);
        newRemaining = match[4] === undefined ? 1 : Number(match[4]);
        current.hunks.push({ oldStart: oldCursor, newStart: newCursor, lines: [] });
      }
    }
  }
  flush();
  return files;
}

export function addedLines(file: FileDiff): string[] {
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.text));
}

export function removedLines(file: FileDiff): string[] {
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "remove").map((l) => l.text));
}

export type IdentifierKind = "flag" | "env" | "constant";

export interface Identifier {
  readonly kind: IdentifierKind;
  readonly name: string;
}

const FLAG_RE = /(?<![\w-])--[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\w-])/g;
const CONSTANT_RE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const ENV_ACCESSORS: readonly RegExp[] = [
  /process\.env\.([A-Z_][A-Z0-9_]*)\b(?!\s*=(?!=))/g,
  /process\.env\[\s*["'`]([A-Z_][A-Z0-9_]*)["'`]\s*\](?!\s*=(?!=))/g,
  /Bun\.env\.([A-Z_][A-Z0-9_]*)\b(?!\s*=(?!=))/g,
  /import\.meta\.env\.([A-Z_][A-Z0-9_]*)/g,
  /os\.environ\.get\s*\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
  /os\.environ\s*\[\s*["']([A-Z_][A-Z0-9_]*)["']\s*\](?!\s*=(?!=))/g,
  /os\.getenv\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
  /os\.(?:Getenv|LookupEnv)\(\s*"([A-Z_][A-Z0-9_]*)"/g,
  /env::var\(\s*"([A-Z_][A-Z0-9_]*)"/g,
  /getenv\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
  /ENV\[\s*["']([A-Z_][A-Z0-9_]*)["']\s*\](?!\s*=(?!=))/g,
  /(?<!\.)\benv\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
  /\.\benv\(\s*["']([A-Z_][A-Z0-9_]*)["']\s*\)/g,
  /\benv[A-Z]\w*\(\s*["']([A-Z_][A-Z0-9_]*)["']/g,
  /\b(?:get|read|must|lookup)Env\w*\(\s*["']([A-Z_][A-Z0-9_]*)["']/gi,
];

export function extractEnvNamesFromText(text: string, excludeStandardEnv = true): Set<string> {
  const out = new Set<string>();
  for (const re of ENV_ACCESSORS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const name = m[1]!;
      if (excludeStandardEnv && isStandardEnvVar(name)) continue;
      out.add(name);
    }
  }
  return out;
}

export const GO_FLAG_METHOD_NAMES =
  "(?:Bool|String|Int|Int8|Int16|Int32|Int64|Uint|Uint8|Uint16|Uint32|Uint64|Float32|Float64|Duration|Count|IP|IPMask|IPNet|BytesHex|BytesBase64|StringSlice|StringArray|IntSlice|Int32Slice|Int64Slice|UintSlice|Float32Slice|Float64Slice|BoolSlice|DurationSlice|IPSlice|StringToString|StringToInt|StringToInt64)(?:Var)?P?|(?:TextVar|Var|VarP|Func|BoolFunc)";

const FLAG_DEFINITIONS: readonly RegExp[] = [
  new RegExp(`\\bflag\\.(?:${GO_FLAG_METHOD_NAMES})\\s*\\(\\s*(?:&[\\w.]+\\s*,\\s*)?"([a-z][a-z0-9-]*)"`, "g"),
  new RegExp(`(?:Persistent)?Flags\\(\\)\\.(?:${GO_FLAG_METHOD_NAMES})\\s*\\(\\s*(?:&[\\w.]+\\s*,\\s*)?"([a-z][a-z0-9-]*)"`, "g"),
  new RegExp(`\\bpflag\\.(?:${GO_FLAG_METHOD_NAMES})\\s*\\(\\s*(?:&[\\w.]+\\s*,\\s*)?"([a-z][a-z0-9-]*)"`, "g"),
  /\.long\(\s*"([a-z][a-z0-9-]*)"\s*\)/g,
  /\blong\s*=\s*"([a-z][a-z0-9-]*)"/g,
];

export type GoFlagParser = "stdlib" | "pflag";

export interface GoBinding {
  readonly isFlagSet: boolean;
  readonly flagParser: GoFlagParser | null;
  readonly isCobraCmd: boolean;
  readonly structType: string | null;
}

export interface GoPackageContext {
  readonly packageVars: ReadonlyMap<string, GoBinding>;
  readonly structFlagSetFields: ReadonlyMap<string, ReadonlyMap<string, GoFlagParser>>;
}

export interface GoFlagCall {
  readonly flag: string;
  readonly parser: GoFlagParser;
  readonly shorthand: string | null;
  readonly spellings: readonly string[];
  readonly startLine: number;
  readonly endLine: number;
  readonly rawCall: string;
  /** The FlagSet the call registers on, with a cobra `cmd.Flags()` or `cmd.PersistentFlags()` reduced to `cmd`. */
  readonly receiver: string;
}

const GO_FLAG_BASE_TYPES = [
  "Bool",
  "String",
  "Int",
  "Int8",
  "Int16",
  "Int32",
  "Int64",
  "Uint",
  "Uint8",
  "Uint16",
  "Uint32",
  "Uint64",
  "Float32",
  "Float64",
  "Duration",
  "Count",
  "IP",
  "IPMask",
  "IPNet",
  "BytesHex",
  "BytesBase64",
  "StringSlice",
  "StringArray",
  "IntSlice",
  "Int32Slice",
  "Int64Slice",
  "UintSlice",
  "Float32Slice",
  "Float64Slice",
  "BoolSlice",
  "DurationSlice",
  "IPSlice",
  "StringToString",
  "StringToInt",
  "StringToInt64",
] as const;

interface GoFlagMethodSpec {
  readonly takesTarget: boolean;
  readonly takesShorthand: boolean;
}

const GO_FLAG_METHOD_SPECS = new Map<string, GoFlagMethodSpec>([
  ["TextVar", { takesTarget: true, takesShorthand: false }],
  ["Var", { takesTarget: true, takesShorthand: false }],
  ["VarP", { takesTarget: true, takesShorthand: true }],
  ["Func", { takesTarget: false, takesShorthand: false }],
  ["BoolFunc", { takesTarget: false, takesShorthand: false }],
]);

for (const base of GO_FLAG_BASE_TYPES) {
  GO_FLAG_METHOD_SPECS.set(base, { takesTarget: false, takesShorthand: false });
  GO_FLAG_METHOD_SPECS.set(`${base}P`, { takesTarget: false, takesShorthand: true });
  GO_FLAG_METHOD_SPECS.set(`${base}Var`, { takesTarget: true, takesShorthand: false });
  GO_FLAG_METHOD_SPECS.set(`${base}VarP`, { takesTarget: true, takesShorthand: true });
}

export function goFlagSpellings(flag: string, parser: GoFlagParser, shorthand: string | null = null): string[] {
  if (parser === "stdlib") {
    return flag.startsWith("--") && flag.length >= 3 ? [flag, flag.slice(1)] : [flag];
  }
  return shorthand !== null && shorthand !== "" ? [flag, shorthand] : [flag];
}

interface GoCodeToken {
  readonly kind: "ident" | "punct";
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

interface GoFlagCallSite {
  readonly receiverExpr: string;
  readonly methodName: string;
  readonly callStart: number;
  readonly openParenCol: number;
}

function isGoIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isGoIdentPart(code: number): boolean {
  return isGoIdentStart(code) || (code >= 48 && code <= 57);
}

function tokenizeGoCodeLine(line: string): GoCodeToken[] {
  const tokens: GoCodeToken[] = [];
  let i = 0;
  while (i < line.length) {
    const cc = line.charCodeAt(i);
    if (cc <= 32) {
      i += 1;
      continue;
    }
    if (isGoIdentStart(cc)) {
      const start = i;
      i += 1;
      while (i < line.length && isGoIdentPart(line.charCodeAt(i))) i += 1;
      tokens.push({ kind: "ident", text: line.slice(start, i), start, end: i });
      continue;
    }
    tokens.push({ kind: "punct", text: line[i]!, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

function findGoFlagCallSites(code: string): GoFlagCallSite[] {
  const tokens = tokenizeGoCodeLine(code);
  const sites: GoFlagCallSite[] = [];
  for (let t = 0; t + 2 < tokens.length; t++) {
    if (tokens[t]!.text !== ".") continue;
    const methodTok = tokens[t + 1]!;
    if (methodTok.kind !== "ident" || !GO_FLAG_METHOD_SPECS.has(methodTok.text)) continue;
    const openTok = tokens[t + 2]!;
    if (openTok.text !== "(") continue;

    let recvStartToken = -1;
    if (
      t >= 3 &&
      tokens[t - 1]!.text === ")" &&
      tokens[t - 2]!.text === "(" &&
      tokens[t - 3]!.kind === "ident" &&
      (tokens[t - 3]!.text === "Flags" || tokens[t - 3]!.text === "PersistentFlags")
    ) {
      recvStartToken = t - 3;
      let k = t - 4;
      while (k >= 1 && tokens[k]!.text === "." && tokens[k - 1]!.kind === "ident") {
        recvStartToken = k - 1;
        k -= 2;
      }
    } else if (t >= 1 && tokens[t - 1]!.kind === "ident") {
      recvStartToken = t - 1;
      let k = t - 2;
      while (k >= 1 && tokens[k]!.text === "." && tokens[k - 1]!.kind === "ident") {
        recvStartToken = k - 1;
        k -= 2;
      }
    }

    if (recvStartToken === -1) continue;
    const callStart = tokens[recvStartToken]!.start;
    const receiverExpr = code.slice(callStart, tokens[t]!.start).trim();
    sites.push({
      receiverExpr,
      methodName: methodTok.text,
      callStart,
      openParenCol: openTok.start,
    });
  }
  return sites;
}

function scanGoCodeLines(text: string): { rawLines: string[]; codeLines: string[] } {
  const normalized = text.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const chars = normalized.split("");
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "/" && normalized[i + 1] === "/") {
      let j = i;
      while (j < normalized.length && normalized[j] !== "\n") {
        chars[j] = " ";
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === "/" && normalized[i + 1] === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      let j = i + 2;
      while (j < normalized.length) {
        if (normalized[j] === "*" && normalized[j + 1] === "/") {
          chars[j] = " ";
          chars[j + 1] = " ";
          j += 2;
          break;
        }
        if (normalized[j] !== "\n") chars[j] = " ";
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < normalized.length && normalized[j] !== "\n") {
        if (normalized[j] === "\\") {
          chars[j] = " ";
          if (j + 1 < normalized.length && normalized[j + 1] !== "\n") {
            chars[j + 1] = " ";
            j += 2;
            continue;
          }
          j += 1;
          continue;
        }
        if (normalized[j] === ch) {
          j += 1;
          break;
        }
        chars[j] = " ";
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < normalized.length) {
        if (normalized[j] === "`") {
          j += 1;
          break;
        }
        if (normalized[j] !== "\n") chars[j] = " ";
        j += 1;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return { rawLines, codeLines: chars.join("").split("\n") };
}

function stripGoLineComment(line: string): string {
  let inQuote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote !== null) {
      if (inQuote !== "`" && ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
    } else if (ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseGoImports(rawLines: readonly string[], codeLines: readonly string[]): {
  flagAliases: Map<string, GoFlagParser>;
  cobraAliases: Set<string>;
  flagPackageKind: GoFlagParser | null;
  hasImports: boolean;
} {
  const flagAliases = new Map<string, GoFlagParser>();
  const cobraAliases = new Set<string>();
  let flagPackageKind: GoFlagParser | null = null;
  let hasImports = false;
  let inImportBlock = false;

  const recordImport = (alias: string | undefined, pkgPath: string) => {
    if (alias === "_") return;
    if (pkgPath === "flag") {
      flagAliases.set(alias && alias !== "." ? alias : "flag", "stdlib");
    } else if (pkgPath === "github.com/spf13/pflag" || pkgPath.endsWith("/spf13/pflag")) {
      flagAliases.set(alias && alias !== "." ? alias : "pflag", "pflag");
    } else if (pkgPath === "github.com/spf13/cobra" || pkgPath.endsWith("/spf13/cobra")) {
      cobraAliases.add(alias && alias !== "." ? alias : "cobra");
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const code = codeLines[i]!.trim();
    const raw = stripGoLineComment(rawLines[i]!).trim();
    if (/^package\s+flag\b/.test(code)) {
      flagPackageKind = "stdlib";
    } else if (/^package\s+pflag\b/.test(code)) {
      flagPackageKind = "pflag";
    }
    if (!inImportBlock) {
      if (/^import\s*\(/.test(code)) {
        hasImports = true;
        inImportBlock = true;
        if (code.includes(")")) {
          const inner = raw.slice(raw.indexOf("(") + 1, raw.indexOf(")"));
          const m = /^(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/.exec(inner.trim());
          if (m) recordImport(m[1], m[2]!);
          inImportBlock = false;
        }
        continue;
      }
      const single = /^import\s+(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/.exec(raw);
      if (single) {
        hasImports = true;
        recordImport(single[1], single[2]!);
      }
    } else {
      if (code.includes(")")) {
        inImportBlock = false;
        continue;
      }
      const entry = /^(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/.exec(raw);
      if (entry) recordImport(entry[1], entry[2]!);
    }
  }

  if (!hasImports) {
    flagAliases.set("flag", "stdlib");
    flagAliases.set("pflag", "pflag");
    cobraAliases.add("cobra");
  }
  return { flagAliases, cobraAliases, flagPackageKind, hasImports };
}

function goFlagSetParserKind(
  typeExpr: string,
  flagAliases: ReadonlyMap<string, GoFlagParser>,
  flagPackageKind: GoFlagParser | null,
): GoFlagParser | null {
  const cleaned = typeExpr.trim().replace(/^\*+\s*/, "");
  if (flagPackageKind !== null && cleaned === "FlagSet") return flagPackageKind;
  const m = /^([A-Za-z_]\w*)\.FlagSet$/.exec(cleaned);
  return m !== null ? (flagAliases.get(m[1]!) ?? null) : null;
}

function isGoCobraCmdTypeExpr(typeExpr: string, cobraAliases: ReadonlySet<string>): boolean {
  const cleaned = typeExpr.trim().replace(/^\*+\s*/, "");
  const m = /^([A-Za-z_]\w*)\.Command$/.exec(cleaned);
  return m !== null && cobraAliases.has(m[1]!);
}

function extractGoStructTypeName(typeExpr: string): string | null {
  const cleaned = typeExpr.trim().replace(/^\*+\s*/, "");
  const m = /^([A-Za-z_]\w*)$/.exec(cleaned);
  return m ? m[1]! : null;
}

function splitTopLevelCommas(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail !== "") out.push(tail);
  return out;
}

function splitGoCallArgs(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inQuote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuote !== null) {
      if (inQuote !== "`" && ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      out.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail !== "") out.push(tail);
  return out;
}

function parseGoStringLiteral(arg: string | undefined): string | null {
  if (arg === undefined) return null;
  const trimmed = arg.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    if (!/(?<!\\)"/.test(inner)) return inner;
  }
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    const inner = trimmed.slice(1, -1);
    if (!inner.includes("`")) return inner;
  }
  return null;
}

function parseGoParamBindings(
  paramSection: string,
  flagAliases: ReadonlyMap<string, GoFlagParser>,
  cobraAliases: ReadonlySet<string>,
  flagPackageKind: GoFlagParser | null,
): Map<string, GoBinding> {
  const out = new Map<string, GoBinding>();
  const parts = splitTopLevelCommas(paramSection);
  let currentType: string | null = null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part === "") continue;
    const m = /^([A-Za-z_]\w*)\s+(.+)$/.exec(part);
    if (m) {
      const name = m[1]!;
      const typeExpr = m[2]!.trim().replace(/^\.\.\./, "");
      currentType = typeExpr;
      if (name !== "_") {
        const flagParser = goFlagSetParserKind(typeExpr, flagAliases, flagPackageKind);
        out.set(name, {
          isFlagSet: flagParser !== null,
          flagParser,
          isCobraCmd: isGoCobraCmdTypeExpr(typeExpr, cobraAliases),
          structType: extractGoStructTypeName(typeExpr),
        });
      }
    } else if (/^[A-Za-z_]\w*$/.test(part) && currentType !== null) {
      if (part !== "_") {
        const flagParser = goFlagSetParserKind(currentType, flagAliases, flagPackageKind);
        out.set(part, {
          isFlagSet: flagParser !== null,
          flagParser,
          isCobraCmd: isGoCobraCmdTypeExpr(currentType, cobraAliases),
          structType: extractGoStructTypeName(currentType),
        });
      }
    } else {
      currentType = part;
    }
  }
  return out;
}

function parseGoTopLevelDecls(
  rawLines: readonly string[],
  codeLines: readonly string[],
  flagAliases: ReadonlyMap<string, GoFlagParser>,
  cobraAliases: ReadonlySet<string>,
  flagPackageKind: GoFlagParser | null,
): {
  packageVars: Map<string, GoBinding>;
  structFlagSetFields: Map<string, Map<string, GoFlagParser>>;
} {
  const packageVars = new Map<string, GoBinding>();
  const structFlagSetFields = new Map<string, Map<string, GoFlagParser>>();

  let depth = 0;
  let inVarBlock = false;
  let currentStruct: string | null = null;

  const parseVarEntry = (entry: string) => {
    const trimmed = entry.trim().replace(/^var\s+/, "");
    if (trimmed === "" || trimmed === "(" || trimmed === ")") return;
    const eqIdx = trimmed.indexOf("=");
    const lhsPart = (eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx)).trim();
    const rhsPart = eqIdx === -1 ? "" : trimmed.slice(eqIdx + 1).trim();
    const lhsMatch = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)(?:\s+(.+))?$/.exec(lhsPart);
    if (!lhsMatch) return;
    const names = lhsMatch[1]!.split(",").map((s) => s.trim()).filter((n) => n !== "" && n !== "_");
    const explicitType = lhsMatch[2]?.trim() ?? "";

    const rhsFlagParser: GoFlagParser | null =
      rhsPart !== ""
        ? (() => {
            const nf = /\b([A-Za-z_]\w*)\.(?:NewFlagSet\s*\(|CommandLine\b)/.exec(rhsPart);
            if (nf) {
              const p = flagAliases.get(nf[1]!);
              if (p !== undefined) return p;
            }
            if (/\.(?:Persistent)?Flags\s*\(\s*\)/.test(rhsPart) && (cobraAliases.size > 0 || flagAliases.has("pflag"))) {
              return "pflag";
            }
            return null;
          })()
        : null;
    const rhsCobra =
      rhsPart !== "" &&
      (() => {
        const cm = /(?:^|[^\w])&?\s*([A-Za-z_]\w*)\.Command\s*\{/.exec(rhsPart);
        return cm !== null && cobraAliases.has(cm[1]!);
      })();

    const flagParser =
      explicitType !== ""
        ? goFlagSetParserKind(explicitType, flagAliases, flagPackageKind)
        : names.length === 1
          ? rhsFlagParser
          : null;
    const isCobraCmd =
      explicitType !== ""
        ? isGoCobraCmdTypeExpr(explicitType, cobraAliases)
        : names.length === 1 && rhsCobra;
    const structType =
      explicitType !== ""
        ? extractGoStructTypeName(explicitType)
        : names.length === 1
          ? (/^&?\s*([A-Za-z_]\w*)\s*\{/.exec(rhsPart)?.[1] ?? null)
          : null;

    for (const name of names) {
      packageVars.set(name, { isFlagSet: flagParser !== null, flagParser, isCobraCmd, structType });
    }
  };

  for (let i = 0; i < codeLines.length; i++) {
    const code = codeLines[i]!;
    const trimmed = code.trim();
    const openCount = (code.match(/\{/g) ?? []).length;
    const closeCount = (code.match(/\}/g) ?? []).length;

    if (depth === 0) {
      if (inVarBlock) {
        if (/^\)/.test(trimmed)) {
          inVarBlock = false;
        } else {
          parseVarEntry(trimmed);
        }
      } else if (/^var\s*\(\s*$/.test(trimmed)) {
        inVarBlock = true;
      } else if (/^var\s+/.test(trimmed)) {
        parseVarEntry(trimmed);
      } else {
        const structMatch = /^type\s+([A-Za-z_]\w*)\s+struct\s*\{/.exec(trimmed);
        if (structMatch) {
          currentStruct = structMatch[1]!;
        }
      }
    } else if (depth === 1 && currentStruct !== null && !trimmed.startsWith("}")) {
      const fieldMatch = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+(\*?(?:[A-Za-z_]\w*\.)?FlagSet)\b/.exec(trimmed);
      if (fieldMatch) {
        const parser = goFlagSetParserKind(fieldMatch[2]!, flagAliases, flagPackageKind);
        if (parser !== null) {
          const fields = structFlagSetFields.get(currentStruct) ?? new Map<string, GoFlagParser>();
          for (const f of fieldMatch[1]!.split(",").map((s) => s.trim())) {
            if (f !== "" && f !== "_") fields.set(f, parser);
          }
          structFlagSetFields.set(currentStruct, fields);
        }
      }
    }

    depth = Math.max(0, depth + openCount - closeCount);
    if (depth === 0) currentStruct = null;
  }

  void rawLines;
  return { packageVars, structFlagSetFields };
}

type GoFileParse = ReturnType<typeof scanGoCodeLines> &
  ReturnType<typeof parseGoImports> & { readonly topLevel: ReturnType<typeof parseGoTopLevelDecls> };

/** Parses by file text, shared read-only, because every changed Go file needs its whole package parsed. */
const goFileParses = new Map<string, GoFileParse>();
const MAX_KEPT_GO_CHARS = 16_000_000;
let keptGoChars = 0;

function parseGoFile(text: string): GoFileParse {
  let parse = goFileParses.get(text);
  if (parse === undefined) {
    const scan = scanGoCodeLines(text);
    const imports = parseGoImports(scan.rawLines, scan.codeLines);
    const topLevel = parseGoTopLevelDecls(scan.rawLines, scan.codeLines, imports.flagAliases, imports.cobraAliases, imports.flagPackageKind);
    parse = { ...scan, ...imports, topLevel };
    if (keptGoChars + text.length > MAX_KEPT_GO_CHARS) {
      goFileParses.clear();
      keptGoChars = 0;
    }
    goFileParses.set(text, parse);
    keptGoChars += text.length;
  }
  return parse;
}

export function extractGoPackageContext(fileTexts: readonly string[]): GoPackageContext {
  const packageVars = new Map<string, GoBinding>();
  const structFlagSetFields = new Map<string, Map<string, GoFlagParser>>();

  for (const text of fileTexts) {
    const parsed = parseGoFile(text).topLevel;
    for (const [name, binding] of parsed.packageVars) {
      packageVars.set(name, binding);
    }
    for (const [st, fields] of parsed.structFlagSetFields) {
      const existing = structFlagSetFields.get(st) ?? new Map<string, GoFlagParser>();
      for (const [f, parser] of fields) existing.set(f, parser);
      structFlagSetFields.set(st, existing);
    }
  }
  return { packageVars, structFlagSetFields };
}

function collectBalancedGoCallFromOffset(
  rawLines: readonly string[],
  startIdx: number,
  callStart: number,
  openParenCol: number,
): { rawCall: string; argsText: string; endIdx: number } {
  const firstLine = rawLines[startIdx]!;
  const callPrefix = firstLine.slice(callStart, openParenCol + 1).trim();
  const argParts: string[] = [];
  let depth = 1;
  let endIdx = startIdx;
  let inBacktick = false;
  let inBlockComment = false;
  const maxLines = Math.min(rawLines.length, startIdx + 24);

  for (let i = startIdx; i < maxLines; i++) {
    const line = rawLines[i]!;
    const startCol = i === startIdx ? openParenCol + 1 : 0;
    endIdx = i;
    let inQuote: string | null = inBacktick ? "`" : null;
    let piece = "";

    for (let j = startCol; j < line.length; j++) {
      const ch = line[j]!;
      if (inBlockComment) {
        if (ch === "*" && line[j + 1] === "/") {
          inBlockComment = false;
          j += 1;
        }
        continue;
      }
      if (inQuote !== null) {
        if (inQuote !== "`" && ch === "\\") {
          piece += ch;
          if (j + 1 < line.length) {
            piece += line[j + 1]!;
            j += 1;
          }
          continue;
        }
        piece += ch;
        if (ch === inQuote) {
          if (inQuote === "`") inBacktick = false;
          inQuote = null;
        }
        continue;
      }
      if (ch === "/" && line[j + 1] === "/") {
        break;
      }
      if (ch === "/" && line[j + 1] === "*") {
        inBlockComment = true;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        piece += ch;
        continue;
      }
      if (ch === "`") {
        inQuote = "`";
        inBacktick = true;
        piece += ch;
        continue;
      }
      if (ch === "(") {
        depth += 1;
        piece += ch;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          const trimmedPiece = piece.trim();
          if (trimmedPiece !== "") argParts.push(trimmedPiece);
          const argsText = argParts.join(" ");
          return { rawCall: `${callPrefix}${argsText})`, argsText, endIdx };
        }
        piece += ch;
      } else {
        piece += ch;
      }
    }
    const trimmedPiece = piece.trim();
    if (trimmedPiece !== "") argParts.push(trimmedPiece);
  }
  const argsText = argParts.join(" ");
  return { rawCall: `${callPrefix}${argsText}`, argsText, endIdx };
}

function parseFuncSignatureBindings(
  codeLines: readonly string[],
  startIdx: number,
  flagAliases: ReadonlyMap<string, GoFlagParser>,
  cobraAliases: ReadonlySet<string>,
  flagPackageKind: GoFlagParser | null,
): Map<string, GoBinding> {
  const bindings = new Map<string, GoBinding>();
  const parts: string[] = [];
  const limit = Math.min(codeLines.length, startIdx + 12);
  for (let i = startIdx; i < limit; i++) {
    const line = codeLines[i]!;
    const braceIdx = line.indexOf("{");
    if (braceIdx !== -1) {
      parts.push(line.slice(0, braceIdx));
      break;
    }
    parts.push(line);
  }
  const sig = parts.join(" ");
  const funcIdx = sig.search(/\bfunc\b/);
  if (funcIdx === -1) return bindings;
  let pos = funcIdx + 4;
  while (pos < sig.length && /\s/.test(sig[pos]!)) pos += 1;

  const readParenGroup = (): string | null => {
    if (sig[pos] !== "(") return null;
    let depth = 0;
    const start = pos + 1;
    for (let k = pos; k < sig.length; k++) {
      if (sig[k] === "(") depth += 1;
      else if (sig[k] === ")") {
        depth -= 1;
        if (depth === 0) {
          pos = k + 1;
          return sig.slice(start, k);
        }
      }
    }
    return null;
  };

  if (sig[pos] === "(") {
    const firstGroup = readParenGroup();
    if (firstGroup !== null) {
      for (const [k, v] of parseGoParamBindings(firstGroup, flagAliases, cobraAliases, flagPackageKind)) {
        bindings.set(k, v);
      }
    }
    while (pos < sig.length && /\s/.test(sig[pos]!)) pos += 1;
  }

  const nameMatch = /^[A-Za-z_]\w*/.exec(sig.slice(pos));
  if (nameMatch) {
    pos += nameMatch[0].length;
    while (pos < sig.length && /\s/.test(sig[pos]!)) pos += 1;
    if (sig[pos] === "[") {
      let bDepth = 0;
      while (pos < sig.length) {
        if (sig[pos] === "[") bDepth += 1;
        else if (sig[pos] === "]") {
          bDepth -= 1;
          if (bDepth === 0) {
            pos += 1;
            break;
          }
        }
        pos += 1;
      }
    }
    while (pos < sig.length && /\s/.test(sig[pos]!)) pos += 1;
    const paramGroup = readParenGroup();
    if (paramGroup !== null) {
      for (const [k, v] of parseGoParamBindings(paramGroup, flagAliases, cobraAliases, flagPackageKind)) {
        bindings.set(k, v);
      }
    }
  }

  while (pos < sig.length && /\s/.test(sig[pos]!)) pos += 1;
  if (sig[pos] === "(") {
    const retGroup = readParenGroup();
    if (retGroup !== null) {
      for (const [k, v] of parseGoParamBindings(retGroup, flagAliases, cobraAliases, flagPackageKind)) {
        bindings.set(k, v);
      }
    }
  }
  return bindings;
}

export function extractGoFlagsFromText(text: string, pkgContext?: GoPackageContext): GoFlagCall[] {
  const { rawLines, codeLines, flagAliases, cobraAliases, flagPackageKind, topLevel } = parseGoFile(text);

  const rootScope = new Map<string, GoBinding>();
  if (pkgContext !== undefined) {
    for (const [name, binding] of pkgContext.packageVars) {
      rootScope.set(name, binding);
    }
  }
  for (const [name, binding] of topLevel.packageVars) {
    rootScope.set(name, binding);
  }

  const structFields = new Map<string, Map<string, GoFlagParser>>();
  if (pkgContext !== undefined) {
    for (const [st, fields] of pkgContext.structFlagSetFields) {
      structFields.set(st, new Map(fields));
    }
  }
  for (const [st, fields] of topLevel.structFlagSetFields) {
    const merged = structFields.get(st) ?? new Map<string, GoFlagParser>();
    for (const [f, parser] of fields) merged.set(f, parser);
    structFields.set(st, merged);
  }

  const scopeStack: Map<string, GoBinding>[] = [rootScope];
  let pendingScope: Map<string, GoBinding> | null = null;
  let inLocalVarBlock = false;

  const lookup = (name: string): GoBinding | null => {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      const found = scopeStack[s]!.get(name);
      if (found !== undefined) return found;
    }
    return null;
  };

  const evaluateRhsBinding = (rhs: string): GoBinding => {
    const trimmed = rhs.trim();
    const newFs = /\b([A-Za-z_]\w*)\.(?:NewFlagSet\s*\(|CommandLine\b)/.exec(trimmed);
    if (newFs && lookup(newFs[1]!) === null) {
      const p = flagAliases.get(newFs[1]!);
      if (p !== undefined) {
        return { isFlagSet: true, flagParser: p, isCobraCmd: false, structType: null };
      }
    }
    const flagsMethod = /\b([A-Za-z_]\w*)\.(?:Persistent)?Flags\s*\(\s*\)/.exec(trimmed);
    if (flagsMethod) {
      const recv = lookup(flagsMethod[1]!);
      const allowed =
        recv !== null ? recv.isCobraCmd : cobraAliases.size > 0 || flagAliases.has("pflag");
      if (allowed) return { isFlagSet: true, flagParser: "pflag", isCobraCmd: false, structType: null };
    }
    const cobraLit = /(?:^|[^\w])&?\s*([A-Za-z_]\w*)\.Command\s*\{/.exec(trimmed);
    if (cobraLit && cobraAliases.has(cobraLit[1]!) && lookup(cobraLit[1]!) === null) {
      return { isFlagSet: false, flagParser: null, isCobraCmd: true, structType: null };
    }
    if (/^[A-Za-z_]\w*$/.test(trimmed)) {
      const existing = lookup(trimmed);
      if (existing !== null) return existing;
    }
    const fieldRef = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(trimmed);
    if (fieldRef) {
      const recv = lookup(fieldRef[1]!);
      const fieldParser = recv?.structType ? (structFields.get(recv.structType)?.get(fieldRef[2]!) ?? null) : null;
      if (fieldParser !== null) {
        return { isFlagSet: true, flagParser: fieldParser, isCobraCmd: false, structType: null };
      }
    }
    const structLit = /^&?\s*([A-Za-z_]\w*)\s*\{/.exec(trimmed);
    return { isFlagSet: false, flagParser: null, isCobraCmd: false, structType: structLit?.[1] ?? null };
  };

  const recordDeclInScope = (target: Map<string, GoBinding>, stmt: string) => {
    const s = stmt.trim();
    const varMatch = /^var\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)(?:\s+([^=]+?))?(?:\s*=\s*(.+))?$/.exec(s);
    if (varMatch) {
      const names = varMatch[1]!.split(",").map((n) => n.trim()).filter((n) => n !== "" && n !== "_");
      const explicitType = varMatch[2]?.trim() ?? "";
      const rhs = varMatch[3]?.trim() ?? "";
      const binding: GoBinding =
        explicitType !== ""
          ? (() => {
              const flagParser = goFlagSetParserKind(explicitType, flagAliases, flagPackageKind);
              return {
                isFlagSet: flagParser !== null,
                flagParser,
                isCobraCmd: isGoCobraCmdTypeExpr(explicitType, cobraAliases),
                structType: extractGoStructTypeName(explicitType),
              };
            })()
          : names.length === 1 && rhs !== ""
            ? evaluateRhsBinding(rhs)
            : { isFlagSet: false, flagParser: null, isCobraCmd: false, structType: null };
      for (const n of names) target.set(n, binding);
      return;
    }

    const shortDecl = /^(?:(if|for|switch)\s+)?([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:=\s*(.+)$/.exec(s);
    if (shortDecl) {
      const isCtrlHeader = shortDecl[1] !== undefined;
      const names = shortDecl[2]!.split(",").map((n) => n.trim()).filter((n) => n !== "" && n !== "_");
      const rhsRaw = shortDecl[3]!.split(";")[0]!.trim();
      const rhs = isCtrlHeader ? rhsRaw.replace(/\{.*$/, "").trim() : rhsRaw;
      const binding: GoBinding =
        names.length === 1
          ? evaluateRhsBinding(rhs)
          : { isFlagSet: false, flagParser: null, isCobraCmd: false, structType: null };
      for (const n of names) target.set(n, binding);
    }
  };

  const resolveReceiverParser = (receiverExpr: string): GoFlagParser | null => {
    const cleaned = receiverExpr.trim();
    const chained = /^(?:([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.)?(?:Persistent)?Flags\s*\(\s*\)$/.exec(cleaned);
    if (chained) {
      const base = chained[1]?.split(".")[0];
      if (base !== undefined) {
        const bound = lookup(base);
        if (bound !== null) return bound.isCobraCmd ? "pflag" : null;
      }
      return cobraAliases.size > 0 || flagAliases.has("pflag") ? "pflag" : null;
    }
    if (/^[A-Za-z_]\w*$/.test(cleaned)) {
      const bound = lookup(cleaned);
      if (bound !== null) return bound.flagParser;
      return flagAliases.get(cleaned) ?? null;
    }
    const dotted = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(cleaned);
    if (dotted) {
      const recv = lookup(dotted[1]!);
      if (recv?.structType) {
        return structFields.get(recv.structType)?.get(dotted[2]!) ?? null;
      }
    }
    return null;
  };

  const results: GoFlagCall[] = [];
  const seenSpan = new Set<string>();

  for (let i = 0; i < codeLines.length; i++) {
    const code = codeLines[i]!;
    const trimmed = code.trim();

    let leadingCloses = 0;
    for (let k = 0; k < trimmed.length && trimmed[k] === "}"; k++) {
      leadingCloses += 1;
      if (scopeStack.length > 1) scopeStack.pop();
    }

    if (/\bfunc\b/.test(trimmed)) {
      const sigBindings = parseFuncSignatureBindings(codeLines, i, flagAliases, cobraAliases, flagPackageKind);
      if (sigBindings.size > 0) {
        pendingScope = pendingScope ?? new Map();
        for (const [k, v] of sigBindings) pendingScope.set(k, v);
      }
    }

    if (scopeStack.length > 1) {
      if (inLocalVarBlock) {
        if (/^\)/.test(trimmed)) {
          inLocalVarBlock = false;
        } else if (trimmed !== "") {
          recordDeclInScope(scopeStack.at(-1)!, `var ${trimmed}`);
        }
      } else if (/^var\s*\(\s*$/.test(trimmed)) {
        inLocalVarBlock = true;
      } else if (/^(?:if|for|switch)\s+[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s*:=/.test(trimmed)) {
        pendingScope = pendingScope ?? new Map();
        recordDeclInScope(pendingScope, trimmed);
      } else if (/^(?:var\s+|[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*\s*:=)/.test(trimmed)) {
        recordDeclInScope(scopeStack.at(-1)!, trimmed);
      }
    }

    const openCount = (code.match(/\{/g) ?? []).length;
    const totalCloses = (code.match(/\}/g) ?? []).length;
    const trailingCloses = Math.max(0, totalCloses - leadingCloses);
    for (let c = 0; c < openCount; c++) {
      scopeStack.push(c === 0 && pendingScope !== null ? pendingScope : new Map());
      if (c === 0) pendingScope = null;
    }

    for (const site of findGoFlagCallSites(code)) {
      const receiverParser = resolveReceiverParser(site.receiverExpr);
      if (receiverParser === null) continue;
      const spec = GO_FLAG_METHOD_SPECS.get(site.methodName);
      if (spec === undefined) continue;

      const { rawCall, argsText, endIdx } = collectBalancedGoCallFromOffset(
        rawLines,
        i,
        site.callStart,
        site.openParenCol,
      );
      const args = splitGoCallArgs(argsText);
      const nameIdx = spec.takesTarget ? 1 : 0;
      const rawFlagName = parseGoStringLiteral(args[nameIdx]);
      if (rawFlagName === null || !/^[a-z][a-z0-9-]*$/.test(rawFlagName)) continue;

      const parser: GoFlagParser = spec.takesShorthand ? "pflag" : receiverParser;
      let shorthand: string | null = null;
      if (spec.takesShorthand) {
        const rawShort = parseGoStringLiteral(args[nameIdx + 1]);
        if (rawShort !== null && /^[A-Za-z0-9]$/.test(rawShort)) {
          shorthand = `-${rawShort}`;
        }
      }

      const flagName = `--${rawFlagName}`;
      const spellings = goFlagSpellings(flagName, parser, shorthand);
      const spanKey = `${i + 1}:${site.callStart}:${flagName}`;
      if (!seenSpan.has(spanKey)) {
        seenSpan.add(spanKey);
        results.push({
          flag: flagName,
          parser,
          shorthand,
          spellings,
          startLine: i + 1,
          endLine: endIdx + 1,
          rawCall,
          receiver: site.receiverExpr.trim().replace(/\s*\.\s*(?:Persistent|Local|Inherited)?Flags\(\s*\)$/, ""),
        });
      }
    }

    for (let c = 0; c < trailingCloses; c++) {
      if (scopeStack.length > 1) scopeStack.pop();
    }
  }

  return results;
}

export function extractGoFlagSetReceivers(text: string): Set<string> {
  const receivers = new Set<string>();
  const typedRe = /\b([a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)*)\s+\*?(?:flag|pflag)\.FlagSet\b/g;
  for (const m of text.matchAll(typedRe)) {
    for (const part of m[1]!.split(",")) {
      const name = part.trim();
      if (name !== "" && name !== "_" && name !== "return" && name !== "type" && name !== "var") {
        receivers.add(name);
      }
    }
  }
  const newFsRe = /\b([a-zA-Z_]\w*)\s*:?=\s*(?:flag|pflag)\.NewFlagSet\s*\(/g;
  for (const m of text.matchAll(newFsRe)) {
    if (m[1]! !== "_") receivers.add(m[1]!);
  }
  const flagsCallRe = /\b([a-zA-Z_]\w*)\s*:?=\s*[\w.]+\.(?:Persistent)?Flags\s*\(\s*\)/g;
  for (const m of text.matchAll(flagsCallRe)) {
    if (m[1]! !== "_") receivers.add(m[1]!);
  }
  return receivers;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildGoReceiverFlagRe(receivers: ReadonlySet<string>): RegExp | null {
  if (receivers.size === 0) return null;
  const alts = [...receivers].map(escapeRegExp).join("|");
  return new RegExp(`\\b(?:${alts})\\.(?:${GO_FLAG_METHOD_NAMES})\\s*\\(\\s*(?:&[\\w.]+\\s*,\\s*)?"([a-z][a-z0-9-]*)"`, "g");
}

function buildGoReceiverMultilineOpenerRe(receivers: ReadonlySet<string>): RegExp | null {
  if (receivers.size === 0) return null;
  const alts = [...receivers].map(escapeRegExp).join("|");
  return new RegExp(`\\b(?:${alts})\\.(?:${GO_FLAG_METHOD_NAMES})\\s*\\(\\s*$`);
}

const EXPLICIT_CLI_FLAG_DEFS: readonly RegExp[] = [
  /\.(?:option|requiredOption|flag)\s*\(\s*["'`][^"'`]*?(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)/g,
  /\.addOption\s*\(\s*(?:new\s+Option\s*\(\s*)?["'`][^"'`]*?(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)/g,
  /\bnew\s+Option\s*\(\s*["'`][^"'`]*?(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)/g,
  /\badd_argument\s*\([^)]*["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)["']/g,
  /\b(?:click\.option|typer\.Option)\s*\([^)]*["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)["']/g,
  /\b(?:USAGE|usage)\b[^=\n]*[:=][^;\n]*(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)/g,
  /\bcase\s+["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)["']\s*:/g,
  /\b(?:arg|args|argv|opt|opts|flag|flags|token|param)\w*\s*(?:===?|!==?)\s*["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)["']/g,
  /\b(?:args|argv)\.(?:includes|indexOf)\s*\(\s*["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)["']/g,
  /\.startsWith\s*\(\s*["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)=["']/g,
  /\b(?:long|flag)\s*:\s*["'](--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)["']/g,
  /\bflags\s*:\s*["'][^"']*(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)/g,
];

const PARSE_ARGS_OPTION_RE = /^\s*(?:["']([a-z][a-z0-9-]*)["']|([a-z][a-z0-9-]*))\s*:\s*\{\s*type\s*:\s*["'](?:string|boolean)["']/;

const CSS_VAR_USE_RE = /var\(\s*--[a-zA-Z0-9_-]+/g;
const CSS_SET_PROP_RE = /\b(?:setProperty|getPropertyValue)\(\s*["']--[a-zA-Z0-9_-]+["']/g;
const CSS_VAR_DECL_RE = /(?<![\w-])--[a-z][a-z0-9-]*(?=\s*:\s*(?:#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|var\(|calc\(|oklch\(|none\b|inherit\b|transparent\b|currentColor\b|auto\b|-?\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?(?:\s|;|,|\)|$)|[a-z-]+\s*;))/gi;

export function stripCssCustomProperties(line: string): string {
  return line
    .replace(CSS_VAR_USE_RE, "var(")
    .replace(CSS_SET_PROP_RE, "setProperty()")
    .replace(CSS_VAR_DECL_RE, "");
}

const SUBPROCESS_CALL_RE =
  /\b(?:exec\.Command(?:Context)?|Command::new|subprocess\.(?:run|Popen|call|check_call|check_output)|(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)|Bun\.spawn(?:Sync)?|os\.system)\s*\(/;

const SUBPROCESS_ARRAY_RE =
  /\b(?:rg|ripgrep|git|docker|podman|nerdctl|kubectl|curl|tar|ssh|grep|find|npm|npx|bun|yarn|pnpm|helm|openssl)Args\b/i;

export function isSubprocessInvocationLine(line: string): boolean {
  return SUBPROCESS_CALL_RE.test(line) || SUBPROCESS_ARRAY_RE.test(line);
}

const STANDARD_ENV_EXACT = new Set([
  "CI",
  "CONTINUOUS_INTEGRATION",
  "BUILD_NUMBER",
  "CIRCLECI",
  "GITLAB_CI",
  "TRAVIS",
  "JENKINS_URL",
  "HOME",
  "PATH",
  "PWD",
  "OLDPWD",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "HOSTNAME",
  "DISPLAY",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "COMSPEC",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLORTERM",
  "CLICOLOR",
  "CLICOLOR_FORCE",
  "COLUMNS",
  "LINES",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_DEBUG",
  "DEBUG",
  "NPM_TOKEN",
  "BUN_INSTALL",
  "GOPATH",
  "GOROOT",
  "GOOS",
  "GOARCH",
  "CGO_ENABLED",
  "RUST_LOG",
  "RUST_BACKTRACE",
  "PYTHONPATH",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
]);

const STANDARD_ENV_PREFIXES = [
  "GITHUB_",
  "RUNNER_",
  "ACTIONS_",
  "INPUT_",
  "XDG_",
  "NPM_CONFIG_",
  "CARGO_",
  "BUILDKITE_",
  "VERCEL_",
  "NETLIFY_",
  "LC_",
];

export function isStandardEnvVar(name: string): boolean {
  if (STANDARD_ENV_EXACT.has(name)) return true;
  return STANDARD_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface ExtractOptions {
  /**
   * Which `--name` tokens count as flags. `all` (the default) takes non-CSS, non-subprocess
   * tokens. `definitions` takes only explicit CLI flag definitions (Commander/yargs/parseArgs,
   * Go flag/cobra/pflag, Rust clap, Python argparse/click/typer, manual argv checks, and shell
   * `case`/`test` patterns). `none` is for stylesheets, where they are custom properties.
   */
  readonly flags?: "all" | "definitions" | "none";
  readonly excludeStandardEnv?: boolean;
  readonly goFlagSetReceivers?: ReadonlySet<string>;
}

export function isStylesheet(path: string): boolean {
  return /\.(?:css|scss|sass|less|styl)$/i.test(path);
}

export function invokesTools(path: string): boolean {
  const base = path.split("/").at(-1) ?? path;
  return /\.(?:ya?ml|sh|bash|zsh|ps1|mk)$/i.test(base) || /^(?:Dockerfile|Containerfile|Makefile|GNUmakefile)(?:\.|$)/.test(base);
}

export function flagMode(path: string): "all" | "definitions" | "none" {
  if (isStylesheet(path)) return "none";
  return invokesTools(path) ? "definitions" : "all";
}

const CASE_WORD = String.raw`(?:"[\w*?.\[\]-]+"|'[\w*?.\[\]-]+'|[\w*?.\[\]-]+)`;
const SHELL_CASE_ARM_RE = new RegExp(
  String.raw`^\s*(?:case\s+\S+\s+in\s+)?(?:\(\s*)?(${CASE_WORD}(?:\s*\|\s*${CASE_WORD})*)\s*\)`,
);
const LONG_FLAG_RE = /^--[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/;
const ARG_VAR_RE = /^\$\{?([A-Za-z_]\w*|[0-9@*#])\}?$/;

interface ShellWord {
  readonly text: string;
  readonly quoted: boolean;
  readonly literalDollar: boolean;
}

function shellWords(line: string): ShellWord[] {
  const words: ShellWord[] = [];
  let text = "";
  let quoted = false;
  let literalDollar = false;
  let open = false;
  const flush = () => {
    if (open) words.push({ text, quoted, literalDollar });
    text = "";
    quoted = literalDollar = open = false;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\") {
      if (i + 1 >= line.length) break;
      text += line[i + 1];
      quoted = literalDollar = open = true;
      i++;
    } else if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) break;
      const body = line.slice(i + 1, end);
      if (body.includes("$")) literalDollar = true;
      text += body;
      quoted = open = true;
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      let body = "";
      while (j < line.length && line[j] !== '"') {
        if (line[j] === "\\" && j + 1 < line.length && '"\\$`'.includes(line[j + 1]!)) {
          if (line[j + 1] === "$") literalDollar = true;
          j++;
        }
        body += line[j];
        j++;
      }
      if (j >= line.length) break;
      text += body;
      quoted = open = true;
      i = j;
    } else if (/\s/.test(ch)) {
      flush();
    } else if (ch === "#" && !open) {
      break;
    } else if (ch === ";" || ch === "&" || ch === "|") {
      flush();
      const pair = line[i + 1] === ch && ch !== ";";
      words.push({ text: pair ? ch + ch : ch, quoted: false, literalDollar: false });
      if (pair) i++;
    } else {
      text += ch;
      open = true;
    }
  }
  flush();
  return words;
}

const COMMAND_START = new Set([
  ";", "&&", "||", "|", "&", "!", "if", "elif", "then", "else", "while", "until", "do", "{", "(", "command", "builtin",
]);

function shellTestFlags(line: string): string[] {
  const words = shellWords(line);
  const out: string[] = [];
  let i = 0;
  while (i < words.length) {
    const open = words[i]!;
    const prev = words[i - 1];
    const startsCommand = prev === undefined || (!prev.quoted && (COMMAND_START.has(prev.text) || prev.text.endsWith(")")));
    const kind =
      open.quoted || !startsCommand ? null : open.text === "[[" ? "]]" : open.text === "[" ? "]" : open.text === "test" ? "" : null;
    i++;
    if (kind === null) continue;
    const start = i;
    while (i < words.length) {
      const w = words[i]!;
      if (!w.quoted && kind !== "" && w.text === kind) break;
      // Inside [[ ]], | and & belong to the expression, as in `=~ ^(on|off)$` or `&&`.
      if (!w.quoted && w.text === ";") break;
      if (!w.quoted && kind !== "]]" && ["|", "&", "&&", "||"].includes(w.text)) break;
      i++;
    }
    for (let j = start; j + 2 < i; j++) {
      if (words[j]!.literalDollar) continue;
      const name = ARG_VAR_RE.exec(words[j]!.text)?.[1];
      const op = words[j + 1]!;
      const rhs = words[j + 2]!.text;
      if (name === undefined || op.quoted || !["=", "==", "!="].includes(op.text) || !LONG_FLAG_RE.test(rhs)) continue;
      if (/^[0-9@*#]$/.test(name) || /arg|opt/i.test(name)) out.push(rhs);
    }
  }
  return out;
}
const MAX_SHELL_LINE = 4000;

/** Every flag source matches this. The `$` is for a shell test, whose `--` can be split as in `-"-dry-run"`. */
const FLAG_HINT_RE = /--|\$|type\s*:|flag\.|Flags\(\)|long[\s=(]/;

export function extractIdentifiers(line: string, options: ExtractOptions = {}): Identifier[] {
  const found = new Map<string, Identifier>();
  const mode = options.flags ?? "all";
  const readFlags =
    mode !== "none" &&
    (FLAG_HINT_RE.test(line) || options.goFlagSetReceivers !== undefined) &&
    !isSubprocessInvocationLine(line);
  const cleanedForFlags = readFlags ? stripCssCustomProperties(line) : line;
  if (mode === "all" && readFlags) {
    for (const m of cleanedForFlags.matchAll(FLAG_RE)) {
      found.set(`flag:${m[0]}`, { kind: "flag", name: m[0] });
    }
  }
  if (mode === "definitions" && readFlags) {
    for (const re of EXPLICIT_CLI_FLAG_DEFS) {
      for (const m of cleanedForFlags.matchAll(re)) {
        found.set(`flag:${m[1]}`, { kind: "flag", name: m[1]! });
      }
    }
    const parseArgOpt = PARSE_ARGS_OPTION_RE.exec(cleanedForFlags);
    const optName = parseArgOpt?.[1] ?? parseArgOpt?.[2];
    if (optName !== undefined && optName.length >= 2) {
      found.set(`flag:--${optName}`, { kind: "flag", name: `--${optName}` });
    }
    if (line.length <= MAX_SHELL_LINE) {
      const arm = SHELL_CASE_ARM_RE.exec(line);
      for (const alt of arm?.[1]!.split("|") ?? []) {
        const word = alt.trim().replace(/^(["'])(.*)\1$/, "$2");
        if (LONG_FLAG_RE.test(word)) found.set(`flag:${word}`, { kind: "flag", name: word });
      }
      for (const flag of shellTestFlags(line)) found.set(`flag:${flag}`, { kind: "flag", name: flag });
    }
  }
  if (readFlags) {
    for (const re of FLAG_DEFINITIONS) {
      for (const m of cleanedForFlags.matchAll(re)) found.set(`flag:--${m[1]}`, { kind: "flag", name: `--${m[1]}` });
    }
    const goRecvRe = options.goFlagSetReceivers ? buildGoReceiverFlagRe(options.goFlagSetReceivers) : null;
    if (goRecvRe !== null) {
      for (const m of cleanedForFlags.matchAll(goRecvRe)) {
        found.set(`flag:--${m[1]}`, { kind: "flag", name: `--${m[1]}` });
      }
    }
  }
  const envNames = new Set<string>();
  for (const re of /env/i.test(line) ? ENV_ACCESSORS : []) {
    for (const m of line.matchAll(re)) {
      const name = m[1]!;
      if (options.excludeStandardEnv === true && isStandardEnvVar(name)) continue;
      envNames.add(name);
    }
  }
  for (const name of envNames) found.set(`env:${name}`, { kind: "env", name });
  for (const m of line.matchAll(CONSTANT_RE)) {
    if (!envNames.has(m[0]) && !(options.excludeStandardEnv === true && isStandardEnvVar(m[0]))) {
      found.set(`constant:${m[0]}`, { kind: "constant", name: m[0] });
    }
  }
  return [...found.values()];
}

const MULTILINE_ENV_OPENER_RE = /\benv\(\s*$/;

const MULTILINE_FLAG_OPENER_RE = new RegExp(
  `(?:\\.(?:option|requiredOption|addOption|flag)|\\bnew\\s+Option|add_argument|click\\.option|typer\\.Option|\\bflag\\.(?:${GO_FLAG_METHOD_NAMES})|(?:Persistent)?Flags\\(\\)\\.(?:${GO_FLAG_METHOD_NAMES})|\\bpflag\\.(?:${GO_FLAG_METHOD_NAMES}))\\s*\\(\\s*$`,
);

const CLI_OPTION_SPEC_CALL_RE =
  /(?:\.(?:option|requiredOption|flag)\s*\(|\.addOption\s*\(\s*(?:new\s+Option\s*\()?|\bnew\s+Option\s*\()\s*(["'`])([^"'`\n]+)\1/g;
const CLI_OPTION_MULTILINE_OPENER_RE =
  /(?:\.(?:option|requiredOption|addOption|flag)|\bnew\s+Option)\s*\(\s*$/;
const CLI_OPTION_QUOTED_SPEC_RE = /^\s*(?:new\s+Option\s*\(\s*)?(["'`])([^"'`\n]+)\1/;
const CLI_SHORT_LONG_SPEC_RE =
  /^(-[A-Za-z0-9])(?:\s*,\s*|\s*\|\s*|\s+)(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)(?:$|\s|=|\[|<)/;
const CLI_LONG_SHORT_SPEC_RE =
  /^(--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)(?:\s*[<\[][^>\]]*[>\]])?(?:\s*,\s*|\s*\|\s*|\s+)(-[A-Za-z0-9])(?:$|\s|=|\[|<)/;

function parseCliOptionSpecPair(rawSpec: string): { readonly longFlag: string; readonly shortFlag: string } | null {
  const spec = rawSpec.trim();
  const shortFirst = CLI_SHORT_LONG_SPEC_RE.exec(spec);
  if (shortFirst) {
    return { shortFlag: shortFirst[1]!, longFlag: shortFirst[2]! };
  }
  const longFirst = CLI_LONG_SHORT_SPEC_RE.exec(spec);
  if (longFirst) {
    return { longFlag: longFirst[1]!, shortFlag: longFirst[2]! };
  }
  return null;
}

export function extractCliOptionSpellingsFromLines(lines: readonly string[]): Map<string, string[]> {
  const byLong = new Map<string, Set<string>>();
  const record = (pair: { readonly longFlag: string; readonly shortFlag: string } | null) => {
    if (pair === null) return;
    const set = byLong.get(pair.longFlag) ?? new Set<string>([pair.longFlag]);
    set.add(pair.shortFlag);
    byLong.set(pair.longFlag, set);
  };

  let openerCountdown = 0;
  for (const line of lines) {
    if (!isSubprocessInvocationLine(line)) {
      const cleaned = stripCssCustomProperties(line);
      CLI_OPTION_SPEC_CALL_RE.lastIndex = 0;
      for (const m of cleaned.matchAll(CLI_OPTION_SPEC_CALL_RE)) {
        record(parseCliOptionSpecPair(m[2]!));
      }
      if (openerCountdown > 0) {
        const quoted = CLI_OPTION_QUOTED_SPEC_RE.exec(cleaned);
        if (quoted) {
          record(parseCliOptionSpecPair(quoted[2]!));
        }
      }
    }
    if (CLI_OPTION_MULTILINE_OPENER_RE.test(line)) {
      openerCountdown = 3;
    } else if (openerCountdown > 0) {
      openerCountdown -= 1;
    }
  }

  const out = new Map<string, string[]>();
  for (const [longFlag, set] of byLong) {
    out.set(longFlag, [...set]);
  }
  return out;
}

const SINGLE_LETTER_FLAG_RE = /^-[A-Za-z0-9]$/;
const UNRELATED_COMMON_TOOLS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "git",
  "docker",
  "curl",
  "ssh",
  "sed",
  "grep",
  "rg",
  "tar",
  "chmod",
  "chown",
  "rm",
  "cp",
  "mv",
  "mkdir",
  "ls",
]);
const UNRELATED_TOOL_LIST = [...UNRELATED_COMMON_TOOLS].join("|");
const UNRELATED_TOOL_BEFORE_FLAG_RE = new RegExp(
  `(?:^|[\\s(\\[{\`"'])(${UNRELATED_TOOL_LIST})((?:\\s+(?!--(?:\\s|$))(?:-[A-Za-z0-9-]+|[a-zA-Z0-9_./:@=-]+)){0,5})\\s*$`,
  "i",
);

export function isSingleLetterFlag(token: string): boolean {
  return SINGLE_LETTER_FLAG_RE.test(token);
}

export function precedingShellContinuationCommand(lines: readonly string[], lineIndex: number): string {
  const parts: string[] = [];
  for (let i = lineIndex - 1; i >= Math.max(0, lineIndex - 5); i--) {
    const prev = (lines[i] ?? "").replace(/\r$/, "").replace(/[ \t]+$/, "");
    let slashes = 0;
    for (let j = prev.length - 1; j >= 0 && prev[j] === "\\"; j--) slashes += 1;
    if (slashes % 2 !== 1) break;
    parts.unshift(prev.slice(0, -1).trim());
  }
  return parts.join(" ").trim();
}

export function lineMentionsShortFlagForCli(
  line: string,
  shortFlag: string,
  ownBins: ReadonlySet<string> = new Set(),
  precedingContinuedCommand = "",
): boolean {
  const escaped = escapeRegExp(shortFlag);
  const re = new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "g");
  for (const m of line.matchAll(re)) {
    const idx = m.index!;
    const before = line.slice(0, idx);
    const tickCount = (before.match(/`/g) ?? []).length;
    const lastTick = before.lastIndexOf("`");
    const inBackticks = tickCount % 2 === 1 && lastTick !== -1;
    const rawSegment =
      inBackticks
        ? before.slice(lastTick + 1)
        : precedingContinuedCommand !== "" && /^\s*$/.test(before)
          ? precedingContinuedCommand
          : before;
    const segParts = rawSegment.split(/&&|\|\||[;|,]|\.\s+/);
    const activeSeg = (segParts.at(-1) ?? "").trim();
    if (/(?:^|\s)--(?:\s|$)/.test(activeSeg)) {
      return true;
    }
    const cleaned = activeSeg
      .replace(/^(?:\$|#|>)+\s*/, "")
      .replace(/^(?:(?:[A-Za-z_]\w*=\S+|sudo|env|command|nohup|time)\s+)+/, "");
    const firstWord = /^([a-zA-Z0-9._/-]+)/.exec(cleaned)?.[1]?.toLowerCase() ?? "";
    const firstBase = firstWord.split("/").at(-1) ?? firstWord;
    if (UNRELATED_COMMON_TOOLS.has(firstBase) && !ownBins.has(firstBase)) {
      const rest = cleaned.slice(firstWord.length);
      const runsScript = firstBase === "bun" && /\s+\S+\.(?:[cm]?[jt]sx?|sh)\b/i.test(rest);
      if (!runsScript) continue;
    }
    const inlineTool = ownBins.has(firstBase) ? null : UNRELATED_TOOL_BEFORE_FLAG_RE.exec(cleaned);
    if (inlineTool) {
      const tool = inlineTool[1]!.toLowerCase();
      const afterTool = inlineTool[2] ?? "";
      if (!ownBins.has(tool)) {
        const runsScript = tool === "bun" && /\s+\S+\.(?:[cm]?[jt]sx?|sh)\b/i.test(afterTool);
        if (!runsScript) continue;
      }
    }
    if (
      ownBins.size > 0 &&
      firstBase !== "" &&
      !ownBins.has(firstBase) &&
      (inBackticks || /^(?:[$#>]|\s*`)/.test(rawSegment)) &&
      !/^-[a-zA-Z0-9]/.test(firstWord)
    ) {
      const runsOwnScript = firstBase === "bun" && /\s+\S+\.(?:[cm]?[jt]sx?|sh)\b/i.test(cleaned.slice(firstWord.length));
      if (!runsOwnScript) continue;
    }
    return true;
  }
  return false;
}

export function extractIdentifiersFromLines(lines: readonly string[], options: ExtractOptions = {}): Identifier[] {
  const rank: Record<IdentifierKind, number> = { env: 3, flag: 2, constant: 1 };
  const out = new Map<string, Identifier>();
  const record = (id: Identifier) => {
    const prev = out.get(id.name);
    if (!prev || rank[id.kind] > rank[prev.kind]) out.set(id.name, id);
  };
  const goRecvOpenerRe = options.goFlagSetReceivers
    ? buildGoReceiverMultilineOpenerRe(options.goFlagSetReceivers)
    : null;
  let openerCountdown = 0;
  for (const [index, line] of lines.entries()) {
    for (const id of extractIdentifiers(line, options)) record(id);
    if (MULTILINE_ENV_OPENER_RE.test(line)) {
      const call = lines.slice(index, index + 4).join("\n");
      for (const name of extractEnvNamesFromText(call, options.excludeStandardEnv === true)) record({ kind: "env", name });
    }
    if (options.flags === "definitions" && openerCountdown > 0 && !isSubprocessInvocationLine(line)) {
      const cleaned = stripCssCustomProperties(line);
      for (const m of cleaned.matchAll(FLAG_RE)) {
        record({ kind: "flag", name: m[0] });
      }
      const goFlag = /^\s*(?:&[\w.]+\s*,\s*)?"([a-z][a-z0-9-]*)"/.exec(cleaned);
      if (goFlag !== null) record({ kind: "flag", name: `--${goFlag[1]}` });
    }
    if (MULTILINE_FLAG_OPENER_RE.test(line) || (goRecvOpenerRe !== null && goRecvOpenerRe.test(line))) {
      openerCountdown = 2;
    } else if (openerCountdown > 0) {
      openerCountdown -= 1;
    }
  }
  return [...out.values()];
}

const STRING_LITERAL_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.){4,80})\1/g;

export function extractStringLiterals(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(STRING_LITERAL_RE)) {
    const value = m[2]!.trim();
    if (!/[A-Za-z]{2}/.test(value)) continue;
    if (/^[\w./-]+\.[a-z]{1,5}$/i.test(value)) continue;
    if (/^(?:https?:|#|@|\.{0,2}\/)/.test(value)) continue;
    if (/^[a-z][\w-]*$/.test(value) && !value.includes(" ")) continue;
    if (value.includes("${")) continue;
    out.push(value);
  }
  return out;
}

const VERSION_KEYS: readonly { readonly key: string; readonly re: RegExp }[] = [
  { key: "node", re: /"node"\s*:\s*"([^"]+)"/ },
  { key: "bun", re: /"bun"\s*:\s*"([^"]+)"/ },
  { key: "go", re: /^\s*go\s+(\d+\.\d+(?:\.\d+)?)\s*$/ },
  { key: "toolchain", re: /^\s*toolchain\s+go(\d+\.\d+(?:\.\d+)?)/ },
  { key: "python", re: /(?:^\s*requires-python|\bpython_requires)\s*=\s*["']([^"']+)["']/ },
  { key: "rust", re: /^\s*rust-version\s*=\s*"([^"]+)"/ },
  { key: "nvmrc", re: /^\s*v?(\d+(?:\.\d+){0,2})\s*$/ },
  { key: "python-version", re: /^\s*(\d+(?:\.\d+){0,2})\s*$/ },
  { key: "image", re: /^\s*FROM\s+([\w./-]+:[\w.-]+)/i },
];

function isNonProjectTomlSection(section: string | null): boolean {
  return section !== null && section !== "project";
}

function versionLines(file: FileDiff, key: string, kind: "add" | "remove"): string[] {
  const base = file.path.split("/").at(-1) ?? file.path;
  if (!(key === "python" && base === "pyproject.toml")) {
    return kind === "remove" ? removedLines(file) : addedLines(file);
  }
  const out: string[] = [];
  for (const hunk of file.hunks) {
    let section: string | null = null;
    for (const line of hunk.lines) {
      const header = /^\s*\[([^\]]+)\]\s*$/.exec(line.text);
      if (header !== null && (line.kind === "context" || line.kind === kind)) {
        section = header[1]!.trim();
        continue;
      }
      if (line.kind !== kind) continue;
      if (isNonProjectTomlSection(section)) continue;
      out.push(line.text);
    }
  }
  return out;
}

export interface VersionChange {
  readonly file: string;
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly staleNumbers: readonly string[];
}

function versionNumbers(value: string): string[] {
  const out = new Set<string>();
  for (const m of value.matchAll(/\d+(?:\.\d+)*/g)) {
    out.add(m[0]);
    const major = m[0].split(".")[0]!;
    out.add(major);
  }
  return [...out];
}

export function extractVersionChanges(file: FileDiff): VersionChange[] {
  const base = file.path.split("/").at(-1) ?? file.path;
  const candidates = VERSION_KEYS.filter((v) =>
    v.key === "nvmrc" ? base === ".nvmrc" || base === ".node-version" : v.key === "python-version" ? base === ".python-version" : true,
  );
  const changes: VersionChange[] = [];
  for (const { key, re } of candidates) {
    const before = versionLines(file, key, "remove").map((l) => re.exec(l)?.[1]).filter((v): v is string => v !== undefined);
    const after = versionLines(file, key, "add").map((l) => re.exec(l)?.[1]).filter((v): v is string => v !== undefined);
    if (before.length === 0 || after.length === 0) continue;
    const from = before[0]!;
    const to = after[0]!;
    if (from === to) continue;
    const toNumbers = new Set(versionNumbers(to));
    changes.push({
      file: file.path,
      key,
      from,
      to,
      staleNumbers: versionNumbers(from).filter((n) => !toNumbers.has(n)),
    });
  }
  return changes;
}

export interface ValueChange {
  readonly file: string;
  readonly removed: string;
  readonly added: string;
  readonly staleValues: readonly string[];
  readonly identifiers: readonly string[];
}

const VALUE_TOKEN_RE = /(?<![\w.])(\d+(?:\.\d+)*(?:ms|s|m|h|mb|gb|kb)?)(?![\w.])|(["'])([^"'\n]{1,60})\2/gi;

function valueTokens(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(VALUE_TOKEN_RE)) {
    const value = m[1] ?? m[3];
    if (value !== undefined) out.push(value);
  }
  return out;
}

function lineKey(line: string): string {
  return line
    .replace(VALUE_TOKEN_RE, "\u0000")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractValueChanges(file: FileDiff): ValueChange[] {
  const changes: ValueChange[] = [];
  for (const hunk of file.hunks) {
    const removed = hunk.lines.filter((l) => l.kind === "remove");
    const added = hunk.lines.filter((l) => l.kind === "add");
    const usedAdded = new Set<number>();
    for (const r of removed) {
      const key = lineKey(r.text);
      if (!key.includes("\u0000")) continue;
      const matchIndex = added.findIndex((a, i) => !usedAdded.has(i) && lineKey(a.text) === key && a.text !== r.text);
      if (matchIndex === -1) continue;
      usedAdded.add(matchIndex);
      const a = added[matchIndex]!;
      const after = new Set(valueTokens(a.text));
      const staleValues = valueTokens(r.text).filter(
        (v) => !after.has(v) && !/^(?:0|1|true|false|null|none)$/i.test(v),
      );
      if (staleValues.length === 0) continue;
      changes.push({
        file: file.path,
        removed: r.text.trim(),
        added: a.text.trim(),
        staleValues,
        identifiers: extractIdentifiers(r.text).map((i) => i.name),
      });
    }
  }
  return changes;
}

export function removedTokens(files: readonly FileDiff[]): Set<string> {
  const tokenRe = /[A-Za-z_][\w-]{2,}/g;
  const added = new Set<string>();
  const removed = new Set<string>();
  for (const file of files) {
    for (const line of addedLines(file)) for (const m of line.matchAll(tokenRe)) added.add(m[0]);
    for (const line of removedLines(file)) for (const m of line.matchAll(tokenRe)) removed.add(m[0]);
  }
  for (const t of added) removed.delete(t);
  return removed;
}
