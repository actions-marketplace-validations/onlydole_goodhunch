export type TokenizeResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

export type CommentLanguage = "js" | "jsx" | "python" | "shell" | "ruby" | "perl";

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "of",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
  "extends",
]);

const CONDITION_KEYWORDS = new Set(["if", "while", "for", "with"]);

function followsMemberDot(out: readonly string[]): boolean {
  let k = out.length - 1;
  while (k >= 0 && out[k]!.trim() === "") k -= 1;
  if (k < 0) return false;
  const chunk = out[k]!;
  if (chunk !== ".") return false;
  return !(out[k - 1] === "." && out[k - 2] === ".");
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$" || ch.charCodeAt(0) >= 0x80;
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isJsLineTerminator(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === "\f" ||
    ch === "\v" ||
    ch === "\ufeff" ||
    ch === "\u2028" ||
    ch === "\u2029"
  );
}

export function stripJsComments(source: string, isJsx = false): TokenizeResult {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  const templateBraceDepths: number[] = [];
  const parenIsCondition: boolean[] = [];

  let regexAllowed = true;
  let lastWord: string | null = null;
  let prevWasUrlSchemeColon = false;

  if (len >= 2 && source[0] === "#" && source[1] === "!") {
    while (i < len && !isJsLineTerminator(source[i]!)) {
      out.push(" ");
      i += 1;
    }
  }

  const scanTemplateChunk = (): TokenizeResult | null => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        if (i + 1 >= len) return { ok: false, reason: "unterminated escape in template literal" };
        if (source[i + 1] === "\r" && source[i + 2] === "\n") {
          out.push(ch, "\r", "\n");
          i += 3;
          continue;
        }
        out.push(ch, source[i + 1]!);
        i += 2;
        continue;
      }
      if (ch === "`") {
        out.push(ch);
        i += 1;
        regexAllowed = false;
        lastWord = null;
        return null;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out.push("${");
        i += 2;
        templateBraceDepths.push(1);
        regexAllowed = true;
        lastWord = null;
        return null;
      }
      out.push(ch);
      i += 1;
    }
    return { ok: false, reason: "unterminated template literal" };
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (isWhitespace(ch)) {
      out.push(ch);
      i += 1;
      prevWasUrlSchemeColon = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      if (prevWasUrlSchemeColon) {
        let end = i;
        while (end < len && !isJsLineTerminator(source[end]!)) end += 1;
        const rest = source.slice(i, end);
        if (!rest.includes("/*") && !rest.includes("*/") && !/['"`]/.test(rest)) {
          out.push(rest);
          i = end;
          prevWasUrlSchemeColon = false;
          regexAllowed = false;
          lastWord = null;
          continue;
        }
      }
      prevWasUrlSchemeColon = false;
      out.push("  ");
      i += 2;
      while (i < len && !isJsLineTerminator(source[i]!)) {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    prevWasUrlSchemeColon = false;

    if (isJsx && ch === "<" && next === "/") {
      out.push("</");
      i += 2;
      regexAllowed = false;
      lastWord = null;
      continue;
    }

    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "*" && i + 1 < len && source[i + 1] === "/") {
          out.push("  ");
          i += 2;
          closed = true;
          break;
        }
        out.push(isJsLineTerminator(c) ? c : " ");
        i += 1;
      }
      if (!closed) return { ok: false, reason: "unterminated block comment" };
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          if (i + 1 >= len) return { ok: false, reason: "unterminated escape in string literal" };
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            out.push(c, "\r", "\n");
            i += 3;
            continue;
          }
          out.push(c, source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") {
          return { ok: false, reason: "unterminated string literal before newline" };
        }
        out.push(c);
        i += 1;
        if (c === quote) {
          closed = true;
          break;
        }
      }
      if (!closed) return { ok: false, reason: "unterminated string literal" };
      regexAllowed = false;
      lastWord = null;
      continue;
    }

    if (ch === "`") {
      out.push(ch);
      i += 1;
      const err = scanTemplateChunk();
      if (err !== null) return err;
      continue;
    }

    if (ch === "/") {
      if (regexAllowed) {
        out.push(ch);
        i += 1;
        let inClass = false;
        let closed = false;
        while (i < len) {
          const c = source[i]!;
          if (c === "\\") {
            if (i + 1 >= len) return { ok: false, reason: "unterminated escape in regex literal" };
            const esc = source[i + 1]!;
            if (isJsLineTerminator(esc)) return { ok: false, reason: "unterminated regex literal" };
            out.push(c, esc);
            i += 2;
            continue;
          }
          if (isJsLineTerminator(c)) {
            return { ok: false, reason: "unterminated regex literal" };
          }
          if (c === "[" && !inClass) {
            inClass = true;
            out.push(c);
            i += 1;
            continue;
          }
          if (c === "]" && inClass) {
            inClass = false;
            out.push(c);
            i += 1;
            continue;
          }
          out.push(c);
          i += 1;
          if (c === "/" && !inClass) {
            closed = true;
            break;
          }
        }
        if (!closed) return { ok: false, reason: "unterminated regex literal" };
        while (i < len && isIdentPart(source[i]!)) {
          out.push(source[i]!);
          i += 1;
        }
        regexAllowed = false;
        lastWord = null;
        continue;
      }
      out.push(ch);
      i += 1;
      if (i < len && source[i] === "=") {
        out.push("=");
        i += 1;
      }
      regexAllowed = true;
      lastWord = null;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i]!)) i += 1;
      const word = source.slice(start, i);
      const isProperty = followsMemberDot(out);
      out.push(word);
      regexAllowed = !isProperty && REGEX_PRECEDING_KEYWORDS.has(word);
      lastWord = word;
      continue;
    }

    if (isDigit(ch) || (ch === "." && isDigit(next))) {
      const start = i;
      const radix = ch === "0" && /[xXoObB]/.test(next ?? "");
      if (radix) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(source[i]!)) i += 1;
      } else {
        while (i < len && /[0-9_]/.test(source[i]!)) i += 1;
        // A legacy octal literal such as `07` takes no fraction, so `07.in` is member access.
        const legacyOctal = /^0[0-7]+$/.test(source.slice(start, i));
        if (!legacyOctal && source[i] === ".") {
          i += 1;
          while (i < len && /[0-9_]/.test(source[i]!)) i += 1;
        }
        if (!legacyOctal && /[eE]/.test(source[i] ?? "") && /[0-9]/.test(source[i + 1] === "+" || source[i + 1] === "-" ? (source[i + 2] ?? "") : (source[i + 1] ?? ""))) {
          i += source[i + 1] === "+" || source[i + 1] === "-" ? 2 : 1;
          while (i < len && /[0-9_]/.test(source[i]!)) i += 1;
        }
      }
      if (source[i] === "n") i += 1;
      out.push(source.slice(start, i));
      regexAllowed = false;
      lastWord = null;
      continue;
    }

    if (ch === "{") {
      out.push(ch);
      i += 1;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] = templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      regexAllowed = true;
      lastWord = null;
      continue;
    }

    if (ch === "}") {
      out.push(ch);
      i += 1;
      if (templateBraceDepths.length > 0) {
        const nextDepth = templateBraceDepths[templateBraceDepths.length - 1]! - 1;
        if (nextDepth === 0) {
          templateBraceDepths.pop();
          const err = scanTemplateChunk();
          if (err !== null) return err;
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = nextDepth;
      }
      regexAllowed = true;
      lastWord = null;
      continue;
    }

    if (ch === "(") {
      out.push(ch);
      i += 1;
      parenIsCondition.push(lastWord !== null && CONDITION_KEYWORDS.has(lastWord));
      regexAllowed = true;
      lastWord = null;
      continue;
    }

    if (ch === ")") {
      out.push(ch);
      i += 1;
      const wasCond = parenIsCondition.pop() ?? false;
      regexAllowed = wasCond;
      lastWord = null;
      continue;
    }

    if (ch === "]") {
      out.push(ch);
      i += 1;
      regexAllowed = false;
      lastWord = null;
      continue;
    }

    if (ch === "[" || ch === "," || ch === ";" || ch === ":" || ch === "?" || ch === "=" || ch === "!" || ch === "~") {
      if (ch === ":" && (lastWord === "http" || lastWord === "https")) {
        prevWasUrlSchemeColon = true;
      }
      out.push(ch);
      i += 1;
      regexAllowed = true;
      lastWord = null;
      continue;
    }

    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out.push(ch, next);
      i += 2;
      // Could be postfix (`a++ / 2`) or prefix (`++x`), keep current regexAllowed conservative:
      // if regexAllowed was false (postfix), `/` is division; if true (prefix), `/` shouldn't follow.
      lastWord = null;
      continue;
    }

    out.push(ch);
    i += 1;
    regexAllowed = true;
    lastWord = null;
  }

  if (templateBraceDepths.length > 0) {
    return { ok: false, reason: "unterminated template expression" };
  }
  return { ok: true, text: out.join("") };
}

const PY_STRING_PREFIXES = new Set(["r", "u", "b", "f", "rb", "br", "rf", "fr"]);

function isAsciiIdentPart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_";
}

export function stripPythonComments(source: string): TokenizeResult {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;

    if (isAsciiIdentPart(ch) && (i === 0 || !isAsciiIdentPart(source[i - 1]!))) {
      let end = i + 1;
      while (end < len && isAsciiIdentPart(source[end]!)) end += 1;
      const word = source.slice(i, end);
      const next = end < len ? source[end] : "";
      if ((next === "'" || next === '"') && PY_STRING_PREFIXES.has(word.toLowerCase())) {
        if (word.toLowerCase().includes("f")) {
          return { ok: false, reason: "python f-string" };
        }
        out.push(word);
        i = end;
        continue;
      }
      out.push(word);
      i = end;
      continue;
    }

    if ((ch === "'" || ch === '"') && source[i + 1] === ch && source[i + 2] === ch) {
      const triple = ch.repeat(3);
      out.push(triple);
      i += 3;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          if (i + 1 >= len) return { ok: false, reason: "unterminated escape in triple-quoted string" };
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            out.push(c, "\r", "\n");
            i += 3;
            continue;
          }
          out.push(c, source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === ch && source[i + 1] === ch && source[i + 2] === ch) {
          out.push(triple);
          i += 3;
          closed = true;
          break;
        }
        out.push(c);
        i += 1;
      }
      if (!closed) return { ok: false, reason: "unterminated triple-quoted string" };
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          if (i + 1 >= len) return { ok: false, reason: "unterminated escape in string" };
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            out.push(c, "\r", "\n");
            i += 3;
            continue;
          }
          out.push(c, source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") {
          return { ok: false, reason: "unterminated string literal before newline" };
        }
        out.push(c);
        i += 1;
        if (c === quote) {
          closed = true;
          break;
        }
      }
      if (!closed) return { ok: false, reason: "unterminated string literal" };
      continue;
    }

    if (ch === "#") {
      while (i < len && source[i] !== "\n" && source[i] !== "\r") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return { ok: true, text: out.join("") };
}

export function stripShellComments(source: string): TokenizeResult {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let atWordStart = true;

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      out.push(ch);
      i += 1;
      atWordStart = true;
      continue;
    }

    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
      out.push(ch);
      i += 1;
      atWordStart = true;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= len) return { ok: false, reason: "unterminated escape in shell" };
      if (next === "\n") {
        out.push("\\\n");
        i += 2;
        continue;
      }
      if (next === "\r" && source[i + 2] === "\n") {
        out.push("\\\r\n");
        i += 3;
        continue;
      }
      out.push(ch, next);
      i += 2;
      atWordStart = false;
      continue;
    }

    if (ch === "<" && next === "<" && source[i + 2] !== "<") {
      return { ok: false, reason: "heredoc in shell" };
    }

    if (ch === "`") {
      return { ok: false, reason: "backtick command substitution in shell" };
    }

    if (ch === "$") {
      if (next === "(") {
        return { ok: false, reason: "command or arithmetic substitution in shell" };
      }
      if (next === "'") {
        out.push("$'");
        i += 2;
        let closed = false;
        while (i < len) {
          const c = source[i]!;
          if (c === "\\") {
            if (i + 1 >= len) return { ok: false, reason: "unterminated escape in ANSI-C shell string" };
            out.push(c, source[i + 1]!);
            i += 2;
            continue;
          }
          out.push(c);
          i += 1;
          if (c === "'") {
            closed = true;
            break;
          }
        }
        if (!closed) return { ok: false, reason: "unterminated ANSI-C shell string" };
        atWordStart = false;
        continue;
      }
      if (next === "{") {
        out.push("${");
        i += 2;
        let closed = false;
        while (i < len) {
          const c = source[i]!;
          if (c === "}") {
            out.push(c);
            i += 1;
            closed = true;
            break;
          }
          if (c === "'" || c === '"' || c === "`" || c === "$" || c === "{" || c === "\\" || c === "\n" || c === "\r") {
            return { ok: false, reason: "complex parameter expansion in shell" };
          }
          out.push(c);
          i += 1;
        }
        if (!closed) return { ok: false, reason: "unterminated parameter expansion in shell" };
        atWordStart = false;
        continue;
      }
      if (next === '"' || next === "#") {
        if (next === '"') {
          return { ok: false, reason: "locale-quoted string in shell" };
        }
        out.push("$#");
        i += 2;
        atWordStart = false;
        continue;
      }
      out.push(ch);
      i += 1;
      atWordStart = false;
      continue;
    }

    if (ch === "'") {
      out.push(ch);
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        out.push(c);
        i += 1;
        if (c === "'") {
          closed = true;
          break;
        }
      }
      if (!closed) return { ok: false, reason: "unterminated single-quoted shell string" };
      atWordStart = false;
      continue;
    }

    if (ch === '"') {
      out.push(ch);
      i += 1;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\") {
          if (i + 1 >= len) return { ok: false, reason: "unterminated escape in double-quoted shell string" };
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            out.push(c, "\r", "\n");
            i += 3;
            continue;
          }
          out.push(c, source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === "`" || (c === "$" && source[i + 1] === "(")) {
          return { ok: false, reason: "command substitution inside double-quoted shell string" };
        }
        out.push(c);
        i += 1;
        if (c === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) return { ok: false, reason: "unterminated double-quoted shell string" };
      atWordStart = false;
      continue;
    }

    if (ch === "#" && atWordStart) {
      while (i < len && source[i] !== "\n" && source[i] !== "\r") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
    atWordStart = false;
  }

  return { ok: true, text: out.join("") };
}

export function stripComments(source: string, language: CommentLanguage): TokenizeResult {
  if (language === "js") return stripJsComments(source, false);
  if (language === "jsx") return stripJsComments(source, true);
  if (language === "python") return stripPythonComments(source);
  if (language === "shell") return stripShellComments(source);
  if (!source.includes("#")) return { ok: true, text: source };
  return { ok: false, reason: `${language} comment lexing is unsupported` };
}

export function stripHashComments(source: string, isPython: boolean): TokenizeResult {
  return isPython ? stripPythonComments(source) : stripShellComments(source);
}
