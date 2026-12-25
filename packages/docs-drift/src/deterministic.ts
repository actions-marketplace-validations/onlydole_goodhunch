import {
  addedLines,
  extractCliOptionSpellingsFromLines,
  extractGoFlagsFromText,
  extractIdentifiersFromLines,
  extractStringLiterals,
  extractValueChanges,
  extractVersionChanges,
  flagMode,
  isSingleLetterFlag,
  isStandardEnvVar,
  lineMentionsShortFlagForCli,
  parseUnifiedDiff,
  precedingShellContinuationCommand,
  removedLines,
  removedTokens,
  type FileDiff,
  type GoPackageContext,
  type Identifier,
  type IdentifierKind,
  type ValueChange,
  type VersionChange,
} from "./diff.ts";
import { DEFAULT_MAX_HTML_DOCS, extractHtmlText, htmlFloodReason, isHtmlDocPath, type HtmlSkipReason } from "./html.ts";
import { sha256Hex } from "./image-diff.ts";
import {
  codeText,
  detectSiteRoots,
  extractDocLinks,
  findMentions,
  isDocPath,
  isExternalTarget,
  resolveRepoTarget,
  targetCandidatePaths,
} from "./markdown.ts";
import type { RepoSnapshot } from "./repo.ts";
import {
  cliScopeForFile,
  collectGoPackageContext,
  extractSurfaceChanges,
  flagDocTokens,
  matchFactsToDoc,
  reconstructBeforeText,
  type MatchedFactCheck,
  type SurfaceChange,
} from "./surface.ts";

export type CandidateReason =
  | { readonly kind: "mentions-identifier"; readonly identifier: string; readonly identifierKind: IdentifierKind; readonly change: "removed" | "added" | "modified"; readonly lines: readonly number[] }
  | { readonly kind: "mentions-removed-string"; readonly value: string; readonly lines: readonly number[] }
  | { readonly kind: "mentions-stale-value"; readonly value: string; readonly file: string; readonly lines: readonly number[] }
  | { readonly kind: "mentions-stale-version"; readonly key: string; readonly from: string; readonly to: string; readonly staleNumbers: readonly string[]; readonly lines: readonly number[] }
  | { readonly kind: "code-mentions-removed-token"; readonly token: string; readonly lines: readonly number[] }
  | { readonly kind: "references-changed-path"; readonly path: string; readonly lines: readonly number[] }
  | { readonly kind: "documents-sibling-identifiers"; readonly file: string; readonly documented: readonly string[]; readonly undocumented: readonly string[] }
  | { readonly kind: "matches-surface-change"; readonly changeKind: SurfaceChange["kind"]; readonly file: string; readonly lines: readonly number[] }
  | { readonly kind: "colocated"; readonly file: string }
  | { readonly kind: "build-manifest-changed"; readonly file: string };

export interface DocCandidate {
  readonly path: string;
  readonly reasons: readonly CandidateReason[];
  readonly factChecks: readonly MatchedFactCheck[];
  readonly changedInPr: boolean;
  readonly weight: number;
}

export type FindingKind =
  | "removed-identifier-documented"
  | "missing-link-target"
  | "missing-image"
  | "new-identifier-undocumented"
  | "stale-copied-asset";

export interface AssetParityRule {
  /** Repo-relative path of the authoritative source asset. */
  readonly source: string;
  /** Repo-relative path of the copied doc asset that must match `source` byte-for-byte. */
  readonly target: string;
}

export interface DeterministicFinding {
  readonly kind: FindingKind;
  readonly severity: "error" | "notice";
  readonly doc: string | null;
  /** 1-based line in `doc`, when the finding points at one. */
  readonly line: number | null;
  readonly subject: string;
  readonly context: Readonly<Record<string, string>>;
}

export interface ScreenshotRef {
  readonly doc: string;
  readonly line: number;
  readonly imagePath: string;
}

export interface IdentifierChanges {
  readonly removed: readonly Identifier[];
  readonly added: readonly Identifier[];
  readonly modified: readonly Identifier[];
  /** Removed identifiers that no longer appear in any code file at the PR head. */
  readonly goneAtHead: readonly Identifier[];
}

export interface DeterministicAnalysis {
  readonly files: readonly FileDiff[];
  readonly goneTokens: readonly string[];
  readonly codeFiles: readonly string[];
  readonly docsScanned: number;
  readonly identifiers: IdentifierChanges;
  readonly removedStrings: readonly string[];
  readonly valueChanges: readonly ValueChange[];
  readonly versionChanges: readonly VersionChange[];
  readonly surfaceChanges: readonly SurfaceChange[];
  readonly candidates: readonly DocCandidate[];
  readonly droppedCandidates: readonly string[];
  readonly findings: readonly DeterministicFinding[];
  readonly screenshots: readonly ScreenshotRef[];
  /**
   * Docs left out of the scan, each with a reason. HTML is skipped as generated or minified
   * output, as too large, or past `maxHtmlDocs`. Any doc is skipped when the snapshot can't read
   * it as text, and a symlink that could be a doc or a directory of docs is never followed.
   */
  readonly skippedDocs: readonly SkippedDoc[];
}

/**
 * Why a doc wasn't scanned. `unreadable` means over 2 MB or binary, `symlink` a symbolic link, and
 * `invalid-symlink-entry` a `--symlinks` entry that is absolute or has a `..` segment.
 */
export type DocSkipReason = HtmlSkipReason | "unreadable" | "symlink" | "invalid-symlink-entry";

/** Extensions a doc or a directory of docs never uses, so a symlink with one can't hide docs. */
const NON_DOC_SYMLINK_EXT = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "yml", "yaml", "toml", "lock",
  "sh", "bash", "zsh", "ps1", "py", "go", "rs", "rb", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
  "png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "ico", "css", "scss", "wasm", "so", "dylib", "dll", "exe",
]);

/**
 * Whether a symlink could stand in for docs. docs-drift never follows a link, so it can't tell a
 * file from a directory. Only a link whose extension is on a short list of code, config, and image
 * types, such as `src/link.ts` or `img/logo.png`, is left out, unless a doc glob matches it. Any other
 * link, including `docs`, `guide.md`, or `guides.v2`, is a skipped doc.
 */
export function symlinkMayHideDocs(path: string, docGlobs?: readonly string[]): boolean {
  if (isDocPath(path, docGlobs)) return true;
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 || !NON_DOC_SYMLINK_EXT.has(base.slice(dot + 1).toLowerCase());
}

/** A symlink path from a `--symlinks` list that can't be a repo path, because it is absolute or has a `..` segment. */
export function isInvalidSymlinkEntry(path: string): boolean {
  return path.startsWith("/") || path.split("/").includes("..");
}

export interface SkippedDoc {
  readonly path: string;
  readonly reason: DocSkipReason;
}

export interface DeterministicOptions {
  readonly maxCandidates?: number;
  /** Report broken links in every doc, not only links added or targets moved by this PR. */
  readonly allLinks?: boolean;
  /** Extra repo-relative globs treated as documentation files. */
  readonly docGlobs?: readonly string[];
  /** Declared source -> target asset copies checked for SHA-256 byte parity. */
  readonly assetParity?: readonly AssetParityRule[];
  /** Most HTML docs to scan, 50 by default. Docs the PR changed go first. */
  readonly maxHtmlDocs?: number;
}

const MANIFESTS = new Set([
  "package.json",
  "bunfig.toml",
  "deno.json",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "go.mod",
  "cargo.toml",
  "gemfile",
  "makefile",
  "justfile",
  "taskfile.yml",
  "dockerfile",
  "docker-compose.yml",
  "compose.yaml",
  ".nvmrc",
  ".node-version",
  ".python-version",
  ".tool-versions",
]);

const CODE_EXT = /\.(?:[cm]?[jt]sx?|go|rs|py|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|ya?ml|toml|json|ini|cfg|env|properties|gradle|tf|sql|css|scss|vue|svelte|astro|lua|ex|exs|zig)$/i;

const GENERIC_BASENAMES = new Set([
  "index.ts",
  "index.tsx",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
  "main.ts",
  "main.js",
  "main.go",
  "main.rs",
  "main.py",
  "server.ts",
  "server.js",
  "server.go",
  "client.ts",
  "client.js",
  "client.go",
  "config.ts",
  "config.js",
  "config.go",
  "types.ts",
  "types.js",
  "utils.ts",
  "utils.js",
  "helpers.ts",
  "helpers.js",
  "errors.ts",
  "error.ts",
  "constants.ts",
  "schema.ts",
  "router.ts",
  "routes.ts",
  "setup.ts",
  "cli.ts",
  "app.ts",
  "app.tsx",
  "mod.rs",
  "lib.rs",
  "__init__.py",
  "package.json",
  "tsconfig.json",
  "cargo.toml",
  "go.mod",
  "pyproject.toml",
]);

function isManifest(path: string): boolean {
  const base = (path.split("/").at(-1) ?? "").toLowerCase();
  return MANIFESTS.has(base) || path.startsWith(".github/workflows/");
}

export function isTestPath(path: string): boolean {
  const parts = path.split("/");
  const base = parts.at(-1) ?? path;
  const dirs = parts.slice(0, -1);
  if (dirs.some((p) => /^(?:tests?|__tests__|testdata)$/i.test(p))) return true;
  if (dirs.length > 0 && /^specs?$/i.test(dirs[0]!)) return true;
  return /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rb|exs?)$|^test_.*\.py$|_spec\.rb$)/i.test(base);
}

function isCodeFile(path: string, docGlobs?: readonly string[]): boolean {
  if (isDocPath(path, docGlobs)) return false;
  const base = path.split("/").at(-1) ?? "";
  if (/^changelog/i.test(base) || /\.lock$|lock\.json$|lock\.yaml$/i.test(base)) return false;
  return CODE_EXT.test(base) || isManifest(path) || /^\.env/.test(base);
}

function isTranslationDoc(path: string): boolean {
  return /(?:^|\/)(?:i18n|locales?|translations?)\//i.test(path) || /README\.[a-z]{2}(?:-[A-Z]{2})?\.mdx?$/i.test(path);
}

const KIND_RANK: Record<IdentifierKind, number> = { env: 3, flag: 2, constant: 1 };

function collectIdentifiers(
  lines: readonly string[],
  path = "",
  definitionsOnly = false,
  goOptions?: {
    readonly fullText: string | null;
    readonly pkgContext?: GoPackageContext | undefined;
    readonly touchedLines?: ReadonlySet<number> | undefined;
    readonly otherSideFlags?: ReadonlySet<string> | undefined;
  },
  cliShortSpellings?: {
    readonly include: boolean;
    readonly fullText?: string | null;
  },
): { readonly ids: Map<string, Identifier>; readonly spellings: Map<string, Set<string>> } {
  const out = new Map<string, Identifier>();
  const spellings = new Map<string, Set<string>>();
  const record = (id: Identifier, idSpellings?: readonly string[]) => {
    const prev = out.get(id.name);
    if (!prev || KIND_RANK[id.kind] > KIND_RANK[prev.kind]) out.set(id.name, id);
    if (idSpellings !== undefined && idSpellings.length > 0) {
      const set = spellings.get(id.name) ?? new Set<string>();
      for (const sp of idSpellings) set.add(sp);
      spellings.set(id.name, set);
    }
  };
  const baseMode = flagMode(path);
  const isGo = /\.go$/i.test(path);
  if (isGo && definitionsOnly) {
    for (const id of extractIdentifiersFromLines(lines, { flags: "none", excludeStandardEnv: true })) {
      record(id);
    }
    const sourceText = goOptions?.fullText ?? lines.join("\n");
    const calls = extractGoFlagsFromText(sourceText, goOptions?.pkgContext);
    const touched = goOptions?.fullText !== null ? goOptions?.touchedLines : undefined;
    const otherSideFlags = goOptions?.otherSideFlags;
    for (const call of calls) {
      if (touched !== undefined) {
        let overlaps = false;
        for (let ln = call.startLine; ln <= call.endLine; ln++) {
          if (touched.has(ln)) {
            overlaps = true;
            break;
          }
        }
        const changedAcrossSides = otherSideFlags !== undefined && !otherSideFlags.has(call.flag);
        if (!overlaps && !changedAcrossSides) continue;
      }
      record({ kind: "flag", name: call.flag }, call.spellings);
    }
    return { ids: out, spellings };
  }

  const flags = baseMode === "none" ? "none" : definitionsOnly || baseMode === "definitions" ? "definitions" : "all";
  const lineSpellings =
    cliShortSpellings?.include === true && flags !== "none"
      ? extractCliOptionSpellingsFromLines(lines)
      : undefined;
  let fullSpellings: Map<string, string[]> | undefined;
  for (const id of extractIdentifiersFromLines(lines, {
    flags,
    excludeStandardEnv: true,
  })) {
    let sp: readonly string[] | undefined;
    if (id.kind === "flag" && cliShortSpellings?.include === true) {
      sp = lineSpellings?.get(id.name);
      if (sp === undefined && cliShortSpellings.fullText !== null && cliShortSpellings.fullText !== undefined) {
        if (fullSpellings === undefined) {
          fullSpellings = extractCliOptionSpellingsFromLines(cliShortSpellings.fullText.split("\n"));
        }
        sp = fullSpellings.get(id.name);
      }
    }
    record(id, sp);
  }
  return { ids: out, spellings };
}

function containsToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

/**
 * Matches every file that identifier extraction could read `name` from. Extraction adds the dashes
 * itself for a Go flag or a parseArgs key, and it joins a shell word such as `--dry"-run"`, so the
 * dashes are left off and quotes or backslashes may sit between characters. Only a quoted Go flag
 * name or shorthand gives a single-dash spelling.
 */
function declarationPattern(name: string): RegExp {
  if (/^-[^-]/.test(name)) return new RegExp(`["\`]${name.slice(1)}["\`]`);
  return new RegExp([...name.replace(/^--/, "")].join(`["'\\\\]*`));
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

const REASON_WEIGHT: Record<CandidateReason["kind"], number> = {
  "mentions-identifier": 5,
  "mentions-stale-value": 5,
  "mentions-stale-version": 5,
  "mentions-removed-string": 4,
  "code-mentions-removed-token": 4,
  "matches-surface-change": 4,
  "documents-sibling-identifiers": 4,
  "references-changed-path": 2,
  "build-manifest-changed": 1,
  colocated: 1,
};

export function analyzeDeterministic(
  diff: string | readonly FileDiff[],
  repo: RepoSnapshot,
  options: DeterministicOptions = {},
): DeterministicAnalysis {
  const files = typeof diff === "string" ? parseUnifiedDiff(diff) : diff;
  const maxCandidates = options.maxCandidates ?? 25;
  const docGlobs = options.docGlobs;
  const isDoc = (path: string) => isDocPath(path, docGlobs);
  const codeDiffs = files.filter((f) => !f.binary && isCodeFile(f.path, docGlobs));
  const shippedDiffs = codeDiffs.filter((f) => !isTestPath(f.path));
  const codeFiles = codeDiffs.map((f) => f.path);
  const changedDocs = new Set(files.filter((f) => isDoc(f.path)).map((f) => f.path));

  const addedDocLines = new Map<string, Set<number>>();
  for (const f of files) {
    if (!isDoc(f.path)) continue;
    const set = new Set<number>();
    for (const hunk of f.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add" && line.newLine !== null) set.add(line.newLine);
      }
    }
    addedDocLines.set(f.path, set);
  }

  const removedPaths = new Map<string, string | null>();
  const renamedDocOldPath = new Map<string, string>();
  for (const f of files) {
    if (f.status === "deleted") removedPaths.set(f.path, null);
    if (f.status === "renamed" && f.oldPath !== null) {
      removedPaths.set(f.oldPath, f.path);
      if (isDoc(f.path) && dirname(f.oldPath) !== dirname(f.path)) {
        renamedDocOldPath.set(f.path, f.oldPath);
      }
    }
  }

  const beforeTextByPath = new Map<string, string | null>();
  for (const f of codeDiffs) {
    beforeTextByPath.set(f.path, reconstructBeforeText(repo.readText(f.path), f));
  }

  const beforeGoCtxByDir = new Map<string, GoPackageContext | undefined>();
  const headGoCtxByDir = new Map<string, GoPackageContext | undefined>();
  const getBeforeGoCtx = (path: string): GoPackageContext | undefined => {
    if (!/\.go$/i.test(path)) return undefined;
    const key = path;
    if (beforeGoCtxByDir.has(key)) return beforeGoCtxByDir.get(key);
    const ctx = collectGoPackageContext(path, repo, beforeTextByPath);
    beforeGoCtxByDir.set(key, ctx);
    return ctx;
  };
  const getHeadGoCtx = (path: string): GoPackageContext | undefined => {
    if (!/\.go$/i.test(path)) return undefined;
    const key = path;
    if (headGoCtxByDir.has(key)) return headGoCtxByDir.get(key);
    const ctx = collectGoPackageContext(path, repo);
    headGoCtxByDir.set(key, ctx);
    return ctx;
  };

  const diffTouchedLineNumbers = (f: FileDiff, side: "before" | "after"): Set<number> => {
    const out = new Set<number>();
    for (const hunk of f.hunks) {
      for (const line of hunk.lines) {
        if (side === "before" && line.kind === "remove" && line.oldLine !== null) out.add(line.oldLine);
        if (side === "after" && line.kind === "add" && line.newLine !== null) out.add(line.newLine);
      }
    }
    return out;
  };

  const mergeIdsWithSources = (
    side: "before" | "after",
    from: readonly FileDiff[] = codeDiffs,
    definitionsOnly = false,
    includeCliShortSpellings = false,
  ): {
    ids: Map<string, Identifier>;
    sources: Map<string, Set<string>>;
    spellings: Map<string, Set<string>>;
  } => {
    const merged = new Map<string, Identifier>();
    const sources = new Map<string, Set<string>>();
    const spellings = new Map<string, Set<string>>();
    for (const f of from) {
      const lines = side === "before" ? removedLines(f) : addedLines(f);
      const isGo = /\.go$/i.test(f.path);
      const beforeFull = isGo ? (beforeTextByPath.get(f.path) ?? null) : null;
      const afterFull = isGo ? (repo.readText(f.path) ?? null) : null;
      const otherFull = side === "before" ? afterFull : beforeFull;
      const otherSideFlags =
        isGo && otherFull !== null
          ? new Set(
              extractGoFlagsFromText(
                otherFull,
                side === "before" ? getHeadGoCtx(f.path) : getBeforeGoCtx(f.path),
              ).map((c) => c.flag),
            )
          : undefined;
      const goOpts = isGo
        ? {
            fullText: side === "before" ? beforeFull : afterFull,
            pkgContext: side === "before" ? getBeforeGoCtx(f.path) : getHeadGoCtx(f.path),
            touchedLines: diffTouchedLineNumbers(f, side),
            otherSideFlags,
          }
        : undefined;
      const cliOpts =
        includeCliShortSpellings && !isGo
          ? { include: true, fullText: side === "after" ? (repo.readText(f.path) ?? null) : null }
          : undefined;
      const collected = collectIdentifiers(lines, f.path, definitionsOnly, goOpts, cliOpts);
      for (const [name, id] of collected.ids) {
        const prev = merged.get(name);
        if (!prev || KIND_RANK[id.kind] > KIND_RANK[prev.kind]) merged.set(name, id);
        const set = sources.get(name) ?? new Set<string>();
        set.add(f.path);
        sources.set(name, set);
        const spSet = collected.spellings.get(name);
        if (spSet !== undefined && spSet.size > 0) {
          const dst = spellings.get(name) ?? new Set<string>();
          for (const sp of spSet) dst.add(sp);
          spellings.set(name, dst);
        }
      }
    }
    return { ids: merged, sources, spellings };
  };

  const removedRes = mergeIdsWithSources("before", codeDiffs, true, false);
  const addedRes = mergeIdsWithSources("after", codeDiffs, true, false);
  const shippedAddedRes = mergeIdsWithSources("after", shippedDiffs, true, true);
  const removedIds = removedRes.ids;
  const addedIds = addedRes.ids;
  const shippedAdded = shippedAddedRes.ids;
  const removed = [...removedIds.values()].filter((id) => !addedIds.has(id.name));
  const added = [...addedIds.values()].filter((id) => !removedIds.has(id.name));
  const modified = [...addedIds.values()].filter((id) => removedIds.has(id.name));

  const allRepoFiles = repo.listFiles();
  const packageDirs = new Set<string>();
  const packageNameToDir = new Map<string, string>();
  const binsByPkgDir = new Map<string, string[]>();
  const basenameCounts = new Map<string, number>();
  for (const path of allRepoFiles) {
    const base = (path.split("/").at(-1) ?? path).toLowerCase();
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
    if (base === "package.json") {
      const pkgDir = dirname(path);
      packageDirs.add(pkgDir);
      const raw = repo.readText(path);
      if (raw !== undefined) {
        try {
          const parsed = JSON.parse(raw) as { name?: unknown; bin?: unknown };
          if (typeof parsed.name === "string" && parsed.name.trim() !== "") {
            packageNameToDir.set(parsed.name.trim(), pkgDir);
          }
          if (typeof parsed.bin === "string" && typeof parsed.name === "string") {
            const binName = parsed.name.split("/").at(-1)?.trim();
            if (binName) binsByPkgDir.set(pkgDir, [binName.toLowerCase()]);
          } else if (parsed.bin !== null && typeof parsed.bin === "object") {
            const names = Object.keys(parsed.bin as Record<string, unknown>)
              .map((k) => k.trim().toLowerCase())
              .filter(Boolean);
            if (names.length > 0) binsByPkgDir.set(pkgDir, names);
          }
        } catch {
        }
      }
    }
  }

  const headCodePaths = allRepoFiles.filter((p) => isCodeFile(p, docGlobs));
  const extractedAtHead = new Map<string, { names: Set<string>; scope: string; bin: string | null }>();
  const extractAtHead = (path: string, text: string) => {
    let found = extractedAtHead.get(path);
    if (found === undefined) {
      const goOpts = /\.go$/i.test(path) ? { fullText: text, pkgContext: getHeadGoCtx(path) } : undefined;
      const { ids, spellings } = collectIdentifiers(text.split("\n"), path, true, goOpts);
      const names = new Set(ids.keys());
      for (const set of spellings.values()) for (const sp of set) names.add(sp);
      found = { names, ...cliScopeForFile(path, text, packageDirs) };
      extractedAtHead.set(path, found);
    }
    return found;
  };
  const headDeclarations = new Map<string, { scopes: Set<string>; bins: Set<string> }>();
  /** The CLI scopes and binaries whose head code declares an identifier or flag spelling. */
  const declaredAtHead = (name: string) => {
    let found = headDeclarations.get(name);
    if (found === undefined) {
      found = { scopes: new Set(), bins: new Set() };
      const mayDeclare = declarationPattern(name);
      for (const path of headCodePaths) {
        const text = repo.readText(path);
        if (text === undefined || !mayDeclare.test(text)) continue;
        const { names, scope, bin } = extractAtHead(path, text);
        if (!names.has(name)) continue;
        found.scopes.add(scope);
        if (bin !== null) found.bins.add(bin);
      }
      headDeclarations.set(name, found);
    }
    return found;
  };

  // These names hold only [\w-] characters, so containsToken finds one exactly when it is a whole [\w-]+ run.
  // Most of them are still in a file the PR changed, so those files go first and usually end the scan.
  const removedCodeTokens = [...removedTokens(shippedDiffs)].filter((t) => t.length >= 3 && !t.startsWith("-"));
  const missingAtHead = new Set([...removed.map((id) => id.name), ...removedCodeTokens]);
  for (const path of [...codeFiles, ...headCodePaths]) {
    if (missingAtHead.size === 0) break;
    for (const run of repo.readText(path)?.match(/[\w-]+/g) ?? []) missingAtHead.delete(run);
  }
  const goneAtHead = removed.filter((id) => missingAtHead.has(id.name) && declaredAtHead(id.name).scopes.size === 0);
  const goneAtHeadNames = new Set(goneAtHead.map((id) => id.name));
  const goneTokens = removedCodeTokens.filter((t) => missingAtHead.has(t));

  const addedLiterals = new Set(shippedDiffs.flatMap(addedLines).flatMap(extractStringLiterals));
  const removedStrings = [
    ...new Set(shippedDiffs.flatMap(removedLines).flatMap(extractStringLiterals)),
  ].filter((s) => !addedLiterals.has(s));

  const valueChanges = shippedDiffs.flatMap(extractValueChanges);
  const versionChanges = files.filter((f) => !f.binary).flatMap(extractVersionChanges);
  const surfaceChanges = extractSurfaceChanges({
    codeDiffs: shippedDiffs,
    allDiffs: files,
    repo,
    goneAtHead,
    valueChanges,
    versionChanges,
  });

  const removedSpellingsAtHead = surfaceChanges.filter(
    (c): c is Extract<SurfaceChange, { kind: "flag_removed" }> =>
      c.kind === "flag_removed" && c.gone_at_head && !goneAtHeadNames.has(c.old_flag),
  );

  const siteRoots = detectSiteRoots(repo);
  const docs = allRepoFiles.filter(isDoc);
  const rawDocText = new Map<string, string>();
  const docText = new Map<string, string>();
  // Generated or minified HTML, such as a checked-in API reference, can hold thousands of pages.
  // Skip those files, cap the rest, and list every skipped file in the report.
  const maxHtmlDocs = options.maxHtmlDocs ?? DEFAULT_MAX_HTML_DOCS;
  const skippedDocs: SkippedDoc[] = [];
  const htmlRaw = new Map<string, string>();
  const htmlOrder = docs
    .filter(isHtmlDocPath)
    .sort((a, b) => Number(changedDocs.has(b)) - Number(changedDocs.has(a)) || (a < b ? -1 : a > b ? 1 : 0));
  for (const doc of htmlOrder) {
    const raw = repo.readText(doc);
    if (raw === undefined) continue;
    const reason = htmlFloodReason(raw);
    if (reason !== null) skippedDocs.push({ path: doc, reason });
    else if (htmlRaw.size >= maxHtmlDocs) skippedDocs.push({ path: doc, reason: "cap" });
    else htmlRaw.set(doc, raw);
  }
  for (const doc of docs) {
    const raw = isHtmlDocPath(doc) ? htmlRaw.get(doc) : repo.readText(doc);
    if (raw !== undefined) {
      rawDocText.set(doc, raw);
      docText.set(doc, isHtmlDocPath(doc) ? extractHtmlText(raw) : raw);
    } else if (repo.readText(doc) === undefined) {
      skippedDocs.push({ path: doc, reason: "unreadable" });
    }
  }
  // A symlink is never followed, so one that could be a doc or a directory of docs is a skipped doc.
  for (const link of repo.listSymlinks?.() ?? []) {
    if (isInvalidSymlinkEntry(link)) skippedDocs.push({ path: link, reason: "invalid-symlink-entry" });
    else if (symlinkMayHideDocs(link, docGlobs)) skippedDocs.push({ path: link, reason: "symlink" });
  }
  skippedDocs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const findings: DeterministicFinding[] = [];
  const candidates: DocCandidate[] = [];
  const screenshots: ScreenshotRef[] = [];
  const firstImageRefByPath = new Map<string, { readonly doc: string; readonly line: number }>();

  const lineBelongsToOtherSurvivingBin = (
    lineText: string,
    token: string,
    removedBins: ReadonlySet<string>,
  ): boolean => {
    if (removedBins.size === 0) return false;
    const survivingBins = declaredAtHead(token).bins;
    if (survivingBins.size === 0) return false;
    for (const rBin of removedBins) {
      if (containsToken(lineText, rBin)) return false;
    }
    for (const sBin of survivingBins) {
      if (!removedBins.has(sBin) && containsToken(lineText, sBin)) return true;
    }
    return false;
  };

  for (const [doc, content] of docText) {
    const reasons: CandidateReason[] = [];
    const activeLines = (needle: string, caseInsensitive = false) =>
      findMentions(content, needle, { caseInsensitive })
        .filter((m) => !m.ignored)
        .map((m) => m.line);

    const rawContent = rawDocText.get(doc) ?? content;
    const factChecks = matchFactsToDoc(doc, rawContent, surfaceChanges, 8, { packageDirs, packageNameToDir });

    const scopesForSources = (sourceFiles: ReadonlySet<string> | undefined) => {
      const scopes = new Set<string>();
      const bins = new Set<string>();
      if (sourceFiles !== undefined) {
        for (const src of sourceFiles) {
          const info = cliScopeForFile(src, beforeTextByPath.get(src) ?? repo.readText(src), packageDirs);
          scopes.add(info.scope);
          if (info.bin !== null) bins.add(info.bin);
        }
      }
      return { scopes, bins };
    };

    const flagNeedlesFor = (
      name: string,
      sources: ReadonlyMap<string, ReadonlySet<string>>,
      spellings: ReadonlyMap<string, ReadonlySet<string>>,
      excludeHeadActive = false,
    ): string[] => {
      const declared = spellings.get(name);
      const raw =
        declared !== undefined && declared.size > 0
          ? [...declared]
          : (() => {
              const srcFiles = sources.get(name);
              if (srcFiles === undefined || srcFiles.size === 0) return [name];
              return [...new Set([...srcFiles].flatMap((src) => flagDocTokens(name, src)))];
            })();
      if (!excludeHeadActive) return raw;
      const { scopes } = scopesForSources(sources.get(name));
      return raw.filter((tok) => {
        if (tok === name) return true;
        if (scopes.size === 0) return true;
        for (const scope of scopes) {
          if (!declaredAtHead(tok).scopes.has(scope)) return true;
        }
        return false;
      });
    };

    for (const [ids, change, sources, spellings] of [
      [removed, "removed", removedRes.sources, removedRes.spellings],
      [added, "added", addedRes.sources, addedRes.spellings],
      [modified, "modified", addedRes.sources, addedRes.spellings],
    ] as const) {
      for (const id of ids) {
        if (id.kind === "env" && isStandardEnvVar(id.name)) continue;
        const needles = id.kind === "flag" ? flagNeedlesFor(id.name, sources, spellings) : [id.name];
        const lines = [...new Set(needles.flatMap((n) => activeLines(n)))].sort((a, b) => a - b);
        if (lines.length > 0) {
          reasons.push({ kind: "mentions-identifier", identifier: id.name, identifierKind: id.kind, change, lines });
        }
      }
    }

    const seenRemovedFindings = new Set<string>();
    for (const id of goneAtHead) {
      const needles =
        id.kind === "flag" ? flagNeedlesFor(id.name, removedRes.sources, removedRes.spellings, true) : [id.name];
      const { bins: removedBins } = id.kind === "flag" ? scopesForSources(removedRes.sources.get(id.name)) : { bins: new Set<string>() };
      const matchedLines = new Set<number>();
      for (const needle of needles) {
        for (const m of findMentions(content, needle)) {
          if (m.ignored) continue;
          if (id.kind === "flag" && needle !== id.name && lineBelongsToOtherSurvivingBin(m.text, needle, removedBins)) {
            continue;
          }
          matchedLines.add(m.line);
        }
      }
      for (const line of [...matchedLines].sort((a, b) => a - b)) {
        const fKey = `${line}:${id.name}`;
        if (seenRemovedFindings.has(fKey)) continue;
        seenRemovedFindings.add(fKey);
        findings.push({
          kind: "removed-identifier-documented",
          severity: id.kind === "constant" ? "notice" : "error",
          doc,
          line,
          subject: id.name,
          context: { identifierKind: id.kind },
        });
      }
    }

    for (const removedSp of removedSpellingsAtHead) {
      const scopeInfo = cliScopeForFile(
        removedSp.file,
        beforeTextByPath.get(removedSp.file) ?? repo.readText(removedSp.file),
        packageDirs,
      );
      if (declaredAtHead(removedSp.old_flag).scopes.has(scopeInfo.scope)) continue;
      const removedBins = new Set<string>(scopeInfo.bin !== null ? [scopeInfo.bin] : []);
      for (const m of findMentions(content, removedSp.old_flag)) {
        if (m.ignored) continue;
        if (lineBelongsToOtherSurvivingBin(m.text, removedSp.old_flag, removedBins)) continue;
        const fKey = `${m.line}:${removedSp.old_flag}`;
        if (seenRemovedFindings.has(fKey)) continue;
        seenRemovedFindings.add(fKey);
        findings.push({
          kind: "removed-identifier-documented",
          severity: "error",
          doc,
          line: m.line,
          subject: removedSp.old_flag,
          context: { identifierKind: "flag" },
        });
      }
    }

    for (const value of removedStrings) {
      const lines = activeLines(value, true);
      if (lines.length > 0) reasons.push({ kind: "mentions-removed-string", value, lines });
    }

    const docLines = content.split("\n");
    for (const change of valueChanges) {
      if (change.identifiers.length === 0) continue;
      const idLines = change.identifiers.flatMap((name) => activeLines(name));
      if (idLines.length === 0) continue;
      for (const value of change.staleValues) {
        if (value.length < 2) continue;
        const lines = activeLines(value).filter((l) => idLines.some((il) => Math.abs(il - l) <= 3));
        if (lines.length > 0) reasons.push({ kind: "mentions-stale-value", value, file: change.file, lines });
      }
    }

    for (const change of versionChanges) {
      const keyword = change.key === "nvmrc" ? "node" : change.key === "toolchain" ? "go" : change.key === "python-version" ? "python" : change.key;
      const lines = docLines
        .map((line, i) => ({ line, n: i + 1 }))
        .filter(({ line }) =>
          change.key === "image"
            ? line.includes(change.from)
            : new RegExp(`\\b${keyword}(?:\\.js)?\\b`, "i").test(line) &&
              change.staleNumbers.some((n) => containsToken(line, n)),
        )
        .map(({ n }) => n);
      if (lines.length > 0) {
        reasons.push({
          kind: "mentions-stale-version",
          key: change.key,
          from: change.from,
          to: change.to,
          staleNumbers: change.staleNumbers,
          lines,
        });
      }
    }

    for (const path of shippedDiffs.map((f) => f.path)) {
      const base = path.split("/").at(-1) ?? path;
      const baseLower = base.toLowerCase();
      const uniqueDistinctiveBase =
        base.length >= 6 &&
        base.includes(".") &&
        !GENERIC_BASENAMES.has(baseLower) &&
        (basenameCounts.get(baseLower) ?? 0) === 1;
      const needles = uniqueDistinctiveBase ? [path, base] : [path];
      const lines = [...new Set(needles.flatMap((n) => activeLines(n)))].sort((a, b) => a - b);
      if (lines.length > 0) reasons.push({ kind: "references-changed-path", path, lines });
    }

    const siblingByFile = new Map<string, { documented: Set<string>; undocumented: Set<string> }>();
    for (const fc of factChecks) {
      if (fc.fact.kind === "flag_added") {
        const entry = siblingByFile.get(fc.fact.file) ?? { documented: new Set(), undocumented: new Set() };
        for (const s of fc.fact.siblings) {
          if (
            flagDocTokens(s, fc.fact.file, fc.fact.sibling_spellings?.[s]).some((tok) => activeLines(tok).length > 0)
          ) {
            entry.documented.add(s);
          }
        }
        entry.undocumented.add(fc.fact.new_flag);
        siblingByFile.set(fc.fact.file, entry);
      } else if (fc.fact.kind === "env_added") {
        const entry = siblingByFile.get(fc.fact.file) ?? { documented: new Set(), undocumented: new Set() };
        for (const s of fc.fact.siblings) {
          if (activeLines(s).length > 0) entry.documented.add(s);
        }
        entry.undocumented.add(fc.fact.new_env);
        siblingByFile.set(fc.fact.file, entry);
      }
    }
    for (const [file, entry] of siblingByFile) {
      if (entry.documented.size > 0 && entry.undocumented.size > 0) {
        reasons.push({
          kind: "documents-sibling-identifiers",
          file,
          documented: [...entry.documented].sort(),
          undocumented: [...entry.undocumented].sort(),
        });
      }
    }

    for (const fc of factChecks) {
      reasons.push({
        kind: "matches-surface-change",
        changeKind: fc.fact.kind,
        file: fc.fact.file,
        lines: fc.matchedLines,
      });
    }

    const docDir = dirname(doc);
    const base = (doc.split("/").at(-1) ?? "").toLowerCase();
    const surfaceFiles = new Set(surfaceChanges.map((c) => c.file));
    if (docDir !== "" && /^(?:readme|agents)/.test(base)) {
      const file = [...surfaceFiles].find((f) => f.startsWith(`${docDir}/`));
      if (file !== undefined && factChecks.length > 0) reasons.push({ kind: "colocated", file });
    }

    const snippets = goneTokens.length > 0 ? codeText(content) : "";
    const tokenHits = goneTokens.filter((t) => containsToken(snippets, t));
    for (const token of tokenHits) {
      const lines = findMentions(content, token)
        .filter((m) => m.inCode && !m.ignored)
        .map((m) => m.line);
      if (lines.length > 0) reasons.push({ kind: "code-mentions-removed-token", token, lines });
    }

    const docAddedLines = addedDocLines.get(doc);
    const oldDocPath = renamedDocOldPath.get(doc);
    for (const link of extractDocLinks(doc, rawContent)) {
      if (isExternalTarget(link.target)) continue;
      const resolution = resolveRepoTarget(repo, doc, link.target, link.isImage, siteRoots);
      const oldResolution =
        oldDocPath !== undefined && !resolution.isRootRelative
          ? resolveRepoTarget(repo, oldDocPath, link.target, link.isImage, siteRoots)
          : null;
      const oldMovedPath =
        oldResolution !== null && !oldResolution.exists && oldResolution.resolved !== null
          ? findRemovedMatch(oldResolution.resolved, false, link.isImage, siteRoots, removedPaths)
          : null;
      const brokenByDocMove = oldResolution !== null && (oldResolution.exists || oldMovedPath !== null);

      if (resolution.resolved === null || resolution.resolved === "") {
        if (!brokenByDocMove) continue;
        const movedTo = oldMovedPath !== null ? removedPaths.get(oldMovedPath) : undefined;
        findings.push({
          kind: link.isImage ? "missing-image" : "missing-link-target",
          severity: "error",
          doc,
          line: link.line,
          subject: link.target,
          context: {
            resolved: oldMovedPath ?? oldResolution?.matchedPath ?? link.target,
            ...(oldMovedPath !== null ? { removedByPr: movedTo === null || movedTo === undefined ? "deleted" : "renamed" } : {}),
            ...(movedTo !== null && movedTo !== undefined ? { movedTo } : {}),
          },
        });
        continue;
      }
      if (resolution.exists && resolution.matchedPath !== null) {
        if (link.isImage) {
          if (!firstImageRefByPath.has(resolution.matchedPath)) {
            firstImageRefByPath.set(resolution.matchedPath, { doc, line: link.line });
          }
          if (/\.(?:png|jpe?g)$/i.test(resolution.matchedPath)) {
            screenshots.push({ doc, line: link.line, imagePath: resolution.matchedPath });
          }
        }
        continue;
      }
      const movedPath = findRemovedMatch(resolution.resolved, resolution.isRootRelative, link.isImage, siteRoots, removedPaths);
      const effectiveMovedPath = movedPath ?? oldMovedPath;
      const movedByPr = effectiveMovedPath !== null;
      if (resolution.isRootRelative && !movedByPr) continue;

      const touchedByPr = docAddedLines?.has(link.line) === true;
      if (!movedByPr && !touchedByPr && !brokenByDocMove && options.allLinks !== true) continue;

      const movedTo = effectiveMovedPath !== null ? removedPaths.get(effectiveMovedPath) : undefined;
      findings.push({
        kind: link.isImage ? "missing-image" : "missing-link-target",
        severity: "error",
        doc,
        line: link.line,
        subject: link.target,
        context: {
          resolved: effectiveMovedPath ?? resolution.resolved,
          ...(movedByPr ? { removedByPr: movedTo === null || movedTo === undefined ? "deleted" : "renamed" } : {}),
          ...(movedTo !== null && movedTo !== undefined ? { movedTo } : {}),
        },
      });
    }

    if (factChecks.length > 0) {
      const lowPriorityExportChecks = factChecks.filter(
        (fc) => fc.fact.kind === "export_changed" && fc.fact.low_priority === true,
      ).length;
      const reasonWeight =
        reasons.reduce((sum, r) => sum + REASON_WEIGHT[r.kind], 0) - lowPriorityExportChecks * 3;
      const baseWeight = Math.max(1, reasonWeight) + factChecks.reduce((sum, fc) => sum + fc.priority, 0);
      const weight = isTranslationDoc(doc) ? Math.max(1, Math.floor(baseWeight / 4)) : baseWeight;
      candidates.push({
        path: doc,
        reasons,
        factChecks,
        changedInPr: changedDocs.has(doc),
        weight,
      });
    }
  }

  const docLinesByPath = new Map<string, readonly string[]>();
  for (const [doc, content] of docText) {
    docLinesByPath.set(doc, content.split("\n"));
  }
  const addedFlagFactsByName = new Map<string, Extract<SurfaceChange, { kind: "flag_added" }>[]>();
  for (const sc of surfaceChanges) {
    if (sc.kind === "flag_added") {
      const list = addedFlagFactsByName.get(sc.new_flag) ?? [];
      list.push(sc);
      addedFlagFactsByName.set(sc.new_flag, list);
    }
  }

  for (const any of added) {
    const id = shippedAdded.get(any.name);
    if (id === undefined || id.kind === "constant") continue;
    if (id.kind === "env" && isStandardEnvVar(id.name)) continue;
    const sourcePaths = [...(shippedAddedRes.sources.get(id.name) ?? [])];
    const sourcePath = sourcePaths[0];
    const declaredSpellings = shippedAddedRes.spellings.get(id.name);
    const needles =
      id.kind === "flag"
        ? declaredSpellings !== undefined && declaredSpellings.size > 0
          ? [...declaredSpellings]
          : sourcePaths.length > 0
            ? [...new Set(sourcePaths.flatMap((src) => flagDocTokens(id.name, src)))]
            : [id.name]
        : [id.name];
    const ownBins = new Set<string>();
    if (id.kind === "flag") {
      for (const src of sourcePaths) {
        const info = cliScopeForFile(src, repo.readText(src), packageDirs);
        if (info.bin !== null) ownBins.add(info.bin.toLowerCase());
        let dir = dirname(src);
        while (true) {
          const pkgBins = binsByPkgDir.get(dir);
          if (pkgBins !== undefined) {
            for (const b of pkgBins) ownBins.add(b);
            break;
          }
          if (dir === "") break;
          dir = dirname(dir);
        }
      }
      for (const fact of addedFlagFactsByName.get(id.name) ?? []) {
        const firstWord = fact.command?.trim().split(/\s+/)[0];
        if (firstWord) ownBins.add(firstWord.toLowerCase());
      }
    }
    const mentioned = [...docText.entries()].some(([docPath, content]) => {
      const docLines = docLinesByPath.get(docPath) ?? [];
      return needles.some((needle) => {
        const hits = findMentions(content, needle);
        if (hits.length === 0) return false;
        if (id.kind !== "flag" || !isSingleLetterFlag(needle)) return true;
        return hits.some((m) =>
          lineMentionsShortFlagForCli(m.text, needle, ownBins, precedingShellContinuationCommand(docLines, m.line - 1)),
        );
      });
    });
    if (!mentioned) {
      findings.push({
        kind: "new-identifier-undocumented",
        severity: "notice",
        doc: null,
        line: null,
        subject: id.name,
        context: { identifierKind: id.kind, ...(sourcePath !== undefined ? { file: sourcePath } : {}) },
      });
    }
  }

  // Several rules can share a source, so each file is read and hashed once.
  const shaByPath = new Map<string, string | null>();
  const sha256Of = (path: string): string | null => {
    let sha = shaByPath.get(path);
    if (sha === undefined) {
      const bytes = repo.readBytes(path);
      sha = bytes === undefined ? null : sha256Hex(bytes);
      shaByPath.set(path, sha);
    }
    return sha;
  };
  for (const rule of options.assetParity ?? []) {
    const source = normalizeRepoRelPath(rule.source);
    const target = normalizeRepoRelPath(rule.target);
    if (source === null || target === null) {
      // The CLI rejects these with the same check. A programmatic caller still gets a finding,
      // so a bad rule never turns a parity check off without a trace.
      findings.push({
        kind: "stale-copied-asset",
        severity: "error",
        doc: null,
        line: null,
        subject: target ?? rule.target,
        context: { source: rule.source, reason: "invalid-rule" },
      });
      continue;
    }
    const ref = firstImageRefByPath.get(target);
    const doc = ref?.doc ?? target;
    const line = ref?.line ?? null;
    const sourceSha256 = sha256Of(source);
    const targetSha256 = sha256Of(target);
    if (sourceSha256 === null) {
      findings.push({
        kind: "stale-copied-asset",
        severity: "error",
        doc,
        line,
        subject: target,
        context: { source, reason: "source-missing" },
      });
      continue;
    }
    if (targetSha256 === null) {
      findings.push({
        kind: "stale-copied-asset",
        severity: "error",
        doc,
        line,
        subject: target,
        context: { source, reason: "target-missing" },
      });
      continue;
    }
    if (sourceSha256 !== targetSha256) {
      findings.push({
        kind: "stale-copied-asset",
        severity: "error",
        doc,
        line,
        subject: target,
        context: { source, sourceSha256, targetSha256 },
      });
    }
  }

  candidates.sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
  const kept = candidates.slice(0, maxCandidates);
  const droppedCandidates = candidates.slice(maxCandidates).map((c) => c.path);
  findings.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
      (a.doc ?? "").localeCompare(b.doc ?? "") ||
      (a.line ?? 0) - (b.line ?? 0),
  );

  return {
    files,
    goneTokens,
    codeFiles,
    docsScanned: docText.size,
    identifiers: { removed, added, modified, goneAtHead },
    removedStrings,
    valueChanges,
    versionChanges,
    surfaceChanges,
    candidates: kept,
    droppedCandidates,
    findings,
    screenshots,
    skippedDocs,
  };
}

const REMOVED_SITE_ROOT_HINTS = [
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

function findRemovedMatch(
  resolved: string,
  isRootRelative: boolean,
  isImage: boolean,
  siteRoots: readonly string[],
  removedPaths: ReadonlyMap<string, string | null>,
): string | null {
  if (removedPaths.size === 0) return null;
  const roots = new Set(siteRoots);
  if (isRootRelative) {
    for (const removed of removedPaths.keys()) {
      for (const hint of REMOVED_SITE_ROOT_HINTS) {
        if (removed.startsWith(`${hint}/`)) roots.add(hint);
      }
    }
  }
  for (const candidate of targetCandidatePaths(resolved, isRootRelative, isImage, [...roots])) {
    if (removedPaths.has(candidate)) return candidate;
  }
  return null;
}

/**
 * The one check for asset parity paths, shared by the CLI and the analyzer. Returns the
 * normalized repo-relative path, or null for an empty, absolute, drive-letter, or `..` path, or
 * one with an empty or `.` segment such as `demo//capture.png`.
 */
export function normalizeRepoRelPath(path: string): string | null {
  const clean = path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (clean === "" || clean.startsWith("/") || /^[a-z]:/i.test(clean)) return null;
  const parts = clean.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.join("/");
}

export function docsWithErrors(analysis: DeterministicAnalysis): Set<string> {
  return new Set(
    analysis.findings
      .filter((f) => f.severity === "error" && f.doc !== null && f.kind !== "stale-copied-asset")
      .map((f) => f.doc as string),
  );
}
