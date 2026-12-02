import type { FileDiff } from "./diff.ts";
import type { RepoSnapshot } from "./repo.ts";
import type { SurfaceChange } from "./surface.ts";

const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const VALID_LONG_FLAG_RE = /^--[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/;
const TEST_DIR_RE = /^(?:tests?|__tests__|testdata)$/i;
const TEST_BASE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rb|exs?)$|^test_.*\.py$|_spec\.rb$)/i;

function isTestFile(path: string): boolean {
  const parts = path.split("/");
  const base = parts.at(-1) ?? path;
  const dirs = parts.slice(0, -1);
  if (dirs.some((p) => TEST_DIR_RE.test(p))) return true;
  if (dirs.length > 0 && /^specs?$/i.test(dirs[0]!)) return true;
  return TEST_BASE_RE.test(base);
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function normalizePosix(path: string): string | null {
  const parts: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

function packageRootFor(filePath: string, repo: RepoSnapshot): string {
  let dir = dirname(filePath);
  while (true) {
    const manifest = dir === "" ? "package.json" : `${dir}/package.json`;
    if (repo.exists(manifest)) return dir;
    if (dir === "") return "";
    dir = dirname(dir);
  }
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function lineTextAt(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset);
  const end = text.indexOf("\n", offset);
  return text.slice(start === -1 ? 0 : start + 1, end === -1 ? text.length : end).trim();
}

function skipWsAndComments(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readStringLiteral(text: string, pos: number): { value: string; end: number } | null {
  const quote = text[pos];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (i + 1 < text.length) {
        value += text[i + 1]!;
        i += 2;
        continue;
      }
      return null;
    }
    if (quote === "`" && ch === "$" && text[i + 1] === "{") return null;
    if (ch === quote) return { value, end: i + 1 };
    value += ch;
    i += 1;
  }
  return null;
}

function skipStringOrTemplate(text: string, pos: number): number {
  const quote = text[pos];
  if (quote !== '"' && quote !== "'" && quote !== "`") return pos + 1;
  let i = pos + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && text[i + 1] === "{") {
      const closed = findMatchingDelimiter(text, i + 1, "{", "}");
      i = closed === -1 ? text.length : closed + 1;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function findMatchingDelimiter(text: string, openPos: number, open: string, close: string): number {
  if (text[openPos] !== open) return -1;
  let depth = 0;
  let i = openPos;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringOrTemplate(text, i);
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

interface FlagTemplate {
  readonly prefix: string;
  readonly suffix: string;
  readonly varName: string;
  readonly propName: string | null;
}

interface OptionRegistrationLoop {
  readonly loopFile: string;
  readonly collectionExpr: string;
  readonly itemVar: string | null;
  readonly keyVar: string | null;
  readonly valVar: string | null;
  readonly template: FlagTemplate;
  readonly callLine: number;
}

function parseLoopBinding(binding: string): { itemVar: string | null; keyVar: string | null; valVar: string | null } {
  const trimmed = binding.trim();
  const tuple = /^\[\s*([A-Za-z_$][\w$]*)?(?:\s*,\s*([A-Za-z_$][\w$]*))?\s*\]$/.exec(trimmed);
  if (tuple) {
    return { itemVar: null, keyVar: tuple[1] ?? null, valVar: tuple[2] ?? null };
  }
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
    return { itemVar: trimmed, keyVar: null, valVar: null };
  }
  return { itemVar: null, keyVar: null, valVar: null };
}

function extractFirstCallArg(text: string, openParenPos: number): string | null {
  let i = openParenPos + 1;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  const start = i;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringOrTemplate(text, i);
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        return text.slice(start, i).trim();
      }
      parenDepth -= 1;
    } else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "," && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      return text.slice(start, i).trim();
    }
    i += 1;
  }
  return null;
}

function parseFlagTemplate(
  argExpr: string,
  allowedVars: ReadonlySet<string>,
): FlagTemplate | null {
  const trimmed = argExpr.trim();
  const tpl = /^`([^`$]*)\$\{\s*([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\s*\}([^`$]*)`$/.exec(trimmed);
  if (tpl) {
    const varName = tpl[2]!;
    if (!allowedVars.has(varName)) return null;
    const prefix = tpl[1]!;
    const rawSuffix = tpl[4]!;
    const suffix = rawSuffix.split(/\s+/)[0] ?? "";
    if (!prefix.startsWith("--") && prefix !== "") return null;
    return { prefix, suffix, varName, propName: tpl[3] ?? null };
  }
  const concat = /^["'](--[^"']*)["']\s*\+\s*([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?(?:\s*\+\s*["']([^"']*)["'])?$/.exec(trimmed);
  if (concat) {
    const varName = concat[2]!;
    if (!allowedVars.has(varName)) return null;
    const suffix = (concat[4] ?? "").split(/\s+/)[0] ?? "";
    return { prefix: concat[1]!, suffix, varName, propName: concat[3] ?? null };
  }
  const direct = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?$/.exec(trimmed);
  if (direct) {
    const varName = direct[1]!;
    if (!allowedVars.has(varName)) return null;
    return { prefix: "", suffix: "", varName, propName: direct[2] ?? null };
  }
  return null;
}

function maskJsText(text: string, maskStrings: boolean): string {
  const chars = text.split("");
  const blankRange = (start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      const end = nl === -1 ? text.length : nl;
      blankRange(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      blankRange(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipStringOrTemplate(text, i);
      if (maskStrings) blankRange(i, end);
      i = end;
      continue;
    }
    i += 1;
  }
  return chars.join("");
}

function findOptionLoopsInFile(filePath: string, text: string): OptionRegistrationLoop[] {
  const loops: OptionRegistrationLoop[] = [];
  const masked = maskJsText(text, true);

  const scanBody = (
    bodyStart: number,
    bodyEnd: number,
    collectionExpr: string,
    binding: { itemVar: string | null; keyVar: string | null; valVar: string | null },
  ) => {
    const allowed = new Set<string>();
    if (binding.itemVar !== null) allowed.add(binding.itemVar);
    if (binding.keyVar !== null) allowed.add(binding.keyVar);
    if (binding.valVar !== null) allowed.add(binding.valVar);
    if (allowed.size === 0) return;

    const maskedBody = masked.slice(bodyStart, bodyEnd);
    const optRe = /\.(?:option|requiredOption|addOption|flag)\s*\(/g;
    for (const m of maskedBody.matchAll(optRe)) {
      const openParen = bodyStart + m.index! + m[0].length - 1;
      const firstArg = extractFirstCallArg(text, openParen);
      if (firstArg === null) continue;
      const template = parseFlagTemplate(firstArg, allowed);
      if (template === null) continue;
      loops.push({
        loopFile: filePath,
        collectionExpr: collectionExpr.trim(),
        itemVar: binding.itemVar,
        keyVar: binding.keyVar,
        valVar: binding.valVar,
        template,
        callLine: lineNumberAt(text, bodyStart + m.index!),
      });
    }
  };

  const forOfHeadRe = /\bfor\s*\(\s*(?:const|let|var)\s+(\[[^\]]+\]|[A-Za-z_$][\w$]*)\s+of\s+/g;
  for (const m of masked.matchAll(forOfHeadRe)) {
    const openParen = masked.indexOf("(", m.index!);
    const closeParen = openParen !== -1 ? findMatchingDelimiter(text, openParen, "(", ")") : -1;
    if (closeParen === -1) continue;
    const collectionExpr = text.slice(m.index! + m[0].length, closeParen).trim();
    const binding = parseLoopBinding(m[1]!);
    const afterHeader = skipWsAndComments(text, closeParen + 1);
    if (text[afterHeader] === "{") {
      const close = findMatchingDelimiter(text, afterHeader, "{", "}");
      if (close !== -1) scanBody(afterHeader + 1, close, collectionExpr, binding);
    } else {
      const semi = masked.indexOf(";", afterHeader);
      const nl = masked.indexOf("\n", afterHeader);
      const end = semi !== -1 ? semi : nl !== -1 ? nl : text.length;
      scanBody(afterHeader, end, collectionExpr, binding);
    }
  }

  const forEachRe =
    /([A-Za-z_$][\w$.()]*)\s*\.forEach\s*\(\s*(?:(?:async\s*)?\(?\s*(\[[^\]]+\]|[A-Za-z_$][\w$]*)(?:\s*:\s*[^,)=]+)?(?:\s*,[^)]*)?\)?\s*=>|function\s*\(\s*(\[[^\]]+\]|[A-Za-z_$][\w$]*)(?:\s*,[^)]*)?\))/g;
  for (const m of masked.matchAll(forEachRe)) {
    let prev = m.index! - 1;
    while (prev >= 0 && /\s/.test(masked[prev]!)) prev -= 1;
    if (prev >= 0 && (masked[prev] === "." || /[A-Za-z0-9_$)]/.test(masked[prev]!))) continue;
    const collectionExpr = text.slice(m.index!, m.index! + m[1]!.length).trim();
    const binding = parseLoopBinding(m[2] ?? m[3] ?? "");
    const afterArrow = skipWsAndComments(text, m.index! + m[0].length);
    if (text[afterArrow] === "{") {
      const close = findMatchingDelimiter(text, afterArrow, "{", "}");
      if (close !== -1) scanBody(afterArrow + 1, close, collectionExpr, binding);
    } else {
      const forEachOpen = masked.indexOf("(", m.index! + m[1]!.length);
      const close = forEachOpen !== -1 ? findMatchingDelimiter(text, forEachOpen, "(", ")") : -1;
      if (close !== -1) scanBody(afterArrow, close, collectionExpr, binding);
    }
  }

  return loops;
}

function findDeclarationRhsStart(text: string, varName: string): number {
  const masked = maskJsText(text, true);
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(`(?:^|[;\\n])\\s*(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b`, "g");
  for (const m of masked.matchAll(declRe)) {
    let i = m.index! + m[0].length;
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (i < text.length) {
      i = skipWsAndComments(text, i);
      const ch = text[i];
      if (ch === undefined) break;
      if (ch === '"' || ch === "'" || ch === "`") {
        i = skipStringOrTemplate(text, i);
        continue;
      }
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "<") angle += 1;
      else if (ch === ">" && text[i - 1] !== "=") angle = Math.max(0, angle - 1);
      else if (ch === "=" && text[i + 1] !== "=" && text[i + 1] !== ">" && paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
        return skipWsAndComments(text, i + 1);
      } else if (ch === ";" && paren === 0 && brace === 0 && bracket === 0) {
        break;
      }
      i += 1;
    }
  }
  return -1;
}

interface TextFileSource {
  readText(path: string): string | undefined;
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
}

function resolveImportSpecifier(fromFile: string, specifier: string, source: TextFileSource): string | null {
  if (!specifier.startsWith(".")) return null;
  const baseDir = dirname(fromFile);
  const rawJoined = baseDir === "" ? specifier : `${baseDir}/${specifier}`;
  const normalized = normalizePosix(rawJoined);
  if (normalized === null) return null;

  const candidates: string[] = [];
  if (/\.[cm]?js$/i.test(normalized)) {
    const stem = normalized.replace(/\.[cm]?js$/i, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, normalized);
  } else if (JS_TS_EXT_RE.test(normalized)) {
    candidates.push(normalized);
  } else {
    candidates.push(
      `${normalized}.ts`,
      `${normalized}.tsx`,
      `${normalized}.js`,
      `${normalized}.mjs`,
      `${normalized}/index.ts`,
      `${normalized}/index.tsx`,
      `${normalized}/index.js`,
    );
  }
  for (const c of candidates) {
    if (source.exists(c) && !source.isDirectory(c)) return c;
  }
  return null;
}

function findImportedSymbol(
  filePath: string,
  text: string,
  localName: string,
  source: TextFileSource,
): { targetFile: string; importedName: string } | null {
  const commentFree = maskJsText(text, false);
  const importRe = /\bimport\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/g;
  for (const m of commentFree.matchAll(importRe)) {
    const specifiers = m[1]!.split(",");
    for (const raw of specifiers) {
      const cleaned = raw.trim().replace(/^type\s+/, "");
      if (cleaned === "") continue;
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      const orig = asMatch ? asMatch[1]! : cleaned;
      const local = asMatch ? asMatch[2]! : cleaned;
      if (local === localName) {
        const targetFile = resolveImportSpecifier(filePath, m[2]!, source);
        if (targetFile !== null) return { targetFile, importedName: orig };
      }
    }
  }
  return null;
}

type CollectionMode = "direct" | "object-keys" | "object-values" | "object-entries";

interface ResolvedRegistry {
  readonly file: string;
  readonly varName: string;
  readonly literalKind: "object" | "array";
  readonly mode: CollectionMode;
  readonly mappedProp: string | null;
  readonly touchedFiles: readonly string[];
}

function isSafeTsTypeAssertion(asType: string): boolean {
  const trimmed = asType.trim();
  if (trimmed === "") return false;
  if (/\.\s*[A-Za-z_$][\w$]*\s*\(/.test(trimmed)) return false;
  return /^(?:const|(?:readonly\s+)?[A-Za-z_$(][\w$.<>\[\]|&,\s()]*)$/.test(trimmed);
}

function unwrapCollectionExpr(expr: string): { ident: string; mode: CollectionMode; mappedProp: string | null } | null {
  const trimmed = maskJsText(expr, false).trim();
  const objCall = /^Object\.(keys|values|entries)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)(?:\s+as\s+([\s\S]+))?$/.exec(trimmed);
  if (objCall) {
    if (objCall[3] !== undefined && !isSafeTsTypeAssertion(objCall[3])) return null;
    const mode = objCall[1] === "keys" ? "object-keys" : objCall[1] === "values" ? "object-values" : "object-entries";
    return { ident: objCall[2]!, mode, mappedProp: null };
  }
  const mapProp =
    /^([A-Za-z_$][\w$]*)\.map\s*\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*\2\.([A-Za-z_$][\w$]*)\s*\)(?:\s+as\s+([\s\S]+))?$/.exec(
      trimmed,
    );
  if (mapProp) {
    if (mapProp[4] !== undefined && !isSafeTsTypeAssertion(mapProp[4])) return null;
    return { ident: mapProp[1]!, mode: "direct", mappedProp: mapProp[3]! };
  }
  const plain = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([\s\S]+))?$/.exec(trimmed);
  if (plain) {
    if (plain[2] !== undefined && !isSafeTsTypeAssertion(plain[2])) return null;
    return { ident: plain[1]!, mode: "direct", mappedProp: null };
  }
  return null;
}

function readRhsStatement(text: string, rhsPos: number): string {
  const limit = Math.min(text.length, rhsPos + 600);
  let i = rhsPos;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (i < limit) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? limit : nl;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? limit : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringOrTemplate(text, i);
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === ";" && paren === 0 && brace === 0 && bracket === 0) {
      break;
    } else if (ch === "\n" && paren === 0 && brace === 0 && bracket === 0) {
      const next = skipWsAndComments(text, i + 1);
      const nextCh = text[next];
      const continues =
        nextCh === "." ||
        nextCh === "[" ||
        nextCh === "(" ||
        (nextCh === "?" && text[next + 1] === ".") ||
        /^as\b/.test(text.slice(next, next + 4));
      if (!continues) break;
    }
    i += 1;
  }
  return text.slice(rhsPos, i).trim();
}

function resolveRegistrySource(
  startFile: string,
  collectionExpr: string,
  source: TextFileSource,
): ResolvedRegistry | null {
  const initial = unwrapCollectionExpr(collectionExpr);
  if (initial === null) return null;
  let currentFile = startFile;
  let currentVar = initial.ident;
  let mode: CollectionMode = initial.mode;
  let mappedProp: string | null = initial.mappedProp;
  const touchedFiles: string[] = [startFile];

  for (let hop = 0; hop < 6; hop++) {
    const text = source.readText(currentFile);
    if (text === undefined) return null;

    const rhsPos = findDeclarationRhsStart(text, currentVar);
    if (rhsPos !== -1) {
      const ch = text[rhsPos];
      if (ch === "{") {
        return { file: currentFile, varName: currentVar, literalKind: "object", mode, mappedProp, touchedFiles };
      }
      if (ch === "[") {
        return { file: currentFile, varName: currentVar, literalKind: "array", mode, mappedProp, touchedFiles };
      }
      const fullStmt = readRhsStatement(text, rhsPos);
      const next = unwrapCollectionExpr(fullStmt);
      if (next !== null) {
        if (next.mode !== "direct") {
          if (mode !== "direct") return null;
          mode = next.mode;
        }
        if (next.mappedProp !== null) {
          if (mappedProp !== null) return null;
          mappedProp = next.mappedProp;
        }
        if (next.ident === currentVar) return null;
        currentVar = next.ident;
        continue;
      }
      return null;
    }

    const imported = findImportedSymbol(currentFile, text, currentVar, source);
    if (imported === null) return null;
    currentFile = imported.targetFile;
    currentVar = imported.importedName;
    if (!touchedFiles.includes(currentFile)) touchedFiles.push(currentFile);
  }
  return null;
}

interface RegistryEntry {
  readonly key: string | null;
  readonly scalarValue: string | null;
  readonly props: ReadonlyMap<string, string>;
  readonly rawLine: string;
}

function isStandaloneLiteralEnd(text: string, pos: number, limit: number): boolean {
  const next = skipWsAndComments(text, pos);
  if (next >= limit) return true;
  const ch = text[next];
  if (ch === "," || ch === "}" || ch === "]") return true;
  return /^as\b/.test(text.slice(next, limit));
}

function parseTopLevelObjectStringProps(text: string, openBrace: number, closeBrace: number): Map<string, string> {
  const props = new Map<string, string>();
  let i = openBrace + 1;
  while (i < closeBrace) {
    i = skipWsAndComments(text, i);
    if (i >= closeBrace) break;
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    let propName: string | null = null;
    const strKey = readStringLiteral(text, i);
    if (strKey !== null) {
      propName = strKey.value;
      i = strKey.end;
    } else {
      const idMatch = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, closeBrace));
      if (idMatch) {
        propName = idMatch[0]!;
        i += idMatch[0]!.length;
      }
    }
    if (propName !== null) {
      i = skipWsAndComments(text, i);
      if (text[i] === ":") {
        i = skipWsAndComments(text, i + 1);
        const valStr = readStringLiteral(text, i);
        if (valStr !== null && isStandaloneLiteralEnd(text, valStr.end, closeBrace)) {
          props.set(propName, valStr.value);
          i = valStr.end;
        }
      }
    }
    let depth = 0;
    while (i < closeBrace) {
      const ch = text[i]!;
      if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        i = skipWsAndComments(text, i);
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        i = skipStringOrTemplate(text, i);
        continue;
      }
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return props;
}

function parseObjectLiteralEntries(text: string, openBrace: number, closeBrace: number): RegistryEntry[] {
  const entries: RegistryEntry[] = [];
  let i = openBrace + 1;
  while (i < closeBrace) {
    i = skipWsAndComments(text, i);
    if (i >= closeBrace) break;
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    const entryStart = i;
    let key: string | null = null;
    const strKey = readStringLiteral(text, i);
    if (strKey !== null) {
      key = strKey.value;
      i = strKey.end;
    } else {
      const idMatch = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, closeBrace));
      if (idMatch) {
        key = idMatch[0]!;
        i += idMatch[0]!.length;
      }
    }
    if (key !== null) {
      i = skipWsAndComments(text, i);
      if (text[i] === ":") {
        const valStart = skipWsAndComments(text, i + 1);
        let props = new Map<string, string>();
        let scalarValue: string | null = null;
        if (text[valStart] === "{") {
          const valClose = findMatchingDelimiter(text, valStart, "{", "}");
          if (valClose !== -1 && valClose < closeBrace) {
            props = parseTopLevelObjectStringProps(text, valStart, valClose);
          }
        } else {
          const valStr = readStringLiteral(text, valStart);
          if (valStr !== null && isStandaloneLiteralEnd(text, valStr.end, closeBrace)) {
            scalarValue = valStr.value;
          }
        }
        entries.push({ key, scalarValue, props, rawLine: lineTextAt(text, entryStart) });
        i = valStart;
      }
    }
    let depth = 0;
    while (i < closeBrace) {
      const ch = text[i]!;
      if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        i = skipWsAndComments(text, i);
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        i = skipStringOrTemplate(text, i);
        continue;
      }
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return entries;
}

function parseArrayLiteralEntries(text: string, openBracket: number, closeBracket: number): RegistryEntry[] {
  const entries: RegistryEntry[] = [];
  let i = openBracket + 1;
  while (i < closeBracket) {
    i = skipWsAndComments(text, i);
    if (i >= closeBracket) break;
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    const elemStart = i;
    const strElem = readStringLiteral(text, i);
    if (strElem !== null && isStandaloneLiteralEnd(text, strElem.end, closeBracket)) {
      entries.push({ key: null, scalarValue: strElem.value, props: new Map(), rawLine: lineTextAt(text, elemStart) });
      i = strElem.end;
    } else if (text[i] === "{") {
      const elemClose = findMatchingDelimiter(text, i, "{", "}");
      if (elemClose !== -1 && elemClose < closeBracket) {
        const props = parseTopLevelObjectStringProps(text, i, elemClose);
        entries.push({ key: null, scalarValue: null, props, rawLine: lineTextAt(text, elemStart) });
        i = elemClose + 1;
      }
    }
    let depth = 0;
    while (i < closeBracket) {
      const ch = text[i]!;
      if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        i = skipWsAndComments(text, i);
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        i = skipStringOrTemplate(text, i);
        continue;
      }
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return entries;
}

function extractLiteralEntries(text: string | null | undefined, varName: string, kind: "object" | "array"): RegistryEntry[] {
  if (text === null || text === undefined) return [];
  const rhsStart = findDeclarationRhsStart(text, varName);
  if (rhsStart === -1) return [];
  if (kind === "object" && text[rhsStart] === "{") {
    const close = findMatchingDelimiter(text, rhsStart, "{", "}");
    return close === -1 ? [] : parseObjectLiteralEntries(text, rhsStart, close);
  }
  if (kind === "array" && text[rhsStart] === "[") {
    const close = findMatchingDelimiter(text, rhsStart, "[", "]");
    return close === -1 ? [] : parseArrayLiteralEntries(text, rhsStart, close);
  }
  return [];
}

interface DerivedFlag {
  readonly flag: string;
  readonly rawLine: string;
  readonly description: string | null;
}

function resolveEntryOperand(
  entry: RegistryEntry,
  loop: OptionRegistrationLoop,
  registry: ResolvedRegistry,
): string | null {
  const tpl = loop.template;

  if (registry.mappedProp !== null) {
    if (tpl.propName !== null) return null;
    if (loop.itemVar !== null && tpl.varName === loop.itemVar) {
      return entry.props.get(registry.mappedProp) ?? null;
    }
    return null;
  }

  if (registry.literalKind === "array") {
    if (registry.mode === "direct" || registry.mode === "object-values") {
      if (loop.itemVar === null || tpl.varName !== loop.itemVar) return null;
      return tpl.propName !== null ? (entry.props.get(tpl.propName) ?? null) : entry.scalarValue;
    }
    if (registry.mode === "object-entries") {
      if (loop.valVar !== null && tpl.varName === loop.valVar) {
        return tpl.propName !== null ? (entry.props.get(tpl.propName) ?? null) : entry.scalarValue;
      }
      return null;
    }
    return null;
  }

  if (registry.mode === "object-keys") {
    if (loop.itemVar !== null && tpl.varName === loop.itemVar && tpl.propName === null) {
      return entry.key;
    }
    return null;
  }
  if (registry.mode === "object-values") {
    if (loop.itemVar === null || tpl.varName !== loop.itemVar) return null;
    return tpl.propName !== null ? (entry.props.get(tpl.propName) ?? null) : entry.scalarValue;
  }
  if (registry.mode === "object-entries") {
    if (loop.keyVar !== null && tpl.varName === loop.keyVar && tpl.propName === null) {
      return entry.key;
    }
    if (loop.valVar !== null && tpl.varName === loop.valVar) {
      return tpl.propName !== null ? (entry.props.get(tpl.propName) ?? null) : entry.scalarValue;
    }
    return null;
  }
  return null;
}

function deriveFlagsFromEntries(
  entries: readonly RegistryEntry[],
  loop: OptionRegistrationLoop,
  registry: ResolvedRegistry,
): Map<string, DerivedFlag> {
  const out = new Map<string, DerivedFlag>();
  const tpl = loop.template;
  for (const entry of entries) {
    const rawValue = resolveEntryOperand(entry, loop, registry);
    if (rawValue === null || rawValue === "") continue;
    const candidate = `${tpl.prefix}${rawValue}${tpl.suffix}`;
    if (!VALID_LONG_FLAG_RE.test(candidate)) continue;
    const description =
      entry.props.get("description") ??
      entry.props.get("displayName") ??
      entry.props.get("label") ??
      null;
    out.set(candidate, { flag: candidate, rawLine: entry.rawLine, description });
  }
  return out;
}

export interface RegistryFlagInput {
  readonly codeDiffs: readonly FileDiff[];
  readonly repo: RepoSnapshot;
  readonly beforeTextByPath: ReadonlyMap<string, string | null>;
  readonly resolveCommandAtLine: (filePath: string, fileText: string, line: number) => string | null;
  readonly staticCommandFlags: (filePath: string, command: string | null) => readonly string[];
  readonly goneNames: ReadonlySet<string>;
}

export function extractRegistryFlagChanges(input: RegistryFlagInput): SurfaceChange[] {
  const { codeDiffs, repo, beforeTextByPath, resolveCommandAtLine, staticCommandFlags, goneNames } = input;
  const changedJsTs = codeDiffs.filter((f) => JS_TS_EXT_RE.test(f.path));
  if (changedJsTs.length === 0) return [];

  const changedPathSet = new Set(changedJsTs.map((f) => f.path));
  const addedPathSet = new Set(changedJsTs.filter((f) => f.status === "added").map((f) => f.path));
  const affectedPkgRoots = new Set(changedJsTs.map((f) => packageRootFor(f.path, repo)));

  const candidateLoopFiles = new Set<string>();
  for (const path of repo.listFiles()) {
    if (!JS_TS_EXT_RE.test(path) || isTestFile(path)) continue;
    if (affectedPkgRoots.has(packageRootFor(path, repo))) candidateLoopFiles.add(path);
  }
  for (const f of changedJsTs) {
    if (!isTestFile(f.path)) candidateLoopFiles.add(f.path);
  }

  const afterSource: TextFileSource = {
    readText: (p) => repo.readText(p),
    exists: (p) => repo.exists(p),
    isDirectory: (p) => repo.isDirectory(p),
  };

  const beforeSource: TextFileSource = {
    readText: (p) => {
      if (beforeTextByPath.has(p)) {
        const before = beforeTextByPath.get(p);
        return before === null ? undefined : before;
      }
      return repo.readText(p);
    },
    exists: (p) => {
      if (addedPathSet.has(p)) return false;
      if (beforeTextByPath.has(p)) return beforeTextByPath.get(p) !== null;
      return repo.exists(p);
    },
    isDirectory: (p) => repo.isDirectory(p),
  };

  const changes: SurfaceChange[] = [];
  const emittedKeys = new Set<string>();

  for (const loopFile of candidateLoopFiles) {
    if (changedPathSet.has(loopFile) && beforeTextByPath.get(loopFile) === null) continue;

    const afterLoopText = afterSource.readText(loopFile);
    const beforeLoopText = beforeSource.readText(loopFile);
    const hasOpt = (t: string | undefined) =>
      t !== undefined && /\.(?:option|requiredOption|addOption|flag)\s*\(/.test(t);
    if (!hasOpt(afterLoopText) && !hasOpt(beforeLoopText)) continue;

    const beforeLoops = beforeLoopText !== undefined ? findOptionLoopsInFile(loopFile, beforeLoopText) : [];
    const afterLoops = afterLoopText !== undefined ? findOptionLoopsInFile(loopFile, afterLoopText) : [];
    if (beforeLoops.length === 0 && afterLoops.length === 0) continue;

    const touchedFiles = new Set<string>([loopFile]);
    const collectSide = (
      loops: readonly OptionRegistrationLoop[],
      loopText: string | undefined,
      source: TextFileSource,
    ): Map<string, { command: string | null; flags: Map<string, DerivedFlag> }> => {
      const byCmd = new Map<string, { command: string | null; flags: Map<string, DerivedFlag> }>();
      if (loopText === undefined) return byCmd;
      for (const loop of loops) {
        const registry = resolveRegistrySource(loopFile, loop.collectionExpr, source);
        if (registry === null) continue;
        for (const f of registry.touchedFiles) touchedFiles.add(f);
        const regText = source.readText(registry.file);
        const entries = extractLiteralEntries(regText, registry.varName, registry.literalKind);
        const flags = deriveFlagsFromEntries(entries, loop, registry);
        if (flags.size === 0) continue;
        const command = resolveCommandAtLine(loopFile, loopText, loop.callLine);
        const cmdKey = command ?? "";
        const bucket = byCmd.get(cmdKey) ?? { command, flags: new Map<string, DerivedFlag>() };
        for (const [k, v] of flags) bucket.flags.set(k, v);
        byCmd.set(cmdKey, bucket);
      }
      return byCmd;
    };

    const beforeByCmd = collectSide(beforeLoops, beforeLoopText, beforeSource);
    const afterByCmd = collectSide(afterLoops, afterLoopText, afterSource);

    const anyTouchedChanged = [...touchedFiles].some((f) => changedPathSet.has(f));
    if (!anyTouchedChanged) continue;
    const anyBeforeUnreconstructible = [...touchedFiles].some(
      (f) => changedPathSet.has(f) && beforeTextByPath.get(f) === null,
    );
    if (anyBeforeUnreconstructible) continue;

    const allCmdKeys = new Set([...beforeByCmd.keys(), ...afterByCmd.keys()]);
    for (const cmdKey of allCmdKeys) {
      const beforeEntry = beforeByCmd.get(cmdKey);
      const afterEntry = afterByCmd.get(cmdKey);
      const command = afterEntry?.command ?? beforeEntry?.command ?? null;
      const beforeFlags = beforeEntry?.flags ?? new Map<string, DerivedFlag>();
      const afterFlags = afterEntry?.flags ?? new Map<string, DerivedFlag>();

      const removed = [...beforeFlags.values()].filter((f) => !afterFlags.has(f.flag));
      const added = [...afterFlags.values()].filter((f) => !beforeFlags.has(f.flag));
      if (removed.length === 0 && added.length === 0) continue;

      if (removed.length === 1 && added.length === 1) {
        const oldF = removed[0]!;
        const newF = added[0]!;
        const dedupeKey = `rename::${command ?? ""}::${oldF.flag}::${newF.flag}`;
        if (emittedKeys.has(dedupeKey)) continue;
        emittedKeys.add(dedupeKey);
        changes.push({
          kind: "flag_renamed",
          file: loopFile,
          command,
          old_flag: oldF.flag,
          new_flag: newF.flag,
          removed_line: oldF.rawLine,
          added_line: newF.rawLine,
        });
        continue;
      }

      for (const r of removed) {
        const dedupeKey = `remove::${command ?? ""}::${r.flag}`;
        if (emittedKeys.has(dedupeKey)) continue;
        emittedKeys.add(dedupeKey);
        changes.push({
          kind: "flag_removed",
          file: loopFile,
          command,
          old_flag: r.flag,
          gone_at_head: goneNames.has(r.flag),
          removed_line: r.rawLine,
        });
      }

      if (added.length > 0) {
        const addedSet = new Set(added.map((a) => a.flag));
        const siblingSet = new Set<string>();
        for (const f of afterFlags.keys()) {
          if (!addedSet.has(f)) siblingSet.add(f);
        }
        for (const f of staticCommandFlags(loopFile, command)) {
          if (!addedSet.has(f)) siblingSet.add(f);
        }
        const siblings = [...siblingSet].sort();

        for (const a of added) {
          const dedupeKey = `add::${command ?? ""}::${a.flag}`;
          if (emittedKeys.has(dedupeKey)) continue;
          emittedKeys.add(dedupeKey);
          changes.push({
            kind: "flag_added",
            file: loopFile,
            command,
            new_flag: a.flag,
            description: a.description,
            default_value: null,
            siblings,
            added_line: a.rawLine,
          });
        }
      }
    }
  }

  return changes;
}
