import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** A read-only view of the repository at the PR head. Paths are repo-relative with `/`. */
export interface RepoSnapshot {
  listFiles(): readonly string[];
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
  readText(path: string): string | undefined;
  readBytes(path: string): Uint8Array | undefined;
  /** Symbolic links the snapshot left out, so callers can report docs it never read. */
  listSymlinks?(): readonly string[];
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", ".next", "target", "vendor", ".venv"]);
/** readText returns undefined for files larger than this, and for files with a NUL byte. */
export const MAX_TEXT_BYTES = 2_000_000;
const SOURCE_OR_DOC_FILE_RE = /\.(?:go|rs|py|md|mdx|sh|bash|zsh|tsx?)$/i;

function isGeneratedRootBuildDir(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && SOURCE_OR_DOC_FILE_RE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      return false;
    }
  }
  return true;
}

export function loadRepoSnapshot(root: string): RepoSnapshot {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Repository root ${root} is not a directory`);
  }
  const files: string[] = [];
  const symlinks: string[] = [];
  const dirs = new Set<string>([""]);
  const walk = (dir: string, depth: number) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (depth === 0 && entry.name === "build" && isGeneratedRootBuildDir(full)) continue;
        dirs.add(relative(root, full).split(sep).join("/"));
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(relative(root, join(dir, entry.name)).split(sep).join("/"));
      } else if (entry.isSymbolicLink()) {
        symlinks.push(relative(root, join(dir, entry.name)).split(sep).join("/"));
      }
    }
  };
  walk(root, 0);
  files.sort();
  symlinks.sort();
  const fileSet = new Set(files);
  const textCache = new Map<string, string | undefined>();

  return {
    listFiles: () => files,
    listSymlinks: () => symlinks,
    exists: (path) => fileSet.has(path) || dirs.has(path.replace(/\/+$/, "")),
    isDirectory: (path) => dirs.has(path.replace(/\/+$/, "")),
    readText(path) {
      if (!fileSet.has(path)) return undefined;
      if (textCache.has(path)) return textCache.get(path);
      const bytes = readFileSync(join(root, path));
      const text = bytes.length > MAX_TEXT_BYTES || bytes.includes(0) ? undefined : bytes.toString("utf8");
      textCache.set(path, text);
      return text;
    },
    readBytes(path) {
      if (!fileSet.has(path)) return undefined;
      return new Uint8Array(readFileSync(join(root, path)));
    },
  };
}

export function snapshotFromRecord(record: Readonly<Record<string, string | Uint8Array>>): RepoSnapshot {
  const files = Object.keys(record).sort();
  const dirs = new Set<string>([""]);
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return {
    listFiles: () => files,
    exists: (path) => path in record || dirs.has(path.replace(/\/+$/, "")),
    isDirectory: (path) => dirs.has(path.replace(/\/+$/, "")),
    readText(path) {
      const value = record[path];
      return typeof value === "string" ? value : undefined;
    },
    readBytes(path) {
      const value = record[path];
      if (value === undefined) return undefined;
      return typeof value === "string" ? new TextEncoder().encode(value) : value;
    },
  };
}

/** Adds symbolic links a caller left out of the snapshot, such as ones a CI bundle dropped. */
export function addSymlinks(repo: RepoSnapshot, paths: readonly string[]): RepoSnapshot {
  if (paths.length === 0) return repo;
  const symlinks = [...new Set([...(repo.listSymlinks?.() ?? []), ...paths])].sort();
  return { ...repo, listSymlinks: () => symlinks };
}

export function isExcluded(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => path === prefix.replace(/\/+$/, "") || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
}

/** Drops excluded paths, symlinks included, from the snapshot. */
export function excludePaths(repo: RepoSnapshot, prefixes: readonly string[]): RepoSnapshot {
  if (prefixes.length === 0) return repo;
  const files = repo.listFiles().filter((f) => !isExcluded(f, prefixes));
  const symlinks = (repo.listSymlinks?.() ?? []).filter((link) => !isExcluded(link, prefixes));
  return {
    listFiles: () => files,
    listSymlinks: () => symlinks,
    exists: (path) => !isExcluded(path, prefixes) && repo.exists(path),
    isDirectory: (path) => !isExcluded(path, prefixes) && repo.isDirectory(path),
    readText: (path) => (isExcluded(path, prefixes) ? undefined : repo.readText(path)),
    readBytes: (path) => (isExcluded(path, prefixes) ? undefined : repo.readBytes(path)),
  };
}
