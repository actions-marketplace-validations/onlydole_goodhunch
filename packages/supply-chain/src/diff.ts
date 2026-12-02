export type DiffLineKind = "add" | "del" | "ctx";

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface DiffHunk {
  readonly id: string;
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly DiffLine[];
}

export type DiffFileStatus = "added" | "deleted" | "modified" | "renamed";

/** `pr` is the pull request's own diff. `package` is a generated `npm diff` of dependency contents. */
export type DiffSource = "pr" | "package";

export interface DiffFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: DiffFileStatus;
  readonly source: DiffSource;
  readonly binary: boolean;
  readonly modeChanged: boolean;
  /** File mode from `new file mode <mode>`, `new mode <mode>`, or `index <old>..<new> <mode>`, when present. */
  readonly newMode: string | null;
  /** A hunk ended before its header's line counts were satisfied (truncated or corrupted patch). */
  readonly incomplete: boolean;
  /** Blob hashes from the `index <old>..<new>` header, all zeros for a missing side. Full length with `git diff --full-index`. */
  readonly oldBlob: string | null;
  readonly newBlob: string | null;
  readonly hunks: readonly DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

interface MutableFile {
  path: string;
  oldPath: string | null;
  status: DiffFileStatus;
  source: DiffSource;
  binary: boolean;
  modeChanged: boolean;
  newMode: string | null;
  incomplete: boolean;
  oldBlob: string | null;
  newBlob: string | null;
  hunks: DiffHunk[];
}

const C_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", v: "\v" };

/** Decode a Git C-style quoted path (`"a/\303\251.js"`), including octal UTF-8 byte escapes. */
export function unquoteGitPath(raw: string): string {
  if (!(raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      bytes.push(...new TextEncoder().encode(ch));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1))?.[0] ?? "0";
      bytes.push(parseInt(oct, 8));
      i += oct.length;
    } else {
      bytes.push(...new TextEncoder().encode(C_ESCAPES[next] ?? next));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripPrefix(raw: string): string | null {
  const value = unquoteGitPath(raw.replace(/\t.*$/, "").trim());
  if (value === "/dev/null") {
    return null;
  }
  return value.replace(/^[ab]\//, "");
}

function parseGitHeader(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice("diff --git ".length);
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted?.[1] && quoted[2]) {
    return { oldPath: unquoteGitPath(quoted[1]).replace(/^a\//, ""), newPath: unquoteGitPath(quoted[2]).replace(/^b\//, "") };
  }
  const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
  if (!match || match[1] === undefined || match[2] === undefined) {
    return null;
  }
  return { oldPath: match[1], newPath: match[2] };
}

/**
 * Parse a unified diff (git, npm diff, or plain `diff -u`) into files and hunks.
 * Hunk bodies are consumed by line count from the header, so content lines that
 * happen to start with `diff --git` or `+++` cannot be mistaken for file headers.
 */
export function parseUnifiedDiff(input: string, source: DiffSource = "pr"): DiffFile[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  const files: MutableFile[] = [];
  let current: MutableFile | null = null;
  let i = 0;

  const startFile = (path: string, oldPath: string | null): MutableFile => {
    const file: MutableFile = {
      path,
      oldPath,
      status: "modified",
      source,
      binary: false,
      modeChanged: false,
      newMode: null,
      incomplete: false,
      oldBlob: null,
      newBlob: null,
      hunks: [],
    };
    files.push(file);
    return file;
  };

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (line.startsWith("diff --git ")) {
      const header = parseGitHeader(line);
      current = startFile(header?.newPath ?? line.slice(11), header?.oldPath ?? null);
      i += 1;
      continue;
    }

    if (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) {
      const oldPath = stripPrefix(line.slice(4));
      const newPath = stripPrefix((lines[i + 1] ?? "").slice(4));
      if (current === null || current.hunks.length > 0) {
        current = startFile(newPath ?? oldPath ?? "(unknown)", oldPath);
      }
      if (newPath === null) {
        current.status = "deleted";
        current.path = oldPath ?? current.path;
      } else {
        current.path = newPath;
      }
      if (oldPath === null) {
        current.status = "added";
      }
      current.oldPath = oldPath;
      i += 2;
      continue;
    }

    if (current !== null) {
      if (line.startsWith("new file mode")) {
        current.status = "added";
        current.oldPath = null;
        current.newMode = /^new file mode ([0-7]+)$/.exec(line.trim())?.[1] ?? null;
      } else if (line.startsWith("deleted file mode")) {
        current.status = "deleted";
      } else if (line.startsWith("old mode ") || line.startsWith("new mode ")) {
        current.modeChanged = true;
        const parsedMode = /^new mode ([0-7]+)$/.exec(line.trim())?.[1];
        if (parsedMode !== undefined) current.newMode = parsedMode;
      } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
        current.status = "renamed";
        current.oldPath = unquoteGitPath(line.replace(/^(?:rename|copy) from /, ""));
      } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
        current.status = "renamed";
        current.path = unquoteGitPath(line.replace(/^(?:rename|copy) to /, ""));
      } else if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?$/.test(line) && current.hunks.length === 0) {
        const parts = line.slice(6).split(" ");
        const [oldBlob, newBlob] = parts[0]!.split("..");
        current.oldBlob = oldBlob ?? null;
        current.newBlob = newBlob ?? null;
        if (parts[1] !== undefined && current.newMode === null) current.newMode = parts[1];
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        current.binary = true;
      }
    }

    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch && current !== null) {
      const oldStart = Number(hunkMatch[1]);
      const oldLines = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      const newStart = Number(hunkMatch[3]);
      const newLines = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      const body: DiffLine[] = [];
      let oldCursor = oldStart;
      let newCursor = newStart;
      let oldRemaining = oldLines;
      let newRemaining = newLines;
      i += 1;
      while (i < lines.length && (oldRemaining > 0 || newRemaining > 0)) {
        const bodyLine = lines[i] ?? "";
        if (bodyLine.startsWith("\\")) {
          i += 1;
          continue;
        }
        const marker = bodyLine[0];
        const text = bodyLine.slice(1);
        if (marker === "+") {
          body.push({ kind: "add", text, oldLine: null, newLine: newCursor });
          newCursor += 1;
          newRemaining -= 1;
        } else if (marker === "-") {
          body.push({ kind: "del", text, oldLine: oldCursor, newLine: null });
          oldCursor += 1;
          oldRemaining -= 1;
        } else if (marker === " " || bodyLine === "") {
          body.push({ kind: "ctx", text, oldLine: oldCursor, newLine: newCursor });
          oldCursor += 1;
          newCursor += 1;
          oldRemaining -= 1;
          newRemaining -= 1;
        } else {
          break;
        }
        i += 1;
      }
      while (i < lines.length && (lines[i] ?? "").startsWith("\\")) {
        i += 1;
      }
      if (oldRemaining !== 0 || newRemaining !== 0) {
        current.incomplete = true;
      }
      current.hunks.push({
        id: `${current.path}#${current.hunks.length + 1}`,
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: body,
      });
      continue;
    }

    i += 1;
  }

  return files.map((file) => ({
    ...file,
    hunks: file.hunks.map((hunk, index) => ({ ...hunk, id: `${file.path}#${index + 1}` })),
  }));
}

export function hunkPatchText(hunk: DiffHunk): string {
  const marker = { add: "+", del: "-", ctx: " " } as const;
  return [hunk.header, ...hunk.lines.map((l) => `${marker[l.kind]}${l.text}`)].join("\n");
}

export function addedLines(file: DiffFile): DiffLine[] {
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add"));
}

export function removedLines(file: DiffFile): DiffLine[] {
  return file.hunks.flatMap((h) => h.lines.filter((l) => l.kind === "del"));
}
