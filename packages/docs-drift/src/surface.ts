import {
  addedLines,
  extractCliOptionSpellingsFromLines,
  extractEnvNamesFromText,
  extractGoFlagsFromText,
  extractGoFlagSetReceivers,
  extractGoPackageContext,
  extractIdentifiers,
  extractIdentifiersFromLines,
  extractStringLiterals,
  extractValueChanges,
  GO_FLAG_METHOD_NAMES,
  isSingleLetterFlag,
  isStandardEnvVar,
  isStylesheet,
  lineMentionsShortFlagForCli,
  precedingShellContinuationCommand,
  removedLines,
  type FileDiff,
  type GoPackageContext,
  type Identifier,
  type ValueChange,
  type VersionChange,
} from "./diff.ts";
import { extractHtmlText, isHtmlDocPath } from "./html.ts";
import {
  fencedLineMask,
  findMentions,
  IGNORE_MARKER,
  isDocPath,
  parseDocSections,
  windowSectionText,
  type DocSection,
} from "./markdown.ts";
import { extractRegistryFlagChanges } from "./registry.ts";
import type { RepoSnapshot } from "./repo.ts";

export type SurfaceChange =
  | {
      readonly kind: "flag_renamed";
      readonly file: string;
      readonly command: string | null;
      readonly old_flag: string;
      readonly new_flag: string;
      readonly old_spellings?: readonly string[];
      readonly new_spellings?: readonly string[];
      readonly removed_line: string;
      readonly added_line: string;
    }
  | {
      readonly kind: "flag_removed";
      readonly file: string;
      readonly command: string | null;
      readonly old_flag: string;
      readonly spellings?: readonly string[];
      readonly gone_at_head: boolean;
      readonly removed_line: string;
    }
  | {
      readonly kind: "flag_added";
      readonly file: string;
      readonly command: string | null;
      readonly new_flag: string;
      readonly spellings?: readonly string[];
      readonly sibling_spellings?: Readonly<Record<string, readonly string[]>>;
      readonly helper_scoped?: boolean;
      readonly description: string | null;
      readonly default_value: string | null;
      readonly siblings: readonly string[];
      readonly added_line: string;
    }
  | {
      readonly kind: "env_renamed";
      readonly file: string;
      readonly old_env: string;
      readonly new_env: string;
      readonly removed_line: string;
      readonly added_line: string;
    }
  | {
      readonly kind: "env_removed";
      readonly file: string;
      readonly old_env: string;
      readonly gone_at_head: boolean;
      readonly removed_line: string;
    }
  | {
      readonly kind: "env_added";
      readonly file: string;
      readonly new_env: string;
      readonly default_value: string | null;
      readonly siblings: readonly string[];
      readonly added_line: string;
    }
  | {
      readonly kind: "default_changed";
      readonly file: string;
      readonly name: string;
      readonly spellings?: readonly string[];
      readonly old_value: string;
      readonly new_value: string;
      readonly removed_line: string;
      readonly added_line: string;
    }
  | {
      readonly kind: "version_changed";
      readonly file: string;
      readonly runtime: string;
      readonly old_version: string;
      readonly new_version: string;
      readonly stale_numbers: readonly string[];
    }
  | {
      readonly kind: "script_or_command_changed";
      readonly file: string;
      readonly change_type: "removed" | "renamed" | "modified" | "added";
      readonly old_name: string | null;
      readonly new_name: string | null;
      readonly old_command: string | null;
      readonly new_command: string | null;
      readonly command_prefix: string | null;
      readonly siblings: readonly string[];
    }
  | {
      readonly kind: "config_key_changed";
      readonly file: string;
      readonly change_type: "removed" | "renamed" | "added";
      readonly old_key: string | null;
      readonly new_key: string | null;
      readonly siblings: readonly string[];
      readonly removed_line: string | null;
      readonly added_line: string | null;
    }
  | {
      readonly kind: "export_changed";
      readonly file: string;
      readonly change_type: "removed" | "renamed" | "added" | "signature_changed";
      readonly old_name: string | null;
      readonly new_name: string | null;
      readonly old_signature: string | null;
      readonly new_signature: string | null;
      readonly siblings: readonly string[];
      readonly low_priority?: boolean;
    }
  | {
      readonly kind: "ui_or_usage_string_changed";
      readonly file: string;
      readonly command: string | null;
      readonly old_text: string;
      readonly new_text: string | null;
      readonly removed_line: string;
      readonly added_line: string | null;
    }
  | {
      readonly kind: "command_behavior_changed";
      readonly file: string;
      readonly subject: string;
      readonly spellings?: readonly string[];
      readonly before_lines: string;
      readonly after_lines: string;
    };

export type SurfaceChangeKind = SurfaceChange["kind"];

export interface MatchedFactCheck {
  readonly id: string;
  readonly fact: SurfaceChange;
  readonly section: DocSection;
  readonly sectionText: string;
  readonly sectionTruncated: boolean;
  readonly matchKind: "direct" | "sibling" | "command";
  readonly matchedLines: readonly number[];
  readonly priority: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(text: string, token: string, caseInsensitive = false): boolean {
  if (token === "") return false;
  return new RegExp(`(?<![\\w-])${escapeRegExp(token)}(?![\\w-])`, caseInsensitive ? "i" : "").test(text);
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function basename(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

interface ManifestEntryTarget {
  readonly source: "exports" | "main" | "module";
  readonly subpath: string;
  readonly conditionKey: string;
  readonly rawTarget: string;
  readonly resolvedPath: string;
  readonly isDirect: boolean;
}

interface WildcardExportRule {
  readonly prefix: string;
  readonly suffix: string;
  readonly source: "exports" | "main" | "module";
  readonly subpath: string;
  readonly conditionKey: string;
  readonly isDirect: boolean;
}

interface PackageExportIndex {
  readonly pkgName: string | null;
  readonly exact: Map<string, Set<string>>;
  readonly targets: ManifestEntryTarget[];
  readonly wildcards: WildcardExportRule[];
}

interface PackageMetadata {
  readonly binsByDir: Map<string, string[]>;
  readonly packageDirs: Set<string>;
  readonly packageNameToDir: Map<string, string>;
  readonly exportsByPkg: Map<string, PackageExportIndex>;
  readonly crateDirs: Set<string>;
  readonly pyPkgDirs: Set<string>;
}

function normalizeRelativeRepoPath(baseDir: string, relTarget: string): string | null {
  const cleaned = relTarget.replace(/^\.\//, "").replace(/\/+$/, "");
  const parts = baseDir === "" ? [] : baseDir.split("/");
  for (const seg of cleaned.split("/")) {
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

const COMPILED_OUT_DIR_RE = /^(?:dist|build|lib|out|esm|cjs)\//;
const DECL_TS_RE = /\.d\.[cm]?ts$/;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const ESM_SOURCE_EXTENSIONS = [".mts", ".mjs", ".ts", ".tsx", ".js", ".jsx"] as const;
const CJS_SOURCE_EXTENSIONS = [".cts", ".cjs", ".ts", ".tsx", ".js", ".jsx"] as const;

function sourceExtensionsForTarget(path: string): readonly string[] {
  if (/\.(?:mjs|d\.mts)$/.test(path)) return ESM_SOURCE_EXTENSIONS;
  if (/\.(?:cjs|d\.cts)$/.test(path)) return CJS_SOURCE_EXTENSIONS;
  return SOURCE_EXTENSIONS;
}

function expandExportTargetCandidates(pkgDir: string, target: string): string[] {
  const clean = target.replace(/^\.\//, "");
  const isCompiledOut = COMPILED_OUT_DIR_RE.test(clean);
  const isDecl = DECL_TS_RE.test(clean);
  if (!isCompiledOut && !isDecl) {
    const normalized = normalizeRelativeRepoPath(pkgDir, clean);
    return normalized !== null ? [normalized] : [];
  }

  const rawPaths = new Set<string>([clean]);
  if (isCompiledOut) {
    const stripped = clean.replace(COMPILED_OUT_DIR_RE, "");
    rawPaths.add(`src/${stripped}`);
    rawPaths.add(stripped);
  }
  const exts = sourceExtensionsForTarget(clean);
  const expanded = new Set<string>();
  for (const p of rawPaths) {
    const base = p.replace(/\.(?:d\.[cm]?ts|[cm]?[jt]sx?)$/, "");
    const normalizedDirect = normalizeRelativeRepoPath(pkgDir, p);
    if (normalizedDirect !== null) expanded.add(normalizedDirect);
    if (base !== p) {
      for (const ext of exts) {
        const cand = normalizeRelativeRepoPath(pkgDir, `${base}${ext}`);
        if (cand !== null) expanded.add(cand);
      }
      for (const ext of exts) {
        const idxCand = normalizeRelativeRepoPath(pkgDir, `${base}/index${ext}`);
        if (idxCand !== null) expanded.add(idxCand);
      }
    }
  }
  return [...expanded];
}

function collectPackageExportRoutes(
  node: unknown,
  conditionPath: readonly string[],
  out: { target: string; conditionKey: string }[],
): void {
  if (typeof node === "string") {
    out.push({ target: node, conditionKey: conditionPath.join("/") });
    return;
  }
  if (Array.isArray(node)) {
    for (let idx = 0; idx < node.length; idx++) {
      collectPackageExportRoutes(node[idx], [...conditionPath, `[${idx}]`], out);
    }
    return;
  }
  if (node && typeof node === "object") {
    for (const [cond, val] of Object.entries(node as Record<string, unknown>)) {
      collectPackageExportRoutes(val, [...conditionPath, cond], out);
    }
  }
}

function parsePackageExportIndex(pkgDir: string, parsed: Record<string, unknown>): PackageExportIndex {
  const pkgName = typeof parsed.name === "string" && parsed.name.trim() !== "" ? parsed.name.trim() : null;
  const exact = new Map<string, Set<string>>();
  const targets: ManifestEntryTarget[] = [];
  const wildcards: WildcardExportRule[] = [];

  const registerTarget = (
    source: "exports" | "main" | "module",
    subpath: string,
    conditionKey: string,
    target: string,
  ) => {
    if (!target.startsWith("./") && !target.startsWith("/") && !target.includes(".")) return;
    const clean = target.replace(/^\.\//, "");
    const isCompiledOut = COMPILED_OUT_DIR_RE.test(clean);
    const isDecl = DECL_TS_RE.test(clean);
    const isDirect = !isCompiledOut && !isDecl;
    if (target.includes("*")) {
      const variants = [clean];
      if (isCompiledOut) {
        const stripped = clean.replace(COMPILED_OUT_DIR_RE, "");
        variants.push(`src/${stripped}`, stripped);
      }
      for (let vIdx = 0; vIdx < variants.length; vIdx++) {
        const variant = variants[vIdx]!;
        const star = variant.indexOf("*");
        if (star === -1) continue;
        const rawPrefix = variant.slice(0, star);
        const rawSuffix = variant.slice(star + 1);
        const prefixNorm = pkgDir === "" ? rawPrefix : `${pkgDir}/${rawPrefix}`;
        wildcards.push({
          prefix: prefixNorm,
          suffix: rawSuffix,
          source,
          subpath,
          conditionKey,
          isDirect: isDirect && vIdx === 0,
        });
        if (!isDirect) {
          const suffixBase = rawSuffix.replace(/\.(?:d\.[cm]?ts|[cm]?[jt]sx?)$/, "");
          if (suffixBase !== rawSuffix) {
            for (const ext of SOURCE_EXTENSIONS) {
              wildcards.push({
                prefix: prefixNorm,
                suffix: `${suffixBase}${ext}`,
                source,
                subpath,
                conditionKey,
                isDirect: false,
              });
            }
          }
        }
      }
      return;
    }
    const normalizedDirect = normalizeRelativeRepoPath(pkgDir, clean);
    if (normalizedDirect !== null) {
      targets.push({
        source,
        subpath,
        conditionKey,
        rawTarget: target,
        resolvedPath: normalizedDirect,
        isDirect,
      });
    }
    const route = `${source}:${subpath}:${conditionKey}`;
    for (const cand of expandExportTargetCandidates(pkgDir, target)) {
      const routes = exact.get(cand) ?? new Set<string>();
      routes.add(route);
      exact.set(cand, routes);
    }
  };

  const exportsField = parsed.exports;
  if (typeof exportsField === "string") {
    registerTarget("exports", ".", "", exportsField);
  } else if (exportsField && typeof exportsField === "object" && !Array.isArray(exportsField)) {
    const entries = Object.entries(exportsField as Record<string, unknown>);
    const hasSubpathKeys = entries.some(([k]) => k.startsWith("."));
    if (hasSubpathKeys) {
      for (const [subpath, targetNode] of entries) {
        if (!subpath.startsWith(".")) continue;
        const routes: { target: string; conditionKey: string }[] = [];
        collectPackageExportRoutes(targetNode, [], routes);
        for (const r of routes) registerTarget("exports", subpath, r.conditionKey, r.target);
      }
    } else {
      const routes: { target: string; conditionKey: string }[] = [];
      collectPackageExportRoutes(exportsField, [], routes);
      for (const r of routes) registerTarget("exports", ".", r.conditionKey, r.target);
    }
  }

  for (const field of ["main", "module"] as const) {
    const val = parsed[field];
    if (typeof val === "string") registerTarget(field, ".", "", val);
  }

  return { pkgName, exact, targets, wildcards };
}

function discoverPackageMetadata(
  repo: RepoSnapshot,
  manifestOverrides?: ReadonlyMap<string, string | null>,
): PackageMetadata {
  const binsByDir = new Map<string, string[]>();
  const packageDirs = new Set<string>();
  const packageNameToDir = new Map<string, string>();
  const exportsByPkg = new Map<string, PackageExportIndex>();
  const crateDirs = new Set<string>();
  const pyPkgDirs = new Set<string>();
  const visitedPkgJson = new Set<string>();

  const processPackageJson = (path: string, text: string | undefined) => {
    const dir = dirname(path);
    packageDirs.add(dir);
    if (text === undefined) return;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.name === "string" && parsed.name.trim() !== "") {
        packageNameToDir.set(parsed.name.trim(), dir);
      }
      const bins: string[] = [];
      if (typeof parsed.bin === "string" && typeof parsed.name === "string") {
        bins.push(parsed.name.replace(/^@[^/]+\//, ""));
      } else if (parsed.bin && typeof parsed.bin === "object") {
        for (const key of Object.keys(parsed.bin as Record<string, unknown>)) bins.push(key);
      }
      if (bins.length > 0) binsByDir.set(dir, bins);
      const exportIndex = parsePackageExportIndex(dir, parsed);
      if (exportIndex.exact.size > 0 || exportIndex.targets.length > 0 || exportIndex.wildcards.length > 0) {
        exportsByPkg.set(dir, exportIndex);
      }
    } catch {
    }
  };

  for (const path of repo.listFiles()) {
    const base = basename(path);
    const dir = dirname(path);
    if (base === "Cargo.toml") {
      crateDirs.add(dir);
      continue;
    }
    if (base === "pyproject.toml" || base === "setup.py") {
      pyPkgDirs.add(dir);
      continue;
    }
    if (base !== "package.json") continue;
    visitedPkgJson.add(path);
    if (manifestOverrides?.has(path)) {
      const override = manifestOverrides.get(path);
      if (override !== null && override !== undefined) {
        processPackageJson(path, override);
      }
      continue;
    }
    processPackageJson(path, repo.readText(path));
  }

  if (manifestOverrides !== undefined) {
    for (const [path, override] of manifestOverrides) {
      if (visitedPkgJson.has(path) || basename(path) !== "package.json") continue;
      if (override !== null && override !== undefined) {
        processPackageJson(path, override);
      }
    }
  }

  return { binsByDir, packageDirs, packageNameToDir, exportsByPkg, crateDirs, pyPkgDirs };
}

function analyzeManifestDiffs(
  allDiffs: readonly FileDiff[],
  repo: RepoSnapshot,
): {
  readonly beforeOverrides: Map<string, string | null>;
  readonly changedExportDirs: Set<string>;
} {
  const beforeOverrides = new Map<string, string | null>();
  const changedExportDirs = new Set<string>();

  for (const file of allDiffs) {
    const isNewPkg = basename(file.path) === "package.json";
    const isOldPkg = file.oldPath !== null && basename(file.oldPath) === "package.json";
    if (!isNewPkg && !isOldPkg) continue;

    const newDir = dirname(file.path);
    const oldDir = file.oldPath !== null ? dirname(file.oldPath) : newDir;

    if (file.status === "added") {
      beforeOverrides.set(file.path, null);
      changedExportDirs.add(newDir);
      continue;
    }
    if (file.status === "deleted") {
      const beforeText = reconstructBeforeText(undefined, file);
      beforeOverrides.set(file.path, beforeText);
      changedExportDirs.add(newDir);
      continue;
    }
    if (file.status === "renamed") {
      const headText = repo.readText(file.path);
      const beforeText = reconstructBeforeText(headText, file);
      beforeOverrides.set(file.path, null);
      if (file.oldPath !== null) beforeOverrides.set(file.oldPath, beforeText);
      changedExportDirs.add(newDir);
      changedExportDirs.add(oldDir);
      continue;
    }

    const headText = repo.readText(file.path);
    const beforeText = reconstructBeforeText(headText, file);
    beforeOverrides.set(file.path, beforeText);
    if (headText === undefined || beforeText === null) {
      changedExportDirs.add(newDir);
      continue;
    }
    try {
      const beforeParsed = JSON.parse(beforeText) as Record<string, unknown>;
      const headParsed = JSON.parse(headText) as Record<string, unknown>;
      if (
        JSON.stringify(beforeParsed.exports) !== JSON.stringify(headParsed.exports) ||
        JSON.stringify(beforeParsed.main) !== JSON.stringify(headParsed.main) ||
        JSON.stringify(beforeParsed.module) !== JSON.stringify(headParsed.module)
      ) {
        changedExportDirs.add(newDir);
      }
    } catch {
      changedExportDirs.add(newDir);
    }
  }

  return { beforeOverrides, changedExportDirs };
}

function nearestDirInSet(filePath: string, dirs: ReadonlySet<string>): string | null {
  if (dirs.size === 0) return null;
  let dir = dirname(filePath);
  while (true) {
    if (dirs.has(dir)) return dir;
    if (dir === "") break;
    dir = dirname(dir);
  }
  return null;
}

function resolveExportEntryPoint(
  filePath: string,
  meta: PackageMetadata,
  changedManifestExportDirs: ReadonlySet<string>,
): { readonly pkgRoot: string; readonly reconcileKey: string | null; readonly explicitExport: boolean } {
  if (/\.go$/i.test(filePath)) {
    const dir = dirname(filePath);
    return { pkgRoot: `go:${dir}`, reconcileKey: `go:${dir}`, explicitExport: false };
  }

  const jsPkg = nearestDirInSet(filePath, meta.packageDirs);
  if (jsPkg !== null) {
    const idx = meta.exportsByPkg.get(jsPkg);
    const routes = new Set<string>();
    if (idx !== undefined) {
      const exactRoutes = idx.exact.get(filePath);
      if (exactRoutes !== undefined) {
        for (const r of exactRoutes) routes.add(r);
      }
      for (const rule of idx.wildcards) {
        if (
          filePath.length >= rule.prefix.length + rule.suffix.length &&
          filePath.startsWith(rule.prefix) &&
          filePath.endsWith(rule.suffix)
        ) {
          const stem = filePath.slice(rule.prefix.length, filePath.length - rule.suffix.length);
          const resolvedSub = rule.subpath.replace("*", stem);
          routes.add(`${rule.source}:${resolvedSub}:${rule.conditionKey}`);
        }
      }
    }
    const explicitExport = routes.size > 0;
    const reconcileKey =
      explicitExport && !changedManifestExportDirs.has(jsPkg)
        ? `npm:${jsPkg}::routes:${[...routes].sort().join("|")}`
        : null;
    return { pkgRoot: `npm:${jsPkg}`, reconcileKey, explicitExport };
  }

  const crateDir = nearestDirInSet(filePath, meta.crateDirs);
  if (crateDir !== null) {
    const modulePath = rustModulePath(relativeTo(crateDir, filePath));
    return {
      pkgRoot: `cargo:${crateDir}`,
      reconcileKey: modulePath === null ? null : `cargo:${crateDir}::${modulePath}`,
      explicitExport: false,
    };
  }

  const pyDir = nearestDirInSet(filePath, meta.pyPkgDirs);
  if (pyDir !== null) {
    return { pkgRoot: `py:${pyDir}`, reconcileKey: null, explicitExport: false };
  }

  const monorepoPkg = /^((?:packages|crates|apps|libs|modules)\/[^/]+)\//.exec(filePath);
  if (monorepoPkg) {
    return { pkgRoot: `dir:${monorepoPkg[1]!}`, reconcileKey: null, explicitExport: false };
  }

  return { pkgRoot: "root", reconcileKey: null, explicitExport: false };
}

function relativeTo(dir: string, filePath: string): string {
  return dir === "" || dir === "." ? filePath : filePath.slice(dir.length + 1);
}

function rustModulePath(rel: string): string | null {
  if (!rel.startsWith("src/") || !rel.endsWith(".rs")) return null;
  const parts = rel.slice(4, -3).split("/");
  if (parts.length === 1 && (parts[0] === "lib" || parts[0] === "main")) return "crate";
  if (parts[parts.length - 1] === "mod") parts.pop();
  return parts.length === 0 ? null : `crate::${parts.join("::")}`;
}

function packageBinForFile(filePath: string, binsByDir: ReadonlyMap<string, string[]>): string | null {
  let dir = dirname(filePath);
  while (true) {
    const bins = binsByDir.get(dir);
    if (bins !== undefined && bins.length > 0) return bins[0]!;
    if (dir === "") break;
    dir = dirname(dir);
  }
  return null;
}

const GENERIC_FLAGS = new Set([
  "--help",
  "--version",
  "--all",
  "--yes",
  "--force",
  "--quiet",
  "--verbose",
  "--debug",
  "--output",
  "--name",
  "--namespace",
  "--file",
  "--input",
  "--format",
  "--dry-run",
  "--timeout",
  "--server",
]);

export function reconstructBeforeText(headText: string | undefined, file: FileDiff): string | null {
  if (file.status === "added") return "";
  if (file.status === "deleted") {
    if (file.hunks.length === 0) return null;
    return file.hunks
      .flatMap((h) => h.lines.filter((l) => l.kind !== "add").map((l) => l.text))
      .join("\n");
  }
  if (headText === undefined) return null;
  if (file.hunks.length === 0) return headText;

  const headLines = headText.replace(/\r\n/g, "\n").split("\n");
  const sortedHunks = [...file.hunks].sort((a, b) => a.newStart - b.newStart);
  const out: string[] = [];
  let cursor = 0;

  const matchesAt = (startIdx: number, expected: readonly string[]): boolean => {
    if (startIdx < 0 || startIdx + expected.length > headLines.length) return false;
    for (let i = 0; i < expected.length; i++) {
      if (headLines[startIdx + i] !== expected[i]) return false;
    }
    return true;
  };

  for (const hunk of sortedHunks) {
    const newSide = hunk.lines.filter((l) => l.kind !== "remove").map((l) => l.text);
    const oldSide = hunk.lines.filter((l) => l.kind !== "add").map((l) => l.text);
    const targetStart = Math.max(cursor, hunk.newStart - 1);

    let matchPos = -1;
    if (newSide.length === 0) {
      matchPos = Math.min(headLines.length, targetStart);
    } else if (matchesAt(targetStart, newSide)) {
      matchPos = targetStart;
    } else {
      for (let i = cursor; i <= headLines.length - newSide.length; i++) {
        if (matchesAt(i, newSide)) {
          matchPos = i;
          break;
        }
      }
    }

    if (matchPos === -1) return null;
    for (let i = cursor; i < matchPos; i++) out.push(headLines[i]!);
    for (const line of oldSide) out.push(line);
    cursor = matchPos + newSide.length;
  }
  for (let i = cursor; i < headLines.length; i++) out.push(headLines[i]!);
  return out.join("\n");
}

function fileBaseBinAndPathCommand(
  filePath: string,
  binsByDir: ReadonlyMap<string, string[]>,
): { effectiveBin: string | null; pathCommand: string | null } {
  const bin = packageBinForFile(filePath, binsByDir);
  const parts = filePath.split("/");
  const cmdDirIdx = parts.indexOf("cmd");
  const goBin =
    cmdDirIdx !== -1 && cmdDirIdx + 1 < parts.length && !parts[cmdDirIdx + 1]!.includes(".")
      ? parts[cmdDirIdx + 1]!
      : null;
  const effectiveBin = bin ?? goBin;

  const commandsIdx = parts.findIndex((p) => p === "commands" || p === "subcommands");
  let pathCommand: string | null = null;
  if (commandsIdx !== -1 && commandsIdx + 1 < parts.length) {
    const sub = stripExt(parts.at(-1)!).replace(/_/g, " ");
    if (sub !== "index" && sub !== "main" && sub !== "root") {
      pathCommand = effectiveBin ? `${effectiveBin} ${sub}` : sub;
    }
  }
  return { effectiveBin, pathCommand };
}

interface CommandVarBinding {
  readonly parentVar: string | null;
  readonly commands: readonly string[];
  readonly line: number;
}

interface JsCodeScan {
  readonly clean: string;
  readonly matchingOpen: ReadonlyMap<number, number>;
  readonly matchingClose: ReadonlyMap<number, number>;
}

function scanJsCode(text: string): JsCodeScan {
  const chars = text.split("");
  const matchingOpen = new Map<number, number>();
  const matchingClose = new Map<number, number>();
  const parenStack: number[] = [];

  const blankRange = (start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
    }
  };

  let i = 0;
  const skipString = (start: number): number => {
    const quote = text[start]!;
    let k = start + 1;
    while (k < text.length) {
      const ch = text[k]!;
      if (ch === "\\") {
        k += 2;
        continue;
      }
      if (quote === "`" && ch === "$" && text[k + 1] === "{") {
        let braceDepth = 1;
        k += 2;
        while (k < text.length && braceDepth > 0) {
          const inner = text[k]!;
          if (inner === '"' || inner === "'" || inner === "`") {
            k = skipString(k);
            continue;
          }
          if (inner === "/" && text[k + 1] === "/") {
            const nl = text.indexOf("\n", k + 2);
            const end = nl === -1 ? text.length : nl;
            blankRange(k, end);
            k = end;
            continue;
          }
          if (inner === "/" && text[k + 1] === "*") {
            const close = text.indexOf("*/", k + 2);
            const end = close === -1 ? text.length : close + 2;
            blankRange(k, end);
            k = end;
            continue;
          }
          if (inner === "{") braceDepth += 1;
          else if (inner === "}") braceDepth -= 1;
          k += 1;
        }
        continue;
      }
      if (ch === quote) return k + 1;
      k += 1;
    }
    return text.length;
  };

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
      i = skipString(i);
      continue;
    }
    if (ch === "(") {
      parenStack.push(i);
    } else if (ch === ")" && parenStack.length > 0) {
      const open = parenStack.pop()!;
      matchingOpen.set(i, open);
      matchingClose.set(open, i);
    }
    i += 1;
  }

  return { clean: chars.join(""), matchingOpen, matchingClose };
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractFirstCommandName(clean: string, openParen: number, closeParen: number): string | null {
  let i = openParen + 1;
  while (i < closeParen && /\s/.test(clean[i]!)) i += 1;
  const quote = clean[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  i += 1;
  while (i < closeParen) {
    const ch = clean[i]!;
    if (ch === "\\") {
      if (i + 1 < closeParen) {
        value += clean[i + 1]!;
        i += 2;
        continue;
      }
      return null;
    }
    if (quote === "`" && ch === "$" && clean[i + 1] === "{") return null;
    if (ch === quote) break;
    value += ch;
    i += 1;
  }
  const m = /^([a-zA-Z0-9_-]+)/.exec(value.trim());
  return m ? m[1]! : null;
}

function skipWsForward(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

function skipWsBackward(text: string, pos: number): number {
  let i = pos;
  while (i >= 0 && /\s/.test(text[i]!)) i -= 1;
  return i;
}

function readIdentForward(text: string, pos: number): { name: string; end: number } | null {
  if (pos >= text.length || !/[A-Za-z_$]/.test(text[pos]!)) return null;
  let end = pos + 1;
  while (end < text.length && /[A-Za-z0-9_$]/.test(text[end]!)) end += 1;
  return { name: text.slice(pos, end), end };
}

function readIdentBackward(text: string, endPos: number): { name: string; start: number } | null {
  if (endPos < 0 || !/[A-Za-z0-9_$]/.test(text[endPos]!)) return null;
  let start = endPos;
  while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1]!)) start -= 1;
  if (!/[A-Za-z_$]/.test(text[start]!)) return null;
  return { name: text.slice(start, endPos + 1), start };
}

function collectCommandVarBindings(scan: JsCodeScan): {
  bindings: Map<string, CommandVarBinding[]>;
  parentReceivers: Set<string>;
} {
  const { clean, matchingClose } = scan;
  const bindings = new Map<string, CommandVarBinding[]>();
  const parentReceivers = new Set<string>();

  const pushBinding = (varName: string, binding: CommandVarBinding) => {
    const list = bindings.get(varName) ?? [];
    list.push(binding);
    bindings.set(varName, list);
  };

  for (const m of clean.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.command\s*\(/g)) {
    parentReceivers.add(m[1]!);
  }

  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of clean.matchAll(declRe)) {
    const varName = m[1]!;
    let i = skipWsForward(clean, m.index! + m[0].length);
    if (clean[i] === ":") {
      let depth = 0;
      i += 1;
      while (i < clean.length) {
        const ch = clean[i]!;
        if (ch === "(" || ch === "{" || ch === "[" || ch === "<") depth += 1;
        else if (ch === ")" || ch === "}" || ch === "]" || (ch === ">" && clean[i - 1] !== "=")) {
          depth = Math.max(0, depth - 1);
        } else if (ch === "=" && clean[i + 1] !== "=" && clean[i + 1] !== ">" && depth === 0) {
          break;
        } else if ((ch === ";" || ch === "\n") && depth === 0) {
          break;
        }
        i += 1;
      }
    }
    if (clean[i] !== "=" || clean[i + 1] === "=" || clean[i + 1] === ">") continue;
    let pos = skipWsForward(clean, i + 1);
    const line = lineNumberAtOffset(clean, m.index!);

    let parentVar: string | null = null;
    let isNewCommand = false;
    const commands: string[] = [];

    const firstId = readIdentForward(clean, pos);
    if (firstId === null) continue;
    if (firstId.name === "new") {
      const ctorPos = skipWsForward(clean, firstId.end);
      const ctorId = readIdentForward(clean, ctorPos);
      if (ctorId === null || ctorId.name !== "Command") continue;
      const openPos = skipWsForward(clean, ctorId.end);
      if (clean[openPos] !== "(") continue;
      const closePos = matchingClose.get(openPos);
      if (closePos === undefined) continue;
      isNewCommand = true;
      const rootName = extractFirstCommandName(clean, openPos, closePos);
      if (rootName !== null) commands.push(rootName);
      pos = closePos + 1;
    } else {
      parentVar = firstId.name;
      pos = firstId.end;
    }

    while (pos < clean.length) {
      const dotPos = skipWsForward(clean, pos);
      if (clean[dotPos] !== ".") break;
      const methodStart = skipWsForward(clean, dotPos + 1);
      const methodId = readIdentForward(clean, methodStart);
      if (methodId === null) break;
      const openPos = skipWsForward(clean, methodId.end);
      if (clean[openPos] !== "(") break;
      const closePos = matchingClose.get(openPos);
      if (closePos === undefined) break;
      if (methodId.name === "command") {
        const sub = extractFirstCommandName(clean, openPos, closePos);
        if (sub !== null) commands.push(sub);
      }
      pos = closePos + 1;
    }

    if (isNewCommand) {
      pushBinding(varName, { parentVar: null, commands, line });
      if (commands.length === 0) parentReceivers.add(varName);
    } else if (parentVar !== null && (commands.length > 0 || bindings.has(parentVar))) {
      pushBinding(varName, { parentVar, commands, line });
      if (commands.length > 0) parentReceivers.add(parentVar);
    }
  }

  return { bindings, parentReceivers };
}

function resolveCommandVarChain(
  varName: string,
  bindings: ReadonlyMap<string, readonly CommandVarBinding[]>,
  atLine: number,
): { chain: string[]; found: boolean } {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | null = varName;
  let found = false;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const list = bindings.get(current);
    if (list === undefined || list.length === 0) break;
    let chosen: CommandVarBinding | undefined;
    for (const candidate of list) {
      if (candidate.line <= atLine) chosen = candidate;
    }
    if (chosen === undefined) break;
    found = true;
    chain.unshift(...chosen.commands);
    current = chosen.parentVar;
  }
  return { chain, found };
}

function resolveCommanderChainAt(
  scan: JsCodeScan,
  dotPos: number,
): { rootVar: string | null; isNewCommand: boolean; chainCommands: string[] } {
  const { clean, matchingOpen } = scan;
  const chainCommands: string[] = [];
  let pos = dotPos - 1;

  while (pos >= 0) {
    pos = skipWsBackward(clean, pos);
    if (pos < 0) break;

    if (clean[pos] === ")") {
      const open = matchingOpen.get(pos);
      if (open === undefined) break;
      const idEnd = skipWsBackward(clean, open - 1);
      const id = readIdentBackward(clean, idEnd);
      if (id === null) break;
      const beforeId = skipWsBackward(clean, id.start - 1);
      if (beforeId >= 0 && clean[beforeId] === ".") {
        if (id.name === "command") {
          const sub = extractFirstCommandName(clean, open, pos);
          if (sub !== null) chainCommands.unshift(sub);
        }
        pos = beforeId - 1;
        continue;
      }
      if (id.name === "Command" && beforeId >= 2) {
        const kw = readIdentBackward(clean, beforeId);
        if (kw !== null && kw.name === "new") {
          const rootName = extractFirstCommandName(clean, open, pos);
          if (rootName !== null) chainCommands.unshift(rootName);
          return { rootVar: null, isNewCommand: true, chainCommands };
        }
      }
      return { rootVar: null, isNewCommand: false, chainCommands };
    }

    const id = readIdentBackward(clean, pos);
    if (id !== null) {
      return { rootVar: id.name, isNewCommand: false, chainCommands };
    }
    break;
  }

  return { rootVar: null, isNewCommand: false, chainCommands };
}

function joinBinAndChain(effectiveBin: string | null, chain: readonly string[]): string | null {
  const cleaned = chain.filter((s) => s !== "");
  if (cleaned.length === 0) return effectiveBin;
  if (effectiveBin !== null && cleaned[0]!.toLowerCase() !== effectiveBin.toLowerCase()) {
    return `${effectiveBin} ${cleaned.join(" ")}`;
  }
  return cleaned.join(" ");
}

export function resolveCommandAtLine(
  filePath: string,
  fileContent: string | undefined,
  targetLine: number | null,
  binsByDir: ReadonlyMap<string, string[]>,
): string | null {
  const { effectiveBin, pathCommand } = fileBaseBinAndPathCommand(filePath, binsByDir);
  if (fileContent === undefined || targetLine === null || targetLine < 1) {
    return inferCommandName(filePath, fileContent, binsByDir);
  }

  const lines = fileContent.split("\n");
  const idx = Math.min(lines.length - 1, targetLine - 1);

  let lineStart = 0;
  for (let i = 0; i < idx; i++) lineStart += lines[i]!.length + 1;
  const lineEnd = lineStart + lines[idx]!.length;

  const scan = scanJsCode(fileContent);
  const cleanLine = scan.clean.slice(lineStart, lineEnd);
  if (!/^\s*@/.test(cleanLine)) {
    const optDot = /\.(?:option|requiredOption|addOption|flag)\s*\(/.exec(cleanLine);
    if (optDot) {
      const { bindings, parentReceivers } = collectCommandVarBindings(scan);
      const chainInfo = resolveCommanderChainAt(scan, lineStart + optDot.index);
      const resolvedVar =
        chainInfo.rootVar !== null
          ? resolveCommandVarChain(chainInfo.rootVar, bindings, targetLine)
          : { chain: [], found: false };
      const fullChain = [...resolvedVar.chain, ...chainInfo.chainCommands];
      if (fullChain.length > 0) {
        return joinBinAndChain(effectiveBin, fullChain);
      }
      if (
        chainInfo.isNewCommand ||
        resolvedVar.found ||
        (chainInfo.rootVar !== null && parentReceivers.has(chainInfo.rootVar))
      ) {
        return effectiveBin;
      }
      if (chainInfo.rootVar !== null) {
        return pathCommand ?? effectiveBin;
      }
    }
  }

  const stop = Math.max(0, idx - 120);
  for (let i = idx; i >= stop; i--) {
    const line = lines[i]!;

    const cobra = /\bUse\s*:\s*"([a-zA-Z0-9_-]+)/.exec(line);
    if (cobra) {
      const sub = cobra[1]!;
      const base = pathCommand ?? effectiveBin;
      if (base === null) return sub;
      const baseWords = base.toLowerCase().split(/\s+/);
      if (baseWords.includes(sub.toLowerCase())) return base;
      return `${base} ${sub}`;
    }

    const pyCmd = /^\s*@[A-Za-z_]\w*\.command\(\s*["']([a-zA-Z0-9_-]+)["']/.exec(line);
    if (pyCmd) return joinBinAndChain(effectiveBin, [pyCmd[1]!]);

    if (i < idx && /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+|func\s+|def\s+)/.test(line)) {
      break;
    }
  }

  return inferCommandName(filePath, fileContent, binsByDir);
}

export function inferCommandName(
  filePath: string,
  fileContent: string | undefined,
  binsByDir: ReadonlyMap<string, string[]>,
): string | null {
  const { effectiveBin, pathCommand } = fileBaseBinAndPathCommand(filePath, binsByDir);
  if (pathCommand !== null) return pathCommand;

  if (fileContent !== undefined) {
    const cmdMatches = [...fileContent.matchAll(/\.command\(\s*["'`]([a-zA-Z0-9_-]+)/g)];
    if (cmdMatches.length === 1) {
      return joinBinAndChain(effectiveBin, [cmdMatches[0]![1]!]);
    }
    const cobraMatches = [...fileContent.matchAll(/\bUse\s*:\s*"([a-zA-Z0-9_-]+(?:\s+[a-zA-Z0-9_-]+)?)/g)];
    if (cobraMatches.length === 1) {
      const sub = cobraMatches[0]![1]!.trim();
      return effectiveBin && !sub.toLowerCase().startsWith(effectiveBin.toLowerCase()) ? `${effectiveBin} ${sub}` : sub;
    }
    const usageMatch = /^\s*(?:export\s+)?(?:const|let|var)?\s*USAGE\s*=\s*["'`]([a-zA-Z0-9_-]+(?:\s+[a-zA-Z0-9_-]+)?)/m.exec(fileContent);
    if (usageMatch) {
      const candidate = usageMatch[1]!.trim();
      if (effectiveBin === null || candidate.toLowerCase().startsWith(effectiveBin.toLowerCase())) {
        return candidate;
      }
    }
  }
  return effectiveBin;
}

interface FlagDeclaration {
  readonly flag: string;
  readonly spellings?: readonly string[];
  readonly command: string | null;
  readonly enclosingFunc: string | null;
  readonly receiver?: string;
  readonly description: string | null;
  readonly defaultValue: string | null;
  readonly startLine: number;
  readonly endLine: number;
  readonly rawLine: string;
}

function findEnclosingFuncName(lines: readonly string[], idx: number): string | null {
  const stop = Math.max(0, idx - 120);
  for (let i = idx; i >= stop; i--) {
    const line = lines[i]!;
    const goFunc = /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*\(/.exec(line);
    if (goFunc) return goFunc[1]!;
    const jsFunc = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line);
    if (jsFunc) return jsFunc[1]!;
    const pyFunc = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (pyFunc) return pyFunc[1]!;
  }
  return null;
}

const FLAG_CALL_OPEN_RE = new RegExp(
  `(?:\\.(?:option|requiredOption|addOption|flag)|\\bnew\\s+Option|add_argument|click\\.option|typer\\.Option|\\bflag\\.(?:${GO_FLAG_METHOD_NAMES})|(?:Persistent)?Flags\\(\\)\\.(?:${GO_FLAG_METHOD_NAMES})|\\bpflag\\.(?:${GO_FLAG_METHOD_NAMES}))\\s*\\(`,
);

export function collectGoPackageContext(
  filePath: string,
  repo: RepoSnapshot,
  textOverrides?: ReadonlyMap<string, string | null>,
): GoPackageContext | undefined {
  if (!/\.go$/i.test(filePath)) return undefined;
  const dir = dirname(filePath);
  const siblingTexts: string[] = [];
  const visited = new Set<string>([filePath]);

  for (const f of repo.listFiles()) {
    if (visited.has(f) || dirname(f) !== dir || !/\.go$/i.test(f) || /_test\.go$/i.test(f)) continue;
    visited.add(f);
    if (textOverrides?.has(f)) {
      const overridden = textOverrides.get(f);
      if (overridden !== null && overridden !== undefined && overridden !== "") siblingTexts.push(overridden);
      continue;
    }
    const text = repo.readText(f);
    if (text !== undefined) siblingTexts.push(text);
  }
  if (textOverrides !== undefined) {
    for (const [f, overridden] of textOverrides) {
      if (visited.has(f) || dirname(f) !== dir || !/\.go$/i.test(f) || /_test\.go$/i.test(f)) continue;
      if (overridden !== null && overridden !== "") siblingTexts.push(overridden);
    }
  }
  return siblingTexts.length > 0 ? extractGoPackageContext(siblingTexts) : undefined;
}

export function collectGoFlagSetReceivers(
  filePath: string,
  texts: readonly (string | null | undefined)[],
  repo?: RepoSnapshot,
): Set<string> {
  const receivers = new Set<string>();
  if (!/\.go$/i.test(filePath)) return receivers;
  for (const text of texts) {
    if (text === null || text === undefined) continue;
    for (const r of extractGoFlagSetReceivers(text)) receivers.add(r);
  }
  if (repo !== undefined) {
    const pkgCtx = collectGoPackageContext(filePath, repo);
    if (pkgCtx !== undefined) {
      for (const [name, binding] of pkgCtx.packageVars) {
        if (binding.isFlagSet) receivers.add(name);
      }
    }
  }
  return receivers;
}

function stripInlineLineComment(line: string): string {
  let inQuote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
    } else if (ch === "/" && line[i + 1] === "/" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function collectBalancedCall(lines: readonly string[], startIdx: number): { joined: string; endIdx: number } {
  const parts: string[] = [];
  let depth = 0;
  let sawOpen = false;
  let endIdx = startIdx;
  const maxLines = Math.min(lines.length, startIdx + 24);

  for (let i = startIdx; i < maxLines; i++) {
    const stripped = stripInlineLineComment(lines[i]!).trim();
    if (stripped !== "") parts.push(stripped);
    endIdx = i;
    let inQuote: string | null = null;
    for (let j = 0; j < stripped.length; j++) {
      const ch = stripped[j]!;
      if (inQuote !== null) {
        if (ch === "\\") j += 1;
        else if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") inQuote = ch;
      else if (ch === "(") {
        depth += 1;
        sawOpen = true;
      } else if (ch === ")") {
        depth -= 1;
        if (sawOpen && depth <= 0) {
          return { joined: parts.join(" "), endIdx };
        }
      }
    }
  }
  return { joined: parts.join(" "), endIdx };
}

function extractFlagDeclarations(
  filePath: string,
  text: string,
  binsByDir: ReadonlyMap<string, string[]>,
  goPkgContext?: GoPackageContext,
): FlagDeclaration[] {
  if (isStylesheet(filePath)) return [];
  const lines = text.split("\n");
  const decls: FlagDeclaration[] = [];
  const seen = new Set<string>();

  const record = (decl: FlagDeclaration) => {
    const key = `${decl.command ?? ""}::${decl.flag}`;
    if (seen.has(key)) return;
    seen.add(key);
    decls.push(decl);
  };

  if (/\.go$/i.test(filePath)) {
    for (const call of extractGoFlagsFromText(text, goPkgContext)) {
      const command = resolveCommandAtLine(filePath, text, call.startLine, binsByDir);
      const enclosingFunc = findEnclosingFuncName(lines, call.startLine - 1);
      const { description, defaultValue } = extractFlagDescriptionAndDefault(
        call.rawCall,
        call.flag,
        call.shorthand !== null,
      );
      record({
        flag: call.flag,
        spellings: call.spellings,
        command,
        enclosingFunc,
        receiver: call.receiver,
        description,
        defaultValue,
        startLine: call.startLine,
        endLine: call.endLine,
        rawLine: call.rawCall,
      });
    }
    return decls;
  }

  const idOpts = {
    flags: "definitions" as const,
    excludeStandardEnv: true,
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const stripped = stripInlineLineComment(rawLine);
    if (stripped.trim() === "") continue;

    if (FLAG_CALL_OPEN_RE.test(stripped)) {
      const { joined, endIdx } = collectBalancedCall(lines, i);
      const ids = extractIdentifiers(joined, idOpts).filter((id) => id.kind === "flag");
      if (ids.length > 0) {
        const cliSpellings = extractCliOptionSpellingsFromLines([joined]);
        const command = resolveCommandAtLine(filePath, text, i + 1, binsByDir);
        const enclosingFunc = findEnclosingFuncName(lines, i);
        for (const id of ids) {
          const { description, defaultValue } = extractFlagDescriptionAndDefault(joined, id.name);
          const spellings = cliSpellings.get(id.name);
          record({
            flag: id.name,
            ...(spellings !== undefined && spellings.length > 1 ? { spellings } : {}),
            command,
            enclosingFunc,
            description,
            defaultValue,
            startLine: i + 1,
            endLine: endIdx + 1,
            rawLine: joined,
          });
        }
        i = endIdx;
        continue;
      }
    }

    const parseArgsHead = /^\s*(?:["']([a-z][a-z0-9-]*)["']|([a-z][a-z0-9-]*))\s*:\s*\{/.exec(stripped);
    if (parseArgsHead) {
      const optName = parseArgsHead[1] ?? parseArgsHead[2]!;
      const block = lines.slice(i, Math.min(lines.length, i + 6)).map(stripInlineLineComment).join(" ");
      if (optName.length >= 2 && /\btype\s*:\s*["'](?:string|boolean)["']/.test(block)) {
        const flagName = `--${optName}`;
        const command = resolveCommandAtLine(filePath, text, i + 1, binsByDir);
        const enclosingFunc = findEnclosingFuncName(lines, i);
        const { description, defaultValue } = extractFlagDescriptionAndDefault(block, flagName);
        record({
          flag: flagName,
          command,
          enclosingFunc,
          description,
          defaultValue,
          startLine: i + 1,
          endLine: i + 1,
          rawLine: rawLine.trim(),
        });
        continue;
      }
    }

    const ids = extractIdentifiers(stripped, idOpts).filter((id) => id.kind === "flag");
    if (ids.length > 0) {
      const command = resolveCommandAtLine(filePath, text, i + 1, binsByDir);
      const enclosingFunc = findEnclosingFuncName(lines, i);
      for (const id of ids) {
        const { description, defaultValue } = extractFlagDescriptionAndDefault(stripped, id.name);
        record({
          flag: id.name,
          command,
          enclosingFunc,
          description,
          defaultValue,
          startLine: i + 1,
          endLine: i + 1,
          rawLine: rawLine.trim(),
        });
      }
    }
  }
  return decls;
}

function collectSiblingFlags(
  filePath: string,
  command: string | null,
  enclosingFunc: string | null,
  receiver: string | undefined,
  afterDecls: readonly FlagDeclaration[],
  repo: RepoSnapshot,
  exclude: ReadonlySet<string>,
): {
  readonly siblings: string[];
  readonly siblingSpellings: Record<string, readonly string[]>;
  readonly helperScoped: boolean;
} {
  const isGoFile = /\.go$/i.test(filePath);
  const sameCommand = new Set<string>();
  const spellingsByFlag = new Map<string, Set<string>>();
  const recordFlag = (flag: string, spellings?: readonly string[]) => {
    sameCommand.add(flag);
    if (isGoFile && spellings !== undefined && spellings.length > 0) {
      const set = spellingsByFlag.get(flag) ?? new Set<string>();
      for (const sp of spellings) set.add(sp);
      spellingsByFlag.set(flag, set);
    }
  };
  const buildResult = (flags: Iterable<string>, helperScoped = false) => {
    const siblings = [...flags].sort();
    const siblingSpellings: Record<string, readonly string[]> = {};
    for (const f of siblings) {
      const sp = spellingsByFlag.get(f);
      if (sp !== undefined && (sp.size > 1 || !sp.has(f))) {
        siblingSpellings[f] = [...sp];
      }
    }
    return { siblings, siblingSpellings, helperScoped };
  };

  const distinctCommands = new Set(afterDecls.map((d) => d.command ?? ""));
  const groupOf = (func: string | null, recv: string | undefined) => `${func ?? ""}\0${recv ?? ""}`;
  const distinctGroups = new Set(afterDecls.filter((d) => d.enclosingFunc !== null).map((d) => groupOf(d.enclosingFunc, d.receiver)));
  const group = groupOf(enclosingFunc, receiver);

  if (enclosingFunc !== null && distinctGroups.size > 1 && distinctCommands.size <= 1) {
    const sameFunc = new Set<string>();
    for (const decl of afterDecls) {
      if (exclude.has(decl.flag)) continue;
      if (groupOf(decl.enclosingFunc, decl.receiver) === group) {
        sameFunc.add(decl.flag);
        if (isGoFile && decl.spellings !== undefined && decl.spellings.length > 0) {
          const set = spellingsByFlag.get(decl.flag) ?? new Set<string>();
          for (const sp of decl.spellings) set.add(sp);
          spellingsByFlag.set(decl.flag, set);
        }
      }
    }
    return buildResult(sameFunc, true);
  }

  for (const decl of afterDecls) {
    if (exclude.has(decl.flag)) continue;
    if (command === null || decl.command === command || distinctCommands.size <= 1) {
      recordFlag(decl.flag, decl.spellings);
    }
  }
  const distinctiveInCommand = [...sameCommand].filter((f) => !GENERIC_FLAGS.has(f));
  if (distinctiveInCommand.length >= 2 || distinctCommands.size > 1) {
    return buildResult(sameCommand);
  }
  const dir = dirname(filePath);
  if (/(?:^|\/)(?:commands|subcommands)(?:\/|$)/.test(dir)) {
    for (const f of repo.listFiles()) {
      if (f !== filePath && dirname(f) === dir && /\.(?:[cm]?[jt]sx?|go|rs|py|sh)$/i.test(f)) {
        const text = repo.readText(f);
        if (text === undefined) continue;
        if (/\.go$/i.test(f)) {
          for (const call of extractGoFlagsFromText(text, collectGoPackageContext(f, repo))) {
            if (!exclude.has(call.flag)) recordFlag(call.flag, call.spellings);
          }
        } else {
          for (const id of extractIdentifiersFromLines(text.split("\n"), {
            flags: "definitions",
            excludeStandardEnv: true,
          })) {
            if (id.kind === "flag" && !exclude.has(id.name)) recordFlag(id.name);
          }
        }
      }
    }
  }
  return buildResult(sameCommand);
}

function collectSiblingEnvs(
  filePath: string,
  repo: RepoSnapshot,
  exclude: ReadonlySet<string>,
): string[] {
  const text = repo.readText(filePath);
  if (text === undefined) return [];
  const siblings = new Set<string>();
  for (const id of extractIdentifiersFromLines(text.split("\n"), { flags: "none", excludeStandardEnv: true })) {
    if (id.kind === "env" && !exclude.has(id.name)) siblings.add(id.name);
  }
  return [...siblings].sort();
}

function extractFlagDescriptionAndDefault(
  line: string,
  flagName: string,
  goHasShorthand = false,
): { description: string | null; defaultValue: string | null } {
  const bare = flagName.replace(/^--/, "");
  if (goHasShorthand) {
    const goMatchP = new RegExp(
      `"${escapeRegExp(bare)}"\\s*,\\s*"[^"]*"\\s*,\\s*(?:"([^"]*)"|([0-9]+|true|false)|[A-Za-z_][\\w.]*(?:\\([^)]*\\))?)\\s*,\\s*((?:"(?:[^"\\\\]|\\\\.)*"(?:\\s*\\+\\s*"(?:[^"\\\\]|\\\\.)*")*))`,
    ).exec(line);
    if (goMatchP) {
      const joinedDesc = [...goMatchP[3]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).join("");
      return { description: joinedDesc || null, defaultValue: goMatchP[1] ?? goMatchP[2] ?? null };
    }
  }
  const goMatch = new RegExp(
    `"${escapeRegExp(bare)}"\\s*,\\s*(?:"([^"]*)"|([0-9]+|true|false)|[A-Za-z_][\\w.]*(?:\\([^)]*\\))?)\\s*,\\s*((?:"(?:[^"\\\\]|\\\\.)*"(?:\\s*\\+\\s*"(?:[^"\\\\]|\\\\.)*")*))`,
  ).exec(line);
  if (goMatch) {
    const joinedDesc = [...goMatch[3]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).join("");
    return { description: joinedDesc || null, defaultValue: goMatch[1] ?? goMatch[2] ?? null };
  }
  const cmdMatch = new RegExp(
    `["'\`][^"'\`]*${escapeRegExp(flagName)}[^"'\`]*["'\`]\\s*,\\s*["'\`]([^"'\`]+)["'\`](?:\\s*,\\s*["'\`]([^"'\`]+)["'\`])?`,
  ).exec(line);
  if (cmdMatch) {
    return { description: cmdMatch[1]!, defaultValue: cmdMatch[2] ?? null };
  }
  const defMatch = /\bdefault\s*:\s*(?:["']([^"']+)["']|(\d+|true|false))/.exec(line);
  return { description: null, defaultValue: defMatch?.[1] ?? defMatch?.[2] ?? null };
}

export function isNonProductAssetPath(path: string): boolean {
  return (
    /(?:^|\/)(?:examples?|demos?|samples?|templates?|template-[^/]+|starters?|scaffolds?|benchmarks?|fixtures?)(?:\/|$)/i.test(
      path,
    ) || /(?:^|\/)\.[^/]+\//.test(path)
  );
}

function parsePackageScripts(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (text === undefined) return out;
  try {
    const parsed = JSON.parse(text) as { scripts?: unknown };
    if (parsed.scripts && typeof parsed.scripts === "object") {
      for (const [k, v] of Object.entries(parsed.scripts as Record<string, unknown>)) {
        if (typeof v === "string") out.set(k, v);
      }
    }
  } catch {
  }
  return out;
}

const SCRIPT_ENTRY_RE = /^\s*"([a-zA-Z0-9:_-]+)"\s*:\s*"([^"]+)"/;

function extractScriptChanges(file: FileDiff, repo: RepoSnapshot): SurfaceChange[] {
  if (basename(file.path) !== "package.json") return [];
  if (isNonProductAssetPath(file.path)) return [];
  const headScripts = parsePackageScripts(repo.readText(file.path));
  const removed = new Map<string, string>();
  const added = new Map<string, string>();
  for (const hunk of file.hunks) {
    let inScripts = hunk.lines.some((l) => /"scripts"\s*:/.test(l.text));
    for (const line of hunk.lines) {
      if (/"scripts"\s*:/.test(line.text)) {
        inScripts = true;
        continue;
      }
      if (inScripts && /^\s*\}/.test(line.text)) {
        inScripts = false;
        continue;
      }
      const m = SCRIPT_ENTRY_RE.exec(line.text);
      if (!m) continue;
      const [key, cmd] = [m[1]!, m[2]!];
      const likelyScript = inScripts || headScripts.has(key);
      if (!likelyScript) continue;
      if (key === "version" || key === "name" || key === "description" || key === "main" || key === "type" || key === "license") continue;
      if (line.kind === "remove") removed.set(key, cmd);
      else if (line.kind === "add") added.set(key, cmd);
    }
  }

  const out: SurfaceChange[] = [];
  const allHeadNames = [...headScripts.keys()].sort();
  const removedOnly: [string, string][] = [];
  const addedOnly: [string, string][] = [];

  for (const [name, oldCmd] of removed) {
    const newCmd = added.get(name);
    if (newCmd !== undefined) {
      if (newCmd !== oldCmd) {
        out.push({
          kind: "script_or_command_changed",
          file: file.path,
          change_type: "modified",
          old_name: name,
          new_name: name,
          old_command: oldCmd,
          new_command: newCmd,
          command_prefix: "npm run",
          siblings: allHeadNames.filter((n) => n !== name),
        });
      }
    } else if (!headScripts.has(name)) {
      removedOnly.push([name, oldCmd]);
    }
  }
  for (const [name, newCmd] of added) {
    if (!removed.has(name)) addedOnly.push([name, newCmd]);
  }

  if (removedOnly.length === 1 && addedOnly.length === 1) {
    const [oldName, oldCmd] = removedOnly[0]!;
    const [newName, newCmd] = addedOnly[0]!;
    out.push({
      kind: "script_or_command_changed",
      file: file.path,
      change_type: "renamed",
      old_name: oldName,
      new_name: newName,
      old_command: oldCmd,
      new_command: newCmd,
      command_prefix: "npm run",
      siblings: allHeadNames.filter((n) => n !== newName),
    });
  } else {
    for (const [oldName, oldCmd] of removedOnly) {
      out.push({
        kind: "script_or_command_changed",
        file: file.path,
        change_type: "removed",
        old_name: oldName,
        new_name: null,
        old_command: oldCmd,
        new_command: null,
        command_prefix: "npm run",
        siblings: allHeadNames,
      });
    }
    for (const [newName, newCmd] of addedOnly) {
      out.push({
        kind: "script_or_command_changed",
        file: file.path,
        change_type: "added",
        old_name: null,
        new_name: newName,
        old_command: null,
        new_command: newCmd,
        command_prefix: "npm run",
        siblings: allHeadNames.filter((n) => n !== newName),
      });
    }
  }
  return out;
}

const CODE_EXPORT_PATTERNS: readonly RegExp[] = [
  /^\s*export\s+(?:async\s+)?(?:function|class|const|let|type|interface|enum)\s+([A-Za-z_$][\w$]{2,})/,
  /^func\s+([A-Z][\w]{2,})\s*\(/,
  /^type\s+([A-Z][\w]{2,})\s+(?:struct|interface)\b/,
  /^pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([a-zA-Z_][\w]{2,})/,
];

const REGISTERED_SURFACE_PATTERNS: readonly RegExp[] = [
  /\.(?:tool|registerTool)\(\s*["']([a-zA-Z0-9_:-]{3,})["']/,
  /\.command\(\s*["']([a-zA-Z0-9_-]{2,})["']/,
];

const GENERIC_EXPORT_NAMES = new Set([
  "new",
  "try_new",
  "default",
  "from",
  "into",
  "clone",
  "fmt",
  "drop",
  "run",
  "exec",
  "execute",
  "call",
  "apply",
  "init",
  "setup",
  "start",
  "stop",
  "close",
  "open",
  "read",
  "write",
  "get",
  "set",
  "put",
  "add",
  "remove",
  "delete",
  "clear",
  "reset",
  "update",
  "create",
  "build",
  "parse",
  "format",
  "render",
  "handle",
  "process",
  "check",
  "validate",
  "verify",
  "test",
  "load",
  "save",
  "send",
  "recv",
  "next",
  "push",
  "pop",
  "tool",
  "name",
  "help",
  "version",
  "error",
  "main",
  "register",
  "configure",
  "dispose",
  "destroy",
  "toString",
  "toJSON",
  "valueOf",
  "connect",
  "disconnect",
  "subscribe",
  "publish",
  "emit",
  "use",
  "with",
]);

function isInternalCodeExportPath(path: string): boolean {
  return (
    isNonProductAssetPath(path) ||
    /(?:^|\/)(?:internal|internals|[^/]*-internal|internal-[^/]*|private|commands|subcommands|hack|scripts)(?:\/|$)/i.test(
      path,
    )
  );
}

function isIgnoredExportName(name: string): boolean {
  if (name.startsWith("_")) return true;
  if (/internal/i.test(name)) return true;
  return GENERIC_EXPORT_NAMES.has(name);
}

const MULTILINE_SIG_RE =
  /^\s*(?:export\s+(?:async\s+)?function\s+|func\s+|pub\s+(?:async\s+)?fn\s+|export\s+const\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:<[^>]*>\s*)?\()/;

function normalizeSignature(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/\s*\{\s*$/, "")
    .replace(/\s*=>\s*$/, "")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .trim();
}

function displaySignature(sig: string): string {
  return sig.slice(0, 300);
}

function displaySignaturePair(
  oldSig: string,
  newSig: string,
  maxLen = 300,
): { readonly oldSignature: string; readonly newSignature: string } {
  if (oldSig.length <= maxLen && newSig.length <= maxLen) {
    return { oldSignature: oldSig, newSignature: newSig };
  }
  let firstDiff = 0;
  const minLen = Math.min(oldSig.length, newSig.length);
  while (firstDiff < minLen && oldSig[firstDiff] === newSig[firstDiff]) {
    firstDiff += 1;
  }
  const innerWithBoth = Math.max(1, maxLen - 6);
  const lead = Math.min(firstDiff, Math.floor(innerWithBoth / 3));
  const sharedStart = Math.max(0, firstDiff - lead);

  const formatOne = (sig: string): string => {
    if (sig.length <= maxLen) return sig;
    if (sharedStart === 0) {
      return `${sig.slice(0, maxLen - 3)}...`;
    }
    if (sig.length - sharedStart <= maxLen - 3) {
      return `...${sig.slice(sharedStart)}`;
    }
    return `...${sig.slice(sharedStart, sharedStart + innerWithBoth)}...`;
  };
  return { oldSignature: formatOne(oldSig), newSignature: formatOne(newSig) };
}

const TYPE_BRACE_PREDECESSORS = new Set([
  ":",
  "|",
  "&",
  "=>",
  "->",
  "?",
  ",",
  "struct",
  "interface",
  "extends",
  "is",
  "readonly",
  "keyof",
  "typeof",
]);
const HEADER_CONTINUATION_TAIL = new Set([":", "|", "&", "=>", "->", "?", ",", "where", "extends", "struct", "interface"]);

function scanFunctionHeader(
  text: string,
  isArrowDecl: boolean,
): {
  readonly signature: string;
  readonly complete: boolean;
  readonly atZeroDepthAfterParams: boolean;
  readonly lastToken: string;
} {
  let inQuote: string | null = null;
  let sawParamOpen = false;
  let paramsClosed = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let lastToken = "";

  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (inQuote !== null) {
      if (ch === "\\") {
        k += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
      if (paramsClosed && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = "lit";
      }
      continue;
    }
    if (/\s/.test(ch)) continue;

    if (ch === "=" && text[k + 1] === ">") {
      if (
        isArrowDecl &&
        paramsClosed &&
        parenDepth === 0 &&
        braceDepth === 0 &&
        bracketDepth === 0 &&
        angleDepth === 0
      ) {
        return { signature: text.slice(0, k), complete: true, atZeroDepthAfterParams: true, lastToken };
      }
      if (paramsClosed && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = "=>";
      }
      k += 1;
      continue;
    }
    if (ch === "-" && text[k + 1] === ">") {
      if (paramsClosed && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = "->";
      }
      k += 1;
      continue;
    }
    if ((ch === "<" || ch === ">") && text[k + 1] === "=") {
      k += 1;
      continue;
    }

    if (!sawParamOpen) {
      if (ch === "<") {
        angleDepth += 1;
      } else if (ch === ">" && angleDepth > 0) {
        angleDepth -= 1;
      } else if (ch === "(" && angleDepth === 0) {
        sawParamOpen = true;
        parenDepth = 1;
      }
      continue;
    }

    if (!paramsClosed) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          paramsClosed = true;
          lastToken = ")";
        }
      } else if (ch === "{") braceDepth += 1;
      else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      continue;
    }

    const atZero = parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0;
    if (ch === "{") {
      if (atZero && !TYPE_BRACE_PREDECESSORS.has(lastToken)) {
        return { signature: text.slice(0, k), complete: true, atZeroDepthAfterParams: true, lastToken };
      }
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = "}";
      }
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = ")";
      }
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = "]";
      }
      continue;
    }
    if (ch === "<") {
      angleDepth += 1;
      continue;
    }
    if (ch === ">") {
      if (angleDepth > 0) angleDepth -= 1;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        lastToken = ">";
      }
      continue;
    }
    if (ch === ";" && atZero) {
      return { signature: text.slice(0, k), complete: true, atZeroDepthAfterParams: true, lastToken };
    }

    if (atZero) {
      if (/[A-Za-z_$]/.test(ch)) {
        let end = k + 1;
        while (end < text.length && /[A-Za-z0-9_$]/.test(text[end]!)) end += 1;
        lastToken = text.slice(k, end);
        k = end - 1;
      } else {
        lastToken = ch;
      }
    }
  }

  return {
    signature: text,
    complete: false,
    atZeroDepthAfterParams: paramsClosed && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0,
    lastToken,
  };
}

function extractExportSignaturesFromText(
  text: string,
  patterns: readonly RegExp[],
): Map<string, string> {
  const lines = text.split("\n");
  const out = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let matchedName: string | null = null;
    for (const re of patterns) {
      const m = re.exec(line);
      if (m) {
        matchedName = m[1]!;
        break;
      }
    }
    if (matchedName === null) continue;

    if (MULTILINE_SIG_RE.test(line) && line.includes("(")) {
      const isArrowDecl = /^\s*export\s+const\s+/.test(line);
      const parts: string[] = [];
      const limit = Math.min(lines.length, i + 25);
      for (let j = i; j < limit; j++) {
        const piece = stripInlineLineComment(lines[j]!).trim();
        if (piece !== "") parts.push(piece);
        const joined = parts.join(" ");
        const scanned = scanFunctionHeader(joined, isArrowDecl);
        if (scanned.complete) {
          out.set(matchedName, normalizeSignature(scanned.signature));
          break;
        }
        if (scanned.atZeroDepthAfterParams && !HEADER_CONTINUATION_TAIL.has(scanned.lastToken)) {
          const nextTrimmed = j + 1 < limit ? stripInlineLineComment(lines[j + 1]!).trim() : "";
          if (!/^(?:\{|=>|->|:|\||&|,|where\b)/.test(nextTrimmed)) {
            out.set(matchedName, normalizeSignature(scanned.signature));
            break;
          }
        }
      }
      if (!out.has(matchedName)) {
        const fallback = scanFunctionHeader(parts.join(" "), isArrowDecl);
        out.set(matchedName, normalizeSignature(fallback.signature));
      }
    } else {
      out.set(matchedName, line.trim());
    }
  }
  return out;
}

interface RawFileExportDiff {
  readonly file: string;
  readonly category: "code" | "registered";
  readonly beforePkgRoot: string;
  readonly afterPkgRoot: string;
  readonly beforeReconcileKey: string | null;
  readonly afterReconcileKey: string | null;
  readonly internalPathHeuristic: boolean;
  readonly beforeExports: Map<string, string>;
  readonly afterExports: Map<string, string>;
  readonly headExports: Map<string, string>;
}

function collectRawFileExportDiffs(
  file: FileDiff,
  beforeText: string | null,
  afterText: string | undefined,
  beforePkgMeta: PackageMetadata,
  headPkgMeta: PackageMetadata,
  changedManifestExportDirs: ReadonlySet<string>,
): RawFileExportDiff[] {
  if (isStylesheet(file.path) || /\.(?:json|ya?ml|toml|lock|txt|md|mdx)$/i.test(file.path)) return [];
  const headText = afterText ?? "";
  const remJoined = removedLines(file).join("\n");
  const addJoined = addedLines(file).join("\n");
  const out: RawFileExportDiff[] = [];
  const beforeRoute = resolveExportEntryPoint(file.oldPath ?? file.path, beforePkgMeta, changedManifestExportDirs);
  const afterRoute = resolveExportEntryPoint(file.path, headPkgMeta, changedManifestExportDirs);
  const explicitExport = beforeRoute.explicitExport || afterRoute.explicitExport;

  if (explicitExport || !isNonProductAssetPath(file.path)) {
    const internalPathHeuristic = !explicitExport && isInternalCodeExportPath(file.path);
    const headExports = extractExportSignaturesFromText(headText, CODE_EXPORT_PATTERNS);
    const beforeExports =
      beforeText !== null
        ? extractExportSignaturesFromText(beforeText, CODE_EXPORT_PATTERNS)
        : extractExportSignaturesFromText(remJoined, CODE_EXPORT_PATTERNS);
    const afterExports =
      beforeText !== null
        ? headExports
        : extractExportSignaturesFromText(addJoined, CODE_EXPORT_PATTERNS);
    const renamedAwayFromEntryPoint =
      file.status === "renamed" &&
      file.oldPath !== null &&
      file.oldPath !== file.path &&
      beforeRoute.explicitExport &&
      (!afterRoute.explicitExport || beforeRoute.reconcileKey !== afterRoute.reconcileKey);
    if (renamedAwayFromEntryPoint) {
      if (beforeExports.size > 0) {
        out.push({
          file: file.oldPath!,
          category: "code",
          beforePkgRoot: beforeRoute.pkgRoot,
          afterPkgRoot: beforeRoute.pkgRoot,
          beforeReconcileKey: beforeRoute.reconcileKey,
          afterReconcileKey: null,
          internalPathHeuristic: false,
          beforeExports,
          afterExports: new Map(),
          headExports: new Map(),
        });
      }
      if (afterExports.size > 0) {
        out.push({
          file: file.path,
          category: "code",
          beforePkgRoot: afterRoute.pkgRoot,
          afterPkgRoot: afterRoute.pkgRoot,
          beforeReconcileKey: null,
          afterReconcileKey: afterRoute.reconcileKey,
          internalPathHeuristic: !afterRoute.explicitExport && isInternalCodeExportPath(file.path),
          beforeExports: new Map(),
          afterExports,
          headExports,
        });
      }
    } else if (beforeExports.size > 0 || afterExports.size > 0) {
      out.push({
        file: file.path,
        category: "code",
        beforePkgRoot: beforeRoute.pkgRoot,
        afterPkgRoot: afterRoute.pkgRoot,
        beforeReconcileKey: beforeRoute.reconcileKey,
        afterReconcileKey: afterRoute.reconcileKey,
        internalPathHeuristic,
        beforeExports,
        afterExports,
        headExports,
      });
    }
  }

  if (!isNonProductAssetPath(file.path)) {
    const headExports = extractExportSignaturesFromText(headText, REGISTERED_SURFACE_PATTERNS);
    const beforeExports =
      beforeText !== null
        ? extractExportSignaturesFromText(beforeText, REGISTERED_SURFACE_PATTERNS)
        : extractExportSignaturesFromText(remJoined, REGISTERED_SURFACE_PATTERNS);
    const afterExports =
      beforeText !== null
        ? headExports
        : extractExportSignaturesFromText(addJoined, REGISTERED_SURFACE_PATTERNS);
    if (beforeExports.size > 0 || afterExports.size > 0) {
      out.push({
        file: file.path,
        category: "registered",
        beforePkgRoot: beforeRoute.pkgRoot,
        afterPkgRoot: afterRoute.pkgRoot,
        beforeReconcileKey: beforeRoute.reconcileKey,
        afterReconcileKey: afterRoute.reconcileKey,
        internalPathHeuristic: false,
        beforeExports,
        afterExports,
        headExports,
      });
    }
  }

  return out;
}

function canonicalSignatureForMove(sig: string): string {
  return normalizeSignature(sig)
    .replace(/^(?:export\s+default\s+|export\s+|pub(?:\([^)]*\))?\s+)/, "")
    .replace(/,\s*\)/g, ")")
    .replace(/;\s*$/, "")
    .trim();
}

function signaturesCompatibleForMove(oldSig: string, newSig: string): boolean {
  return canonicalSignatureForMove(oldSig) === canonicalSignatureForMove(newSig);
}

function finalizeExportChanges(rawDiffs: readonly RawFileExportDiff[]): SurfaceChange[] {
  const suppressedRemoved = new Set<string>();
  const suppressedAdded = new Set<string>();

  for (const category of ["code", "registered"] as const) {
    interface Occurrence {
      readonly diffIdx: number;
      readonly name: string;
      readonly sig: string;
    }
    const removedByKey = new Map<string, Occurrence[]>();
    const addedByKey = new Map<string, Occurrence[]>();

    for (let diffIdx = 0; diffIdx < rawDiffs.length; diffIdx++) {
      const d = rawDiffs[diffIdx]!;
      if (d.category !== category) continue;
      const beforeScopeKey = category === "code" ? d.beforeReconcileKey : d.beforePkgRoot;
      const afterScopeKey = category === "code" ? d.afterReconcileKey : d.afterPkgRoot;
      if (beforeScopeKey !== null) {
        for (const [name, sig] of d.beforeExports) {
          if (!d.afterExports.has(name) && !d.headExports.has(name)) {
            const key = `${name}\0${beforeScopeKey}`;
            const list = removedByKey.get(key) ?? [];
            list.push({ diffIdx, name, sig });
            removedByKey.set(key, list);
          }
        }
      }
      if (afterScopeKey !== null) {
        for (const [name, sig] of d.afterExports) {
          if (!d.beforeExports.has(name)) {
            const key = `${name}\0${afterScopeKey}`;
            const list = addedByKey.get(key) ?? [];
            list.push({ diffIdx, name, sig });
            addedByKey.set(key, list);
          }
        }
      }
    }

    for (const [key, remList] of removedByKey) {
      const addList = addedByKey.get(key);
      if (
        remList.length === 1 &&
        addList !== undefined &&
        addList.length === 1 &&
        remList[0]!.diffIdx !== addList[0]!.diffIdx &&
        signaturesCompatibleForMove(remList[0]!.sig, addList[0]!.sig)
      ) {
        suppressedRemoved.add(`${remList[0]!.diffIdx}\0${remList[0]!.name}`);
        suppressedAdded.add(`${addList[0]!.diffIdx}\0${addList[0]!.name}`);
      }
    }
  }

  const out: SurfaceChange[] = [];
  for (let diffIdx = 0; diffIdx < rawDiffs.length; diffIdx++) {
    const d = rawDiffs[diffIdx]!;
    const siblings = [...d.headExports.keys()].sort();
    const removedOnly = [...d.beforeExports.entries()].filter(
      ([name]) =>
        !d.afterExports.has(name) &&
        !d.headExports.has(name) &&
        !suppressedRemoved.has(`${diffIdx}\0${name}`),
    );
    const addedOnly = [...d.afterExports.entries()].filter(
      ([name]) => !d.beforeExports.has(name) && !suppressedAdded.has(`${diffIdx}\0${name}`),
    );

    const lowPriorityFlag = (name: string): { readonly low_priority: true } | Record<string, never> =>
      d.category === "code" && (d.internalPathHeuristic || isIgnoredExportName(name))
        ? { low_priority: true }
        : {};

    for (const [name, oldSig] of d.beforeExports) {
      const newSig = d.afterExports.get(name);
      if (newSig !== undefined && newSig !== oldSig) {
        if (oldSig.includes("(") && newSig.includes("(")) {
          const displayed = displaySignaturePair(oldSig, newSig);
          out.push({
            kind: "export_changed",
            file: d.file,
            change_type: "signature_changed",
            old_name: name,
            new_name: name,
            old_signature: displayed.oldSignature,
            new_signature: displayed.newSignature,
            siblings: siblings.filter((s) => s !== name),
            ...lowPriorityFlag(name),
          });
        }
      }
    }

    if (removedOnly.length === 1 && addedOnly.length === 1) {
      const oldName = removedOnly[0]![0];
      const displayed = displaySignaturePair(removedOnly[0]![1], addedOnly[0]![1]);
      out.push({
        kind: "export_changed",
        file: d.file,
        change_type: "renamed",
        old_name: oldName,
        new_name: addedOnly[0]![0],
        old_signature: displayed.oldSignature,
        new_signature: displayed.newSignature,
        siblings: siblings.filter((s) => s !== addedOnly[0]![0]),
        ...lowPriorityFlag(oldName),
      });
    } else {
      for (const [name, sig] of removedOnly) {
        out.push({
          kind: "export_changed",
          file: d.file,
          change_type: "removed",
          old_name: name,
          new_name: null,
          old_signature: displaySignature(sig),
          new_signature: null,
          siblings,
          ...lowPriorityFlag(name),
        });
      }
      for (const [name, sig] of addedOnly) {
        if (d.category !== "registered") continue;
        if (siblings.length >= 2) {
          out.push({
            kind: "export_changed",
            file: d.file,
            change_type: "added",
            old_name: null,
            new_name: name,
            old_signature: null,
            new_signature: displaySignature(sig),
            siblings: siblings.filter((s) => s !== name),
          });
        }
      }
    }
  }
  return out;
}

function extractBrokenManifestEntryPoints(
  allDiffs: readonly FileDiff[],
  repo: RepoSnapshot,
  headPkgMeta: PackageMetadata,
): SurfaceChange[] {
  const removedPaths = new Map<string, string | null>();
  for (const file of allDiffs) {
    if (file.status === "deleted") {
      removedPaths.set(file.path, null);
    } else if (file.status === "renamed" && file.oldPath !== null && file.oldPath !== file.path) {
      removedPaths.set(file.oldPath, file.path);
    }
  }
  if (removedPaths.size === 0) return [];

  const out: SurfaceChange[] = [];
  const seen = new Set<string>();

  for (const [pkgDir, idx] of headPkgMeta.exportsByPkg) {
    const pkgJsonPath = pkgDir === "" ? "package.json" : `${pkgDir}/package.json`;
    const entryNameFor = (subpath: string, fallback: string): string => {
      if (idx.pkgName === null) return fallback;
      return subpath === "." ? idx.pkgName : `${idx.pkgName}/${subpath.replace(/^\.\//, "")}`;
    };

    const emitMissing = (
      source: "exports" | "main" | "module",
      subpath: string,
      conditionKey: string,
      rawTarget: string,
      resolvedPath: string,
      movedTo: string | null,
    ) => {
      const entryName = entryNameFor(subpath, rawTarget);
      const dedupeKey = `${pkgJsonPath}\0${entryName}\0${resolvedPath}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      const routeLabel = `${source}${subpath !== "." ? `[${JSON.stringify(subpath)}]` : ""}${conditionKey !== "" ? ` (${conditionKey})` : ""}`;
      const reason = movedTo !== null ? `renamed to ${movedTo}` : "deleted";
      out.push({
        kind: "export_changed",
        file: pkgJsonPath,
        change_type: "removed",
        old_name: entryName,
        new_name: null,
        old_signature: `${routeLabel} -> ${rawTarget} (missing target ${resolvedPath}, ${reason})`,
        new_signature: null,
        siblings: [],
      });
    };

    for (const t of idx.targets) {
      if (!removedPaths.has(t.resolvedPath) || repo.exists(t.resolvedPath)) continue;
      emitMissing(t.source, t.subpath, t.conditionKey, t.rawTarget, t.resolvedPath, removedPaths.get(t.resolvedPath) ?? null);
    }

    for (const rule of idx.wildcards) {
      if (!rule.isDirect) continue;
      for (const [removedPath, movedTo] of removedPaths) {
        if (repo.exists(removedPath)) continue;
        if (
          removedPath.length >= rule.prefix.length + rule.suffix.length &&
          removedPath.startsWith(rule.prefix) &&
          removedPath.endsWith(rule.suffix)
        ) {
          const stem = removedPath.slice(rule.prefix.length, removedPath.length - rule.suffix.length);
          const resolvedSub = rule.subpath.replace("*", stem);
          emitMissing(rule.source, resolvedSub, rule.conditionKey, removedPath, removedPath, movedTo);
        }
      }
    }
  }

  return out;
}

export function cliScopeForFile(
  filePath: string,
  fileText?: string,
  packageDirs?: ReadonlySet<string>,
): { readonly scope: string; readonly bin: string | null } {
  const parts = filePath.split("/");
  const cmdIdx = parts.indexOf("cmd");
  if (cmdIdx !== -1 && cmdIdx + 1 < parts.length && !parts[cmdIdx + 1]!.includes(".")) {
    return {
      scope: `go-bin:${parts.slice(0, cmdIdx + 2).join("/")}`,
      bin: parts[cmdIdx + 1]!,
    };
  }
  if (/\.go$/i.test(filePath)) {
    const dir = dirname(filePath);
    if (fileText !== undefined && /^\s*package\s+main\b/m.test(fileText)) {
      return {
        scope: `go-main:${dir}`,
        bin: dir === "" ? null : basename(dir),
      };
    }
    return { scope: `go-pkg:${dir}`, bin: null };
  }
  const pkgDir = nearestPackageDir(filePath, packageDirs);
  return { scope: `pkg:${pkgDir}`, bin: null };
}

function collectSameCliHeadFlagSpellings(
  filePath: string,
  fileText: string | undefined,
  repo: RepoSnapshot,
  packageDirs: ReadonlySet<string>,
): Set<string> {
  const targetScope = cliScopeForFile(filePath, fileText, packageDirs).scope;
  const out = new Set<string>();
  for (const p of repo.listFiles()) {
    if (!/\.go$/i.test(p) || /_test\.go$/i.test(p)) continue;
    const text = repo.readText(p);
    if (text === undefined) continue;
    if (cliScopeForFile(p, text, packageDirs).scope !== targetScope) continue;
    const pkgCtx = collectGoPackageContext(p, repo);
    for (const call of extractGoFlagsFromText(text, pkgCtx)) {
      for (const sp of call.spellings) out.add(sp);
    }
  }
  return out;
}

const CONFIG_TAG_PATTERNS: readonly RegExp[] = [
  /`(?:yaml|toml|mapstructure):"([a-zA-Z0-9_-]{3,})(?:,[^"]*)?"`/,
  /#\[serde\(rename\s*=\s*"([a-zA-Z0-9_-]{3,})"\)\]/,
];
const GO_JSON_TAG_RE = /`json:"([a-zA-Z0-9_-]{3,})(?:,[^"]*)?"`/;
const GO_CONFIG_PATH_RE = /(?:^|\/)(?:config|settings)\/|(?:^|\/)(?:[^/]*config[^/]*|settings|options|schema)\.go$/i;
const GO_STRUCT_OPEN_RE = /^\s*type\s+([A-Z]\w*)\s+struct\s*\{/;
const GO_CONFIG_STRUCT_RE = /(?:Config|Settings|Options|Spec)\b/;
const GO_DTO_STRUCT_RE = /(?:Req|Request|Resp|Response|Result|Event|Payload|Message|Error)\b/;
const STATIC_DATA_CATALOG_PATH_RE =
  /^(?:microsite|website|docs|documentation)\/|^site\/(?:data|content)\/|(?:^|\/)data\/(?:plugins|catalog|entries|registry|items)\//i;
const CONFIG_DIR_RE = /(?:^|\/)(?:config|settings|schemas?|options)\//i;
const CONFIG_YAML_BASE_RE = /(?:^|\/)(?:[^/]*[-_.])?(?:config|settings|schema|options)(?:[-_.][^/]*)?\.ya?ml$/i;
const CONFIG_TOML_BASE_RE = /(?:^|\/)(?:[^/]*[-_.])?(?:config|settings|schema|options)(?:[-_.][^/]*)?\.toml$/i;

export function isStaticDataCatalogPath(path: string): boolean {
  return STATIC_DATA_CATALOG_PATH_RE.test(path);
}

function extractConfigKeysFromText(text: string, path: string): Map<string, string> {
  if (isNonProductAssetPath(path) || isStaticDataCatalogPath(path)) return new Map();
  const lines = text.split("\n");
  const out = new Map<string, string>();
  const isYaml = /\.ya?ml$/i.test(path) && (CONFIG_DIR_RE.test(path) || CONFIG_YAML_BASE_RE.test(path));
  const isToml = /\.toml$/i.test(path) && (CONFIG_DIR_RE.test(path) || CONFIG_TOML_BASE_RE.test(path));
  const allowGoJsonTags = GO_CONFIG_PATH_RE.test(path);

  const yamlStack: { indent: number; key: string }[] = [];
  let tomlSection = "";
  let inGoConfigStruct = false;

  for (const line of lines) {
    if (allowGoJsonTags) {
      const st = GO_STRUCT_OPEN_RE.exec(line);
      if (st) {
        const name = st[1]!;
        inGoConfigStruct = GO_CONFIG_STRUCT_RE.test(name) && !GO_DTO_STRUCT_RE.test(name);
      } else if (/^\s*\}/.test(line)) {
        inGoConfigStruct = false;
      }
      if (inGoConfigStruct) {
        const jm = GO_JSON_TAG_RE.exec(line);
        if (jm) out.set(jm[1]!, line.trim());
      }
    }
    for (const re of CONFIG_TAG_PATTERNS) {
      const m = re.exec(line);
      if (m) {
        out.set(m[1]!, line.trim());
      }
    }
    if (isYaml) {
      if (/^\s*(?:#|$|---|\.\.\.)/.test(line)) continue;
      const m = /^(\s*)(-\s+)?([a-zA-Z][a-zA-Z0-9_-]{1,})\s*:(?:\s|$)/.exec(line);
      if (m) {
        const keyCol = m[1]!.length + (m[2] !== undefined ? m[2].length : 0);
        const key = m[3]!;
        while (yamlStack.length > 0 && yamlStack.at(-1)!.indent >= keyCol) {
          yamlStack.pop();
        }
        const fullKey = yamlStack.length > 0 ? `${yamlStack.map((s) => s.key).join(".")}.${key}` : key;
        if (fullKey.length >= 3) out.set(fullKey, line.trim());
        yamlStack.push({ indent: keyCol, key });
      }
    } else if (isToml) {
      if (/^\s*(?:#|$)/.test(line)) continue;
      const sec = /^\s*\[+([a-zA-Z0-9_.-]+)\]/.exec(line);
      if (sec) {
        tomlSection = sec[1]!;
        continue;
      }
      const m = /^\s*([a-zA-Z][a-zA-Z0-9_-]{1,})\s*=/.exec(line);
      if (m) {
        const fullKey = tomlSection !== "" ? `${tomlSection}.${m[1]!}` : m[1]!;
        if (fullKey.length >= 3) out.set(fullKey, line.trim());
      }
    }
  }
  return out;
}

function extractConfigKeyChanges(
  file: FileDiff,
  beforeText: string | null,
  afterText: string | undefined,
  beforeGoCliFlags?: ReadonlySet<string>,
  afterGoCliFlags?: ReadonlySet<string>,
): SurfaceChange[] {
  const headText = afterText ?? "";
  const rawHeadKeys = extractConfigKeysFromText(headText, file.path);
  const beforeKeys =
    beforeText !== null
      ? extractConfigKeysFromText(beforeText, file.path)
      : extractConfigKeysFromText(removedLines(file).join("\n"), file.path);
  const afterKeys =
    beforeText !== null
      ? rawHeadKeys
      : extractConfigKeysFromText(addedLines(file).join("\n"), file.path);

  if (beforeKeys.size === 0 && afterKeys.size === 0) return [];
  const isGoFile = /\.go$/i.test(file.path);
  const mirrorsFlag = (flags: ReadonlySet<string> | undefined, key: string) => isGoFile && flags?.has(`--${key}`) === true;
  const siblings = [...rawHeadKeys.keys()].filter((k) => !mirrorsFlag(afterGoCliFlags, k)).sort();
  const removedOnly = [...beforeKeys.entries()].filter(
    ([k]) => !afterKeys.has(k) && !rawHeadKeys.has(k) && !mirrorsFlag(beforeGoCliFlags, k),
  );
  const addedOnly = [...afterKeys.entries()].filter(([k]) => !beforeKeys.has(k) && !mirrorsFlag(afterGoCliFlags, k));
  const out: SurfaceChange[] = [];
  if (removedOnly.length === 1 && addedOnly.length === 1) {
    out.push({
      kind: "config_key_changed",
      file: file.path,
      change_type: "renamed",
      old_key: removedOnly[0]![0],
      new_key: addedOnly[0]![0],
      siblings: siblings.filter((k) => k !== addedOnly[0]![0]),
      removed_line: removedOnly[0]![1],
      added_line: addedOnly[0]![1],
    });
  } else {
    for (const [k, line] of removedOnly) {
      out.push({
        kind: "config_key_changed",
        file: file.path,
        change_type: "removed",
        old_key: k,
        new_key: null,
        siblings,
        removed_line: line,
        added_line: null,
      });
    }
    for (const [k, line] of addedOnly) {
      out.push({
        kind: "config_key_changed",
        file: file.path,
        change_type: "added",
        old_key: null,
        new_key: k,
        siblings: siblings.filter((s) => s !== k),
        removed_line: null,
        added_line: line,
      });
    }
  }
  return out;
}

const UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|html)$|(?:^|\/)(?:ui|components|views|pages)\//i;
const LOCALE_CATALOG_RE = /(?:^|\/)(?:i18n|locales?|translations?)\//i;
const USAGE_LINE_RE = /\b(?:USAGE|usage|Short|Long|description|help)\s*[:=]/;

function extractUiStringChanges(file: FileDiff, command: string | null): SurfaceChange[] {
  if (isStylesheet(file.path) || basename(file.path) === "package.json" || LOCALE_CATALOG_RE.test(file.path)) return [];
  const isUiFile = UI_FILE_RE.test(file.path);
  const out: SurfaceChange[] = [];
  const seen = new Set<string>();
  for (const hunk of file.hunks) {
    const rem = hunk.lines.filter((l) => l.kind === "remove");
    const add = hunk.lines.filter((l) => l.kind === "add");
    const addedSet = new Set(add.flatMap((l) => extractStringLiterals(l.text)));
    for (const r of rem) {
      if (!isUiFile && !USAGE_LINE_RE.test(r.text)) continue;
      const remLits = extractStringLiterals(r.text).filter(
        (s) =>
          !addedSet.has(s) &&
          s.includes(" ") &&
          !/%[svdfq]|^(?:application|text|image)\//i.test(s),
      );
      if (remLits.length === 0) continue;
      const replacementLine = add.find((a) => extractStringLiterals(a.text).length > 0);
      const newLits = replacementLine ? extractStringLiterals(replacementLine.text) : [];
      for (const oldText of remLits) {
        if (seen.has(oldText)) continue;
        seen.add(oldText);
        out.push({
          kind: "ui_or_usage_string_changed",
          file: file.path,
          command,
          old_text: oldText,
          new_text: newLits[0] ?? null,
          removed_line: r.text.trim(),
          added_line: replacementLine?.text.trim() ?? null,
        });
      }
    }
  }
  return out;
}

function compactHunkSnippet(file: FileDiff, maxChars = 1200): { before: string; after: string } | null {
  const before: string[] = [];
  const after: string[] = [];
  let beforeLen = 0;
  let afterLen = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const trimmed = line.text.trim();
      if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("import ")) continue;
      if (line.kind === "remove" && beforeLen < maxChars) {
        before.push(trimmed);
        beforeLen += trimmed.length + 1;
      } else if (line.kind === "add" && afterLen < maxChars) {
        after.push(trimmed);
        afterLen += trimmed.length + 1;
      }
    }
  }
  if (after.length === 0 && before.length === 0) return null;
  return {
    before: before.join("\n").slice(0, maxChars),
    after: after.join("\n").slice(0, maxChars),
  };
}

export interface SurfaceExtractInput {
  readonly codeDiffs: readonly FileDiff[];
  readonly allDiffs: readonly FileDiff[];
  readonly repo: RepoSnapshot;
  readonly goneAtHead: readonly Identifier[];
  readonly valueChanges: readonly ValueChange[];
  readonly versionChanges: readonly VersionChange[];
}

function extractEnvDefaultValue(line: string, envName: string): string | null {
  const pos = line.indexOf(envName);
  const tail = pos === -1 ? line : line.slice(pos + envName.length);
  const fallback = /(?:\?\?|\|\||,)\s*(?:["'`]([^"'`]+)["'`]|(\d+(?:\.\d+)?|true|false))/.exec(tail);
  if (fallback) return fallback[1] ?? fallback[2] ?? null;
  const unwrap = /\.unwrap_or(?:_else)?\s*\([^)]*?["']([^"']+)["']/.exec(tail);
  return unwrap?.[1] ?? null;
}

const ENV_SOURCE_CODE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|go|rs|py|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|ya?ml|toml|json|ini|cfg|env|properties|gradle|tf|sql|vue|svelte|astro|lua|ex|exs|zig)$/i;

function isTestLikePath(path: string): boolean {
  const parts = path.split("/");
  const base = parts.at(-1) ?? path;
  const dirs = parts.slice(0, -1);
  if (dirs.some((p) => /^(?:tests?|__tests__|testdata)$/i.test(p))) return true;
  if (dirs.length > 0 && /^specs?$/i.test(dirs[0]!)) return true;
  return /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rb|exs?)$|^test_.*\.py$|_spec\.rb$)/i.test(base);
}

function isShippedEnvCodePath(path: string): boolean {
  if (isDocPath(path) || isStylesheet(path) || isTestLikePath(path)) return false;
  const base = basename(path);
  if (/^changelog/i.test(base) || /\.lock$|lock\.json$|lock\.yaml$/i.test(base)) return false;
  return ENV_SOURCE_CODE_EXT_RE.test(base) || /^\.env/.test(base);
}

interface RawFileEnvDiff {
  readonly file: string;
  readonly oldFile: string;
  readonly remLines: readonly string[];
  readonly addLines: readonly string[];
  readonly removedOnly: readonly string[];
  readonly addedOnly: readonly string[];
}

function findEnvLine(lines: readonly string[], name: string): string {
  return lines.find((l) => l.includes(name))?.trim() ?? "";
}

function envPackageScope(filePath: string, packageDirs: ReadonlySet<string>): string {
  let best = "";
  for (const dir of packageDirs) {
    if (dir === "" || dir === ".") continue;
    const norm = dir.replace(/\/+$/, "");
    if ((filePath === norm || filePath.startsWith(`${norm}/`)) && norm.length > best.length) best = norm;
  }
  if (best !== "") return best;
  const workspaceMatch = /^(?:packages|crates|apps|services|cmd)\/[^/]+/.exec(filePath);
  return workspaceMatch?.[0] ?? "";
}

function stripSimpleCommentsForEnvScan(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|\s)\/\/[^\n]*/g, "$1 ")
    .replace(/(^|\s)#[^\n]*/g, "$1 ");
}

function finalizeEnvChanges(
  rawDiffs: readonly RawFileEnvDiff[],
  codeDiffs: readonly FileDiff[],
  beforeTextByPath: ReadonlyMap<string, string | null>,
  repo: RepoSnapshot,
  goneNames: ReadonlySet<string>,
  packageDirs: ReadonlySet<string>,
  beforePackageDirs: ReadonlySet<string>,
): SurfaceChange[] {
  const beforeScope = (d: RawFileEnvDiff) => envPackageScope(d.oldFile, beforePackageDirs);
  const afterScope = (d: RawFileEnvDiff) => envPackageScope(d.file, packageDirs);
  interface EnvOcc {
    readonly diffIdx: number;
    readonly file: string;
    readonly scope: string;
    readonly line: string;
    readonly defaultValue: string | null;
  }
  const removedByScopeEnv = new Map<string, EnvOcc[]>();
  const addedByScopeEnv = new Map<string, EnvOcc[]>();

  for (let diffIdx = 0; diffIdx < rawDiffs.length; diffIdx++) {
    const d = rawDiffs[diffIdx]!;
    const removedScope = beforeScope(d);
    for (const name of d.removedOnly) {
      const line = findEnvLine(d.remLines, name);
      const key = `${removedScope}\0${name}`;
      const list = removedByScopeEnv.get(key) ?? [];
      list.push({ diffIdx, file: d.file, scope: removedScope, line, defaultValue: extractEnvDefaultValue(line, name) });
      removedByScopeEnv.set(key, list);
    }
    const scope = afterScope(d);
    for (const name of d.addedOnly) {
      const line = findEnvLine(d.addLines, name);
      const key = `${scope}\0${name}`;
      const list = addedByScopeEnv.get(key) ?? [];
      list.push({ diffIdx, file: d.file, scope, line, defaultValue: extractEnvDefaultValue(line, name) });
      addedByScopeEnv.set(key, list);
    }
  }

  const out: SurfaceChange[] = [];
  const movedScopeEnvs = new Set<string>();
  for (const [scopeEnvKey, remList] of removedByScopeEnv) {
    const addList = addedByScopeEnv.get(scopeEnvKey);
    if (addList === undefined || addList.length === 0) continue;
    movedScopeEnvs.add(scopeEnvKey);
    const envName = scopeEnvKey.slice(scopeEnvKey.indexOf("\0") + 1);
    const oldDefaults = new Map<string, EnvOcc>();
    for (const r of remList) {
      if (r.defaultValue !== null && r.defaultValue.length >= 2) oldDefaults.set(r.defaultValue, r);
    }
    const newDefaults = new Map<string, EnvOcc>();
    for (const a of addList) {
      if (a.defaultValue !== null && a.defaultValue.length >= 2) newDefaults.set(a.defaultValue, a);
    }
    if (oldDefaults.size === 1 && newDefaults.size === 1) {
      const [oldVal, remOcc] = [...oldDefaults.entries()][0]!;
      const [newVal, addOcc] = [...newDefaults.entries()][0]!;
      if (oldVal !== newVal) {
        out.push({
          kind: "default_changed",
          file: addOcc.file,
          name: envName,
          old_value: oldVal,
          new_value: newVal,
          removed_line: remOcc.line,
          added_line: addOcc.line,
        });
      }
    }
  }

  const survivingByScope = new Map<string, Set<string>>();
  for (const d of rawDiffs) {
    const scope = afterScope(d);
    for (const name of d.addedOnly) {
      const key = `${scope}\0${name}`;
      if (movedScopeEnvs.has(key)) continue;
      const set = survivingByScope.get(scope) ?? new Set<string>();
      set.add(name);
      survivingByScope.set(scope, set);
    }
  }

  const alreadyReadElsewhere = new Set<string>();
  if (survivingByScope.size > 0) {
    const changedPaths = new Set(codeDiffs.map((f) => f.path));

    for (const p of repo.listFiles()) {
      if (changedPaths.has(p) || !isShippedEnvCodePath(p)) continue;
      const scope = envPackageScope(p, packageDirs);
      const remaining = survivingByScope.get(scope);
      if (remaining === undefined || remaining.size === 0) continue;
      const text = repo.readText(p);
      if (text === undefined) continue;
      let parsed: Set<string> | null = null;
      for (const envName of [...remaining]) {
        if (!text.includes(envName)) continue;
        parsed ??= extractEnvNamesFromText(stripSimpleCommentsForEnvScan(text), true);
        if (parsed.has(envName)) {
          alreadyReadElsewhere.add(`${scope}\0${envName}`);
          remaining.delete(envName);
        }
      }
    }

    for (const [p, beforeText] of beforeTextByPath) {
      if (beforeText === null || !isShippedEnvCodePath(p)) continue;
      const scope = envPackageScope(p, packageDirs);
      const remaining = survivingByScope.get(scope);
      if (remaining === undefined || remaining.size === 0) continue;
      let parsed: Set<string> | null = null;
      for (const envName of [...remaining]) {
        if (!beforeText.includes(envName)) continue;
        parsed ??= extractEnvNamesFromText(stripSimpleCommentsForEnvScan(beforeText), true);
        if (parsed.has(envName)) {
          alreadyReadElsewhere.add(`${scope}\0${envName}`);
          remaining.delete(envName);
        }
      }
    }
  }

  for (const d of rawDiffs) {
    const removedScope = beforeScope(d);
    const scope = afterScope(d);
    const removedOnly = d.removedOnly.filter((name) => !movedScopeEnvs.has(`${removedScope}\0${name}`));
    const addedOnly = d.addedOnly.filter((name) => {
      const key = `${scope}\0${name}`;
      return !movedScopeEnvs.has(key) && !alreadyReadElsewhere.has(key);
    });

    if (removedOnly.length === 1 && addedOnly.length === 1) {
      out.push({
        kind: "env_renamed",
        file: d.file,
        old_env: removedOnly[0]!,
        new_env: addedOnly[0]!,
        removed_line: findEnvLine(d.remLines, removedOnly[0]!),
        added_line: findEnvLine(d.addLines, addedOnly[0]!),
      });
    } else {
      for (const name of removedOnly) {
        out.push({
          kind: "env_removed",
          file: d.file,
          old_env: name,
          gone_at_head: goneNames.has(name),
          removed_line: findEnvLine(d.remLines, name),
        });
      }
      if (addedOnly.length > 0) {
        const siblings = collectSiblingEnvs(d.file, repo, new Set(addedOnly));
        for (const name of addedOnly) {
          const line = findEnvLine(d.addLines, name);
          out.push({
            kind: "env_added",
            file: d.file,
            new_env: name,
            default_value: extractEnvDefaultValue(line, name),
            siblings,
            added_line: line,
          });
        }
      }
    }
  }

  return out;
}

const FLAG_VALIDATION_CHANGE_RE =
  /(?:\bthrow\b|Error\s*\(|\.choices\s*\(|\.argParser\s*\(|\bvalidate\b|\bparseInt\b|\bNumber\s*\(|\bRegExp\b|\/[^/\s]+\/\.test\s*\(|=>|[<>]=?\s*\d+)/;

function normalizeCallWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function flagDeclarationValidationChanged(beforeRaw: string, afterRaw: string): boolean {
  const beforeNorm = normalizeCallWhitespace(beforeRaw);
  const afterNorm = normalizeCallWhitespace(afterRaw);
  if (beforeNorm === afterNorm) return false;
  return FLAG_VALIDATION_CHANGE_RE.test(afterNorm) || FLAG_VALIDATION_CHANGE_RE.test(beforeNorm);
}

export function extractSurfaceChanges(input: SurfaceExtractInput): SurfaceChange[] {
  const { codeDiffs, allDiffs, repo, goneAtHead, valueChanges, versionChanges } = input;
  const manifestDiffs = analyzeManifestDiffs(allDiffs, repo);
  const headPkgMeta = discoverPackageMetadata(repo);
  const beforePkgMeta = discoverPackageMetadata(repo, manifestDiffs.beforeOverrides);
  const binsByDir = headPkgMeta.binsByDir;
  const goneNames = new Set(goneAtHead.map((g) => g.name));
  const changes: SurfaceChange[] = [];

  const beforeTextByPath = new Map<string, string | null>();
  for (const file of codeDiffs) {
    if (isStylesheet(file.path)) continue;
    const headText = repo.readText(file.path);
    beforeTextByPath.set(file.path, reconstructBeforeText(headText, file));
  }

  const flagDeclsByFile = new Map<string, { before: FlagDeclaration[]; after: FlagDeclaration[] }>();
  const rawExportDiffs: RawFileExportDiff[] = [];
  const rawEnvDiffs: RawFileEnvDiff[] = [];

  for (const file of codeDiffs) {
    if (isStylesheet(file.path)) continue;
    const headText = repo.readText(file.path);
    const beforeText = beforeTextByPath.get(file.path) ?? null;

    const fileCommand = inferCommandName(file.path, headText, binsByDir);
    const remLines = removedLines(file);
    const addLines = addedLines(file);
    const isGoFile = /\.go$/i.test(file.path);
    const beforeGoPkgCtx = isGoFile ? collectGoPackageContext(file.path, repo, beforeTextByPath) : undefined;
    const headGoPkgCtx = isGoFile ? collectGoPackageContext(file.path, repo) : undefined;
    const flagIdOpts = {
      flags: "definitions" as const,
      excludeStandardEnv: true,
    };

    const beforeDecls =
      beforeText !== null
        ? extractFlagDeclarations(file.path, beforeText, binsByDir, beforeGoPkgCtx)
        : isGoFile
          ? extractGoFlagsFromText(remLines.join("\n"), beforeGoPkgCtx).map((call): FlagDeclaration => {
              const { description, defaultValue } = extractFlagDescriptionAndDefault(
                call.rawCall,
                call.flag,
                call.shorthand !== null,
              );
              return {
                flag: call.flag,
                spellings: call.spellings,
                command: fileCommand,
                enclosingFunc: null,
                description,
                defaultValue,
                startLine: call.startLine,
                endLine: call.endLine,
                rawLine: call.rawCall,
              };
            })
          : extractIdentifiersFromLines(remLines, flagIdOpts)
              .filter((id) => id.kind === "flag")
              .map((id): FlagDeclaration => {
                const rawLine =
                  remLines.find((l) => l.includes(id.name) || l.includes(`"${id.name.replace(/^--/, "")}"`))?.trim() ?? "";
                const { description, defaultValue } = extractFlagDescriptionAndDefault(rawLine, id.name);
                return { flag: id.name, command: fileCommand, enclosingFunc: null, description, defaultValue, startLine: 1, endLine: 1, rawLine };
              });

    const afterDecls =
      headText !== undefined
        ? extractFlagDeclarations(file.path, headText, binsByDir, headGoPkgCtx)
        : isGoFile
          ? extractGoFlagsFromText(addLines.join("\n"), headGoPkgCtx).map((call): FlagDeclaration => {
              const { description, defaultValue } = extractFlagDescriptionAndDefault(
                call.rawCall,
                call.flag,
                call.shorthand !== null,
              );
              return {
                flag: call.flag,
                spellings: call.spellings,
                command: fileCommand,
                enclosingFunc: null,
                description,
                defaultValue,
                startLine: call.startLine,
                endLine: call.endLine,
                rawLine: call.rawCall,
              };
            })
          : (() => {
              const cliSpellings = extractCliOptionSpellingsFromLines(addLines);
              return extractIdentifiersFromLines(addLines, flagIdOpts)
                .filter((id) => id.kind === "flag")
                .map((id): FlagDeclaration => {
                  const rawLine =
                    addLines.find((l) => l.includes(id.name) || l.includes(`"${id.name.replace(/^--/, "")}"`))?.trim() ?? "";
                  const { description, defaultValue } = extractFlagDescriptionAndDefault(rawLine, id.name);
                  const spellings = cliSpellings.get(id.name);
                  return {
                    flag: id.name,
                    ...(spellings !== undefined && spellings.length > 1 ? { spellings } : {}),
                    command: fileCommand,
                    enclosingFunc: null,
                    description,
                    defaultValue,
                    startLine: 1,
                    endLine: 1,
                    rawLine,
                  };
                });
            })();

    flagDeclsByFile.set(file.path, { before: beforeDecls, after: afterDecls });

    const beforeByKey = new Map(beforeDecls.map((d) => [`${d.command ?? ""}::${d.flag}`, d]));
    const afterByKey = new Map(afterDecls.map((d) => [`${d.command ?? ""}::${d.flag}`, d]));

    const removedByCmd = new Map<string, FlagDeclaration[]>();
    const addedByCmd = new Map<string, FlagDeclaration[]>();

    for (const [key, decl] of beforeByKey) {
      if (!afterByKey.has(key)) {
        const cmdKey = decl.command ?? "";
        const list = removedByCmd.get(cmdKey) ?? [];
        list.push(decl);
        removedByCmd.set(cmdKey, list);
      }
    }
    for (const [key, decl] of afterByKey) {
      if (!beforeByKey.has(key)) {
        const cmdKey = decl.command ?? "";
        const list = addedByCmd.get(cmdKey) ?? [];
        list.push(decl);
        addedByCmd.set(cmdKey, list);
      }
    }

    const optSpellings = (decl: FlagDeclaration) =>
      decl.spellings !== undefined && decl.spellings.length > 0 ? { spellings: decl.spellings } : {};
    const optGoSpellings = (decl: FlagDeclaration) =>
      isGoFile && decl.spellings !== undefined && decl.spellings.length > 0 ? { spellings: decl.spellings } : {};

    let sameCliHeadSpellingsCache: Set<string> | null = null;
    for (const [key, beforeDecl] of beforeByKey) {
      const afterDecl = afterByKey.get(key);
      if (afterDecl === undefined) continue;
      if (isGoFile) {
        const beforeSpellings = beforeDecl.spellings ?? [beforeDecl.flag];
        const afterSpellings = afterDecl.spellings ?? [afterDecl.flag];
        const afterSpellingSet = new Set(afterSpellings);
        const removedSpellings = beforeSpellings.filter((sp) => !afterSpellingSet.has(sp));
        if (removedSpellings.length > 0) {
          sameCliHeadSpellingsCache ??= collectSameCliHeadFlagSpellings(
            file.path,
            headText ?? beforeText ?? undefined,
            repo,
            headPkgMeta.packageDirs,
          );
          for (const removedSp of removedSpellings) {
            changes.push({
              kind: "flag_removed",
              file: file.path,
              command: beforeDecl.command ?? afterDecl.command,
              old_flag: removedSp,
              spellings: [removedSp],
              gone_at_head: !sameCliHeadSpellingsCache.has(removedSp),
              removed_line: beforeDecl.rawLine,
            });
          }
        }
      }
      if (
        beforeDecl.defaultValue !== null &&
        afterDecl.defaultValue !== null &&
        beforeDecl.defaultValue !== afterDecl.defaultValue &&
        beforeDecl.defaultValue.length >= 2
      ) {
        changes.push({
          kind: "default_changed",
          file: file.path,
          name: afterDecl.flag,
          ...optGoSpellings(afterDecl),
          old_value: beforeDecl.defaultValue,
          new_value: afterDecl.defaultValue,
          removed_line: beforeDecl.rawLine,
          added_line: afterDecl.rawLine,
        });
      } else if (flagDeclarationValidationChanged(beforeDecl.rawLine, afterDecl.rawLine)) {
        changes.push({
          kind: "command_behavior_changed",
          file: file.path,
          subject: afterDecl.command ? `${afterDecl.command} ${afterDecl.flag}` : afterDecl.flag,
          ...optGoSpellings(afterDecl),
          before_lines: beforeDecl.rawLine.slice(0, 1200),
          after_lines: afterDecl.rawLine.slice(0, 1200),
        });
      }
    }

    const allCmdKeys = new Set([...removedByCmd.keys(), ...addedByCmd.keys()]);
    let totalFlagDelta = 0;
    for (const cmdKey of allCmdKeys) {
      const remGroup = removedByCmd.get(cmdKey) ?? [];
      const addGroup = addedByCmd.get(cmdKey) ?? [];
      totalFlagDelta += remGroup.length + addGroup.length;
      if (remGroup.length === 1 && addGroup.length === 1) {
        const oldDecl = remGroup[0]!;
        const newDecl = addGroup[0]!;
        changes.push({
          kind: "flag_renamed",
          file: file.path,
          command: oldDecl.command ?? newDecl.command,
          old_flag: oldDecl.flag,
          new_flag: newDecl.flag,
          ...(isGoFile && oldDecl.spellings !== undefined && oldDecl.spellings.length > 0
            ? { old_spellings: oldDecl.spellings }
            : {}),
          ...(isGoFile && newDecl.spellings !== undefined && newDecl.spellings.length > 0
            ? { new_spellings: newDecl.spellings }
            : {}),
          removed_line: oldDecl.rawLine,
          added_line: newDecl.rawLine,
        });
        continue;
      }
      for (const r of remGroup) {
        changes.push({
          kind: "flag_removed",
          file: file.path,
          command: r.command,
          old_flag: r.flag,
          ...optGoSpellings(r),
          gone_at_head: goneNames.has(r.flag),
          removed_line: r.rawLine,
        });
      }
      if (addGroup.length > 0) {
        const excludeSet = new Set(addGroup.map((a) => a.flag));
        for (const a of addGroup) {
          const { siblings, siblingSpellings, helperScoped } = collectSiblingFlags(
            file.path,
            a.command,
            a.enclosingFunc,
            a.receiver,
            afterDecls,
            repo,
            excludeSet,
          );
          changes.push({
            kind: "flag_added",
            file: file.path,
            command: a.command,
            new_flag: a.flag,
            ...optSpellings(a),
            ...(Object.keys(siblingSpellings).length > 0 ? { sibling_spellings: siblingSpellings } : {}),
            ...(helperScoped ? { helper_scoped: true } : {}),
            description: a.description,
            default_value: a.defaultValue,
            siblings,
            added_line: a.rawLine,
          });
        }
      }
    }

    const remDefs = extractIdentifiersFromLines(remLines, { flags: "none", excludeStandardEnv: true });
    const addDefs = extractIdentifiersFromLines(addLines, { flags: "none", excludeStandardEnv: true });

    const remEnvs = remDefs.filter((id) => id.kind === "env" && !isStandardEnvVar(id.name));
    const addEnvs = addDefs.filter((id) => id.kind === "env" && !isStandardEnvVar(id.name));
    const remEnvNames = new Set(remEnvs.map((e) => e.name));
    const addEnvNames = new Set(addEnvs.map((e) => e.name));
    const removedOnlyEnvs = remEnvs.filter((e) => !addEnvNames.has(e.name)).map((e) => e.name);
    const rawAddedOnlyEnvs = addEnvs.filter((e) => !remEnvNames.has(e.name)).map((e) => e.name);
    let beforeEnvsInFile: Set<string> | null = null;
    const addedOnlyEnvs = rawAddedOnlyEnvs.filter((envName) => {
      if (beforeText === null || !beforeText.includes(envName)) return true;
      beforeEnvsInFile ??= extractEnvNamesFromText(beforeText, true);
      return !beforeEnvsInFile.has(envName);
    });
    if (removedOnlyEnvs.length > 0 || addedOnlyEnvs.length > 0) {
      rawEnvDiffs.push({
        file: file.path,
        oldFile: file.oldPath ?? file.path,
        remLines,
        addLines,
        removedOnly: removedOnlyEnvs,
        addedOnly: addedOnlyEnvs,
      });
    }

    changes.push(...extractScriptChanges(file, repo));
    rawExportDiffs.push(
      ...collectRawFileExportDiffs(
        file,
        beforeText,
        headText,
        beforePkgMeta,
        headPkgMeta,
        manifestDiffs.changedExportDirs,
      ),
    );
    const beforeGoCliFlags = isGoFile ? new Set(beforeDecls.map((d) => d.flag)) : undefined;
    const afterGoCliFlags = isGoFile ? new Set(afterDecls.map((d) => d.flag)) : undefined;
    changes.push(...extractConfigKeyChanges(file, beforeText, headText, beforeGoCliFlags, afterGoCliFlags));
    changes.push(...extractUiStringChanges(file, fileCommand));

    const isCommandFile = /(?:^|\/)(?:commands|subcommands)\//.test(file.path);
    const hunkCommand = resolveCommandAtLine(file.path, headText, file.hunks[0]?.newStart ?? null, binsByDir);
    const hasSubcommand = hunkCommand !== null && /\s/.test(hunkCommand);
    if (isCommandFile && hasSubcommand && totalFlagDelta === 0) {
      const snippet = compactHunkSnippet(file);
      if (snippet !== null && (snippet.before !== "" || snippet.after !== "")) {
        changes.push({
          kind: "command_behavior_changed",
          file: file.path,
          subject: hunkCommand,
          before_lines: snippet.before,
          after_lines: snippet.after,
        });
      }
    }
  }

  changes.push(...finalizeEnvChanges(rawEnvDiffs, codeDiffs, beforeTextByPath, repo, goneNames, headPkgMeta.packageDirs, beforePkgMeta.packageDirs));
  changes.push(...finalizeExportChanges(rawExportDiffs));
  changes.push(...extractBrokenManifestEntryPoints(allDiffs, repo, headPkgMeta));

  changes.push(
    ...extractRegistryFlagChanges({
      codeDiffs,
      repo,
      beforeTextByPath,
      resolveCommandAtLine: (filePath, fileText, line) => resolveCommandAtLine(filePath, fileText, line, binsByDir),
      staticCommandFlags: (filePath, command) => {
        const text = repo.readText(filePath);
        if (text === undefined) return [];
        const decls = extractFlagDeclarations(filePath, text, binsByDir);
        const distinctCmds = new Set(decls.map((d) => d.command ?? ""));
        return decls
          .filter((d) => command === null || d.command === command || distinctCmds.size <= 1)
          .map((d) => d.flag);
      },
      goneNames,
    }),
  );

  for (const vc of valueChanges) {
    if (isStylesheet(vc.file)) continue;
    if (basename(vc.file) === "package.json" && /^\s*"version"\s*:/.test(vc.removed)) continue;
    const ids = vc.identifiers.filter((id) => !isStandardEnvVar(id));
    if (ids.length === 0) continue;
    const primaryId = ids[0]!;
    if (primaryId.startsWith("--")) {
      const fileDecls = flagDeclsByFile.get(vc.file);
      if (fileDecls !== undefined) {
        const beforeMatch = fileDecls.before.find((d) => d.flag === primaryId);
        const afterMatch = fileDecls.after.find((d) => d.flag === primaryId);
        if (beforeMatch !== undefined && afterMatch !== undefined && beforeMatch.defaultValue === afterMatch.defaultValue) {
          continue;
        }
      }
    }
    const afterVals = extractValueChanges({
      path: vc.file,
      oldPath: vc.file,
      status: "modified",
      binary: false,
      hunks: [
        {
          oldStart: 1,
          newStart: 1,
          lines: [
            { kind: "remove", text: vc.added, oldLine: 1, newLine: null },
            { kind: "add", text: vc.removed, oldLine: null, newLine: 1 },
          ],
        },
      ],
    }).flatMap((rev) => rev.staleValues);
    const newValue = afterVals[0] ?? vc.added;
    for (const oldValue of vc.staleValues) {
      if (oldValue.length < 2) continue;
      if (primaryId.startsWith("--") && containsToken(oldValue, primaryId)) continue;
      changes.push({
        kind: "default_changed",
        file: vc.file,
        name: primaryId,
        old_value: oldValue,
        new_value: newValue,
        removed_line: vc.removed,
        added_line: vc.added,
      });
    }
  }

  for (const ver of versionChanges) {
    changes.push({
      kind: "version_changed",
      file: ver.file,
      runtime: ver.key,
      old_version: ver.from,
      new_version: ver.to,
      stale_numbers: ver.staleNumbers,
    });
  }

  const codeSet = new Set(codeDiffs.map((f) => f.path));
  for (const file of allDiffs) {
    if (!codeSet.has(file.path) && !file.binary && basename(file.path) === "package.json") {
      changes.push(...extractScriptChanges(file, repo));
    }
  }

  const seen = new Set<string>();
  return changes.filter((c) => {
    const key = JSON.stringify(c);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function activeLinesInSection(
  section: DocSection,
  needle: string,
  caseInsensitive = false,
  leadingLineIgnored = false,
): number[] {
  return findMentions(section.text, needle, { caseInsensitive, leadingLineIgnored })
    .filter((m) => !m.ignored)
    .map((m) => section.startLine + m.line - 1);
}

function docHasActiveToken(content: string, token: string, caseInsensitive = false): boolean {
  return findMentions(content, token, { caseInsensitive }).some((m) => !m.ignored);
}

interface LogicalSectionLine {
  readonly text: string;
  readonly startIdx: number;
  readonly endIdx: number;
  readonly ignored: boolean;
}

function stripShellContinuation(line: string): { readonly text: string; readonly continued: boolean } {
  const withoutCr = line.replace(/\r$/, "");
  const trimmedRight = withoutCr.replace(/[ \t]+$/, "");
  let slashes = 0;
  for (let i = trimmedRight.length - 1; i >= 0 && trimmedRight[i] === "\\"; i--) {
    slashes += 1;
  }
  if (slashes % 2 === 1) {
    return { text: trimmedRight.slice(0, -1), continued: true };
  }
  return { text: withoutCr, continued: false };
}

function joinShellContinuations(
  lines: readonly string[],
  isLineIgnored: (idx: number) => boolean,
): LogicalSectionLine[] {
  const out: LogicalSectionLine[] = [];
  let i = 0;
  while (i < lines.length) {
    const startIdx = i;
    let ignored = isLineIgnored(i);
    let cur = stripShellContinuation(lines[i]!);
    let joined = cur.text;
    while (cur.continued && i + 1 < lines.length) {
      i += 1;
      if (isLineIgnored(i)) ignored = true;
      cur = stripShellContinuation(lines[i]!);
      const hasBoundaryWs = /[ \t]$/.test(joined) || /^[ \t]/.test(cur.text);
      joined = hasBoundaryWs
        ? `${joined.replace(/[ \t]+$/, "")} ${cur.text.replace(/^[ \t]+/, "")}`
        : `${joined}${cur.text}`;
    }
    out.push({
      text: joined,
      startIdx,
      endIdx: i,
      ignored,
    });
    i += 1;
  }
  return out;
}

function findCommandLines(
  section: DocSection,
  command: string | null,
  leadingLineIgnored = false,
  logicalLines?: readonly LogicalSectionLine[],
): number[] {
  if (command === null || command.length < 3) return [];
  const exact = activeLinesInSection(section, command, true, leadingLineIgnored);
  if (exact.length > 0) return exact;
  if (logicalLines !== undefined) {
    const continuedHits = logicalLines
      .filter((entry) => !entry.ignored && containsToken(entry.text, command, true))
      .map((entry) => section.startLine + entry.startIdx);
    if (continuedHits.length > 0) return continuedHits;
  }
  const parts = command.split(/\s+/);
  if (parts.length === 2) {
    const [bin, sub] = [parts[0]!, parts[1]!];
    if (!leadingLineIgnored && containsToken(section.text, bin, true) && containsToken(section.heading, sub, true)) {
      return [section.startLine];
    }
  }
  return [];
}

function textInvokesOtherSubcommand(text: string, bin: string, targetCommand: string): boolean {
  const targetParts = targetCommand.toLowerCase().trim().split(/\s+/);
  if (targetParts.length < 2) return false;
  const targetSubs = targetParts.slice(1);
  const binRe = new RegExp(`(?<![\\w-])${escapeRegExp(bin)}(?=[ \\t])`, "gi");
  const wordRe = /^[ \t]+([a-z][a-z0-9_-]*)(?![\w-])/i;

  for (const m of text.matchAll(binRe)) {
    let pos = m.index! + m[0].length;
    const seenSubs: string[] = [];
    while (seenSubs.length < targetSubs.length) {
      const wm = wordRe.exec(text.slice(pos));
      if (!wm) break;
      seenSubs.push(wm[1]!.toLowerCase());
      pos += wm[0].length;
    }
    if (seenSubs.length === 0) {
      if (/^[ \t]+--?[a-z]/i.test(text.slice(pos))) return true;
      continue;
    }
    for (let k = 0; k < seenSubs.length; k++) {
      if (seenSubs[k] !== targetSubs[k]) return true;
    }
    if (seenSubs.length < targetSubs.length && /^[ \t]+--?[a-z]/i.test(text.slice(pos))) {
      return true;
    }
  }
  return false;
}

function sectionMentionsOtherSubcommand(
  section: DocSection,
  logicalLines: readonly LogicalSectionLine[],
  bin: string,
  targetCommand: string,
  leadingLineIgnored = false,
): boolean {
  if (findCommandLines(section, targetCommand, leadingLineIgnored, logicalLines).length > 0) return false;
  return logicalLines.some(
    (entry) => !entry.ignored && textInvokesOtherSubcommand(entry.text, bin, targetCommand),
  );
}

function lineInvokesOtherSubcommand(line: string, bin: string, targetCommand: string): boolean {
  if (containsToken(line, targetCommand, true)) return false;
  return textInvokesOtherSubcommand(line, bin, targetCommand);
}

function activeFlagLinesForCommand(
  section: DocSection,
  logicalLines: readonly LogicalSectionLine[],
  flag: string,
  bin: string,
  targetCommand: string,
): number[] {
  const isShort = isSingleLetterFlag(flag);
  const ownBins = new Set([bin.toLowerCase()]);
  return logicalLines
    .filter(
      (entry) =>
        !entry.ignored &&
        containsToken(entry.text, flag) &&
        (!isShort || lineMentionsShortFlagForCli(entry.text, flag, ownBins)) &&
        !lineInvokesOtherSubcommand(entry.text, bin, targetCommand),
    )
    .map((entry) => section.startLine + entry.startIdx);
}

const GENERIC_CONFIG_LEAVES = new Set([
  "args",
  "command",
  "name",
  "type",
  "value",
  "path",
  "url",
  "env",
  "data",
  "error",
  "enabled",
  "default",
  "version",
  "description",
  "config",
  "options",
  "key",
  "keys",
  "items",
  "metadata",
  "spec",
  "status",
  "port",
  "host",
  "timeout",
  "id",
  "mode",
  "format",
  "level",
  "debug",
  "verbose",
  "title",
  "author",
  "category",
  "documentation",
  "tags",
  "summary",
  "label",
  "icon",
]);

function configKeySearchTokens(key: string): string[] {
  if (!key.includes(".")) return [key];
  const leaf = key.split(".").at(-1)!;
  return leaf.length >= 3 && !GENERIC_CONFIG_LEAVES.has(leaf.toLowerCase()) ? [key, leaf] : [key];
}

function activeConfigKeyLines(section: DocSection, key: string, leadingLineIgnored = false): number[] {
  const lines = configKeySearchTokens(key).flatMap((tok) =>
    activeLinesInSection(section, tok, false, leadingLineIgnored),
  );
  return [...new Set(lines)].sort((a, b) => a - b);
}

export function flagDocTokens(
  flag: string,
  _sourceFile: string,
  declaredSpellings?: readonly string[],
): string[] {
  if (declaredSpellings !== undefined && declaredSpellings.length > 0) {
    return [...new Set(declaredSpellings)];
  }
  return [flag];
}

function activeFlagTokensInSection(
  section: DocSection,
  flag: string,
  sourceFile: string,
  declaredSpellings?: readonly string[],
  leadingLineIgnored = false,
  ownBins?: ReadonlySet<string>,
): number[] {
  const secLines = section.text.split("\n");
  const lines = flagDocTokens(flag, sourceFile, declaredSpellings).flatMap((tok) => {
    const isShort = isSingleLetterFlag(tok);
    return findMentions(section.text, tok, { leadingLineIgnored })
      .filter((m) => {
        if (m.ignored) return false;
        if (!isShort) return true;
        const preceding = precedingShellContinuationCommand(secLines, m.line - 1);
        return lineMentionsShortFlagForCli(m.text, tok, ownBins, preceding);
      })
      .map((m) => section.startLine + m.line - 1);
  });
  return [...new Set(lines)].sort((a, b) => a - b);
}

function docHasActiveFlagToken(
  content: string,
  flag: string,
  sourceFile: string,
  declaredSpellings?: readonly string[],
  ownBins?: ReadonlySet<string>,
): boolean {
  const docLines = content.split("\n");
  return flagDocTokens(flag, sourceFile, declaredSpellings).some((tok) => {
    const isShort = isSingleLetterFlag(tok);
    return findMentions(content, tok).some((m) => {
      if (m.ignored) return false;
      if (!isShort) return true;
      const preceding = precedingShellContinuationCommand(docLines, m.line - 1);
      return lineMentionsShortFlagForCli(m.text, tok, ownBins, preceding);
    });
  });
}

function sectionHasFlagToken(
  text: string,
  flag: string,
  sourceFile: string,
  declaredSpellings?: readonly string[],
): boolean {
  return flagDocTokens(flag, sourceFile, declaredSpellings).some((tok) => containsToken(text, tok));
}

const GENERIC_ENV_PREFIXES = new Set([
  "ENABLE_",
  "DISABLE_",
  "USE_",
  "MAX_",
  "MIN_",
  "DEFAULT_",
  "TEST_",
  "DEBUG_",
  "LOG_",
  "APP_",
  "API_",
  "AUTH_",
  "HTTP_",
  "HTTPS_",
  "TLS_",
  "SSL_",
  "DB_",
  "SQL_",
  "PORT_",
  "HOST_",
  "URL_",
  "PATH_",
  "DIR_",
  "FILE_",
  "DATA_",
  "CONFIG_",
  "ENV_",
  "DEV_",
  "PROD_",
  "NODE_",
  "NEXT_",
  "PUBLIC_",
  "VITE_",
  "REACT_",
  "ALLOW_",
  "SKIP_",
  "FORCE_",
  "AUTO_",
  "CUSTOM_",
  "EXTRA_",
  "LOCAL_",
  "REMOTE_",
  "SERVER_",
  "CLIENT_",
  "USER_",
  "ADMIN_",
  "ROOT_",
  "BASE_",
  "HOME_",
]);

const ENV_REF_DOC_PATH_RE = /(?:^|\/)(?:[^/]*(?:env[-_]?var|environment|variables)[^/]*)\.(?:md|mdx)$/i;
const ENV_REF_HEADING_RE =
  /\b(?:env(?:ironment)?\s+vars?|env(?:ironment)?\s+variables?|environment\s+config(?:uration)?|env\s+config(?:uration)?)\b/i;

function candidateEnvPrefixes(envName: string): { prefix: string; segments: number }[] {
  const parts = envName.split("_").filter((p) => p !== "");
  const out: { prefix: string; segments: number }[] = [];
  if (parts.length >= 3) {
    out.push({ prefix: `${parts[0]}_${parts[1]}_`, segments: 2 });
  }
  if (parts.length >= 2) {
    const p1 = `${parts[0]}_`;
    if (parts[0]!.length >= 4 && !GENERIC_ENV_PREFIXES.has(p1)) {
      out.push({ prefix: p1, segments: 1 });
    }
  }
  return out;
}

function envSuffixKeywords(envName: string, prefix: string): string[] {
  const tail = envName.startsWith(prefix) ? envName.slice(prefix.length) : envName;
  return tail
    .toLowerCase()
    .split("_")
    .filter((w) => w.length >= 3 && !["enabled", "override", "default", "max", "min", "use", "set"].includes(w));
}

const GENERIC_ADDED_SCRIPTS = new Set([
  "typecheck",
  "lint",
  "lint:fix",
  "lint-fix",
  "format",
  "check",
  "prepare",
  "prepack",
  "postpack",
  "prepublish",
  "prepublishOnly",
  "postinstall",
  "preinstall",
]);

function nearestPackageDir(filePath: string, packageDirs?: ReadonlySet<string>): string {
  if (packageDirs === undefined || packageDirs.size === 0) return "";
  let dir = dirname(filePath);
  while (true) {
    if (packageDirs.has(dir)) return dir;
    if (dir === "") break;
    dir = dirname(dir);
  }
  return "";
}

const OPTION_PLACEHOLDER_RE = /(?:\[\s*(?:options?|flags?)(?:\s*\.\.\.)?\s*\]|<\s*(?:options?|flags?)(?:\s*\.\.\.)?\s*>)/i;

function resolveScriptDirToken(
  rawDir: string,
  baseDir: string,
  docPkgDir: string,
  packageDirs?: ReadonlySet<string>,
): string | null {
  const cleaned = rawDir.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  if (cleaned === "") return null;
  const fromBase = normalizeRelativeRepoPath(baseDir, cleaned);
  if (packageDirs !== undefined && packageDirs.size > 0) {
    if (fromBase !== null && packageDirs.has(fromBase)) return fromBase;
    if (!cleaned.startsWith("..")) {
      const fromRoot = normalizeRelativeRepoPath("", cleaned);
      if (fromRoot !== null && packageDirs.has(fromRoot)) return fromRoot;
      if (docPkgDir !== baseDir) {
        const fromPkg = normalizeRelativeRepoPath(docPkgDir, cleaned);
        if (fromPkg !== null && packageDirs.has(fromPkg)) return fromPkg;
      }
    }
    if (fromBase !== null) {
      return nearestPackageDir(fromBase === "" ? "_" : `${fromBase}/_`, packageDirs);
    }
    return null;
  }
  return fromBase;
}

function splitShellSegments(line: string): string[] {
  const segments: string[] = [];
  let inQuote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuote !== null) {
      if (inQuote === '"' && ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === ";") {
      segments.push(line.slice(start, i).trim());
      start = i + 1;
    } else if (ch === "&" && line[i + 1] === "&") {
      segments.push(line.slice(start, i).trim());
      i += 1;
      start = i + 1;
    } else if (ch === "|") {
      segments.push(line.slice(start, i).trim());
      if (line[i + 1] === "|") i += 1;
      start = i + 1;
    }
  }
  segments.push(line.slice(start).trim());
  return segments.filter((s) => s !== "");
}

function tokenizeShellWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let inToken = false;
  let inQuote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (inQuote !== null) {
      if (inQuote === '"' && ch === "\\" && i + 1 < segment.length) {
        current += segment[i + 1]!;
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[i + 1]!;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "#") break;
    current += ch;
    inToken = true;
  }
  if (inToken) words.push(current);
  return words;
}

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

interface ParsedPmInvocation {
  readonly pm: string;
  readonly dirTarget: string | null;
  readonly workspaceTarget: string | null;
  readonly scriptName: string | null;
}

function parsePackageManagerSegment(segment: string): ParsedPmInvocation | null {
  const words = tokenizeShellWords(segment);
  let i = 0;
  if (words[i] === "$") i += 1;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1;
  if (words[i] === "env") {
    i += 1;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1;
  }
  if (i >= words.length) return null;
  const cmd = words[i]!;
  if (!PACKAGE_MANAGERS.has(cmd)) return null;
  i += 1;

  let dirTarget: string | null = null;
  let workspaceTarget: string | null = null;
  const positionals: string[] = [];

  for (; i < words.length; i++) {
    const tok = words[i]!;
    if (tok === "--") break;

    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1) {
      const flag = tok.slice(0, eqIdx);
      const val = tok.slice(eqIdx + 1);
      if (flag === "--prefix" || flag === "--dir" || flag === "--cwd" || flag === "-C") {
        dirTarget = val;
        continue;
      }
      if (flag === "--workspace" || flag === "-w" || flag === "--filter" || flag === "-F") {
        workspaceTarget = val;
        continue;
      }
      if (flag.startsWith("-")) continue;
    }

    if (tok === "--prefix" || tok === "--dir" || tok === "--cwd" || tok === "-C") {
      if (i + 1 < words.length) {
        dirTarget = words[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (tok === "--workspace" || tok === "-w" || tok === "--filter" || tok === "-F") {
      if (i + 1 < words.length) {
        workspaceTarget = words[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (tok.startsWith("-")) continue;

    if (cmd === "yarn" && positionals.length === 0 && tok === "workspace" && i + 1 < words.length) {
      workspaceTarget = words[i + 1]!;
      i += 1;
      continue;
    }
    positionals.push(tok);
  }

  let scriptName: string | null = null;
  if (positionals.length > 0) {
    if (positionals[0] === "run" || positionals[0] === "run-script") {
      scriptName = positionals[1] ?? null;
    } else {
      scriptName = positionals[0]!;
    }
  }
  return { pm: cmd, dirTarget, workspaceTarget, scriptName };
}

function resolvePmInvocationTargetDir(
  parsed: ParsedPmInvocation,
  effectiveCwd: string | null,
  baseDir: string,
  docPkgDir: string,
  options: MatchFactsOptions,
): string | null {
  const effectiveBase = effectiveCwd ?? baseDir;
  if (parsed.dirTarget !== null) {
    return resolveScriptDirToken(parsed.dirTarget, effectiveBase, docPkgDir, options.packageDirs);
  }
  if (parsed.workspaceTarget !== null) {
    const ws = parsed.workspaceTarget.trim();
    if (options.packageNameToDir?.has(ws)) return options.packageNameToDir.get(ws)!;
    const asPath = resolveScriptDirToken(ws, effectiveCwd ?? docPkgDir, docPkgDir, options.packageDirs);
    if (asPath !== null && (options.packageDirs === undefined || options.packageDirs.has(asPath))) {
      return asPath;
    }
    return null;
  }
  if (effectiveCwd !== null) {
    if (options.packageDirs !== undefined && options.packageDirs.size > 0) {
      return options.packageDirs.has(effectiveCwd)
        ? effectiveCwd
        : nearestPackageDir(effectiveCwd === "" ? "_" : `${effectiveCwd}/_`, options.packageDirs);
    }
    return effectiveCwd;
  }
  return docPkgDir;
}

function resolveScriptInvocationDirs(
  line: string,
  docPath: string,
  fenceCwd: string | null,
  options: MatchFactsOptions,
  scriptName?: string,
): { readonly dirs: Set<string>; readonly hasPmInvocation: boolean } {
  const docDir = dirname(docPath);
  const docPkgDir = nearestPackageDir(docPath, options.packageDirs);
  const baseDir = fenceCwd ?? docDir;
  const segments = splitShellSegments(line);

  let effectiveCwd: string | null = fenceCwd;
  const pmDirs = new Set<string>();
  let matchedPm = false;
  let fallbackCwd: string | null = null;
  let foundFallback = false;
  const scriptRe =
    scriptName !== undefined ? new RegExp(`(?<![\\w-])${escapeRegExp(scriptName)}(?![\\w-])`) : null;

  for (const seg of segments) {
    const cdSeg = /^\s*(?:\$\s+)?cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*$/.exec(seg);
    if (cdSeg) {
      const target = cdSeg[1] ?? cdSeg[2] ?? cdSeg[3]!;
      const next = resolveScriptDirToken(target, effectiveCwd ?? docDir, docPkgDir, options.packageDirs);
      if (next !== null) effectiveCwd = next;
      continue;
    }

    const parsedPm = parsePackageManagerSegment(seg);
    if (parsedPm !== null) {
      if (scriptName === undefined || parsedPm.scriptName === scriptName) {
        matchedPm = true;
        const resolved = resolvePmInvocationTargetDir(parsedPm, effectiveCwd, baseDir, docPkgDir, options);
        if (resolved !== null) pmDirs.add(resolved);
      }
      continue;
    }

    if (!foundFallback && scriptRe !== null && scriptRe.test(seg)) {
      foundFallback = true;
      fallbackCwd = effectiveCwd;
    }
  }

  if (matchedPm) {
    return { dirs: pmDirs, hasPmInvocation: true };
  }

  const cwdToUse = foundFallback ? fallbackCwd : effectiveCwd;
  const fallbackDirs = new Set<string>();
  if (cwdToUse !== null) {
    if (options.packageDirs !== undefined && options.packageDirs.size > 0) {
      fallbackDirs.add(
        options.packageDirs.has(cwdToUse)
          ? cwdToUse
          : nearestPackageDir(cwdToUse === "" ? "_" : `${cwdToUse}/_`, options.packageDirs),
      );
    } else {
      fallbackDirs.add(cwdToUse);
    }
  } else {
    fallbackDirs.add(docPkgDir);
  }
  return { dirs: fallbackDirs, hasPmInvocation: false };
}

function extractInlineCodeSpans(text: string): string[] {
  const spans: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let n = 1;
      while (text[i + n] === "`") n += 1;
      const run = "`".repeat(n);
      let close = -1;
      for (let j = text.indexOf(run, i + n); j !== -1; j = text.indexOf(run, j + 1)) {
        if (text[j - 1] !== "`" && text[j + n] !== "`") {
          close = j;
          break;
        }
      }
      if (close === -1) {
        i += n;
      } else {
        spans.push(text.slice(i + n, close).trim());
        i = close + n;
      }
    } else {
      i += 1;
    }
  }
  return spans;
}

const FENCE_DELIM_RE = /^ {0,3}(?:`{3,}|~{3,})/;

function computeSectionFenceCwds(
  sectionLines: readonly string[],
  logicalLines: readonly LogicalSectionLine[],
  mask: readonly boolean[],
  docPath: string,
  options: MatchFactsOptions,
): Map<number, string | null> {
  const docDir = dirname(docPath);
  const docPkgDir = nearestPackageDir(docPath, options.packageDirs);
  const cwds = new Map<number, string | null>();
  let currentCwd: string | null = null;
  let wasFenced = false;

  for (const entry of logicalLines) {
    const idx = entry.startIdx;
    const inFence = mask[idx] === true;
    if (!inFence) {
      currentCwd = null;
      wasFenced = false;
      cwds.set(idx + 1, null);
      continue;
    }
    if (!wasFenced || FENCE_DELIM_RE.test(sectionLines[idx] ?? "")) {
      currentCwd = null;
      wasFenced = true;
      cwds.set(idx + 1, null);
      continue;
    }
    cwds.set(idx + 1, currentCwd);
    const cdLine = /^\s*(?:\$\s+)?cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*$/.exec(entry.text);
    if (cdLine) {
      const target = cdLine[1] ?? cdLine[2] ?? cdLine[3]!;
      const next = resolveScriptDirToken(target, currentCwd ?? docDir, docPkgDir, options.packageDirs);
      if (next !== null) currentCwd = next;
    }
  }
  return cwds;
}

function scriptMentionLinesInSection(
  section: DocSection,
  sectionLines: readonly string[],
  logicalLines: readonly LogicalSectionLine[],
  scriptName: string,
  docPath: string,
  scriptPkgDir: string,
  options: MatchFactsOptions,
  requireRunnerOrJson: boolean,
): number[] {
  const mask = fencedLineMask(sectionLines);
  const cwds = computeSectionFenceCwds(sectionLines, logicalLines, mask, docPath, options);
  const esc = escapeRegExp(scriptName);
  const jsonEntryRe = new RegExp(`"${esc}"\\s*:`);
  const matched: number[] = [];

  for (const entry of logicalLines) {
    if (entry.ignored) continue;
    if (!containsToken(entry.text, scriptName)) continue;

    if (mask[entry.startIdx]) {
      if (FENCE_DELIM_RE.test(sectionLines[entry.startIdx] ?? "")) continue;
      const resolved = resolveScriptInvocationDirs(
        entry.text,
        docPath,
        cwds.get(entry.startIdx + 1) ?? null,
        options,
        scriptName,
      );
      if (resolved.dirs.has(scriptPkgDir)) {
        if (!requireRunnerOrJson || resolved.hasPmInvocation || jsonEntryRe.test(entry.text)) {
          matched.push(section.startLine + entry.startIdx);
        }
      }
    } else {
      for (const span of extractInlineCodeSpans(entry.text)) {
        if (!containsToken(span, scriptName)) continue;
        const resolved = resolveScriptInvocationDirs(span, docPath, null, options, scriptName);
        if (resolved.dirs.has(scriptPkgDir)) {
          if (!requireRunnerOrJson || resolved.hasPmInvocation || jsonEntryRe.test(span)) {
            matched.push(section.startLine + entry.startIdx);
            break;
          }
        }
      }
    }
  }

  return [...new Set(matched)].sort((a, b) => a - b);
}

export interface MatchFactsOptions {
  readonly packageDirs?: ReadonlySet<string>;
  readonly packageNameToDir?: ReadonlyMap<string, string>;
}

export function matchFactsToDoc(
  docPath: string,
  docContent: string,
  facts: readonly SurfaceChange[],
  maxChecksPerDoc = 8,
  options: MatchFactsOptions = {},
): MatchedFactCheck[] {
  if (facts.length === 0) return [];
  const content = isHtmlDocPath(docPath) ? extractHtmlText(docContent) : docContent;
  const docLines = content.split("\n");
  const sections = parseDocSections(docPath, docContent);
  const sectionLeadingIgnored = sections.map(
    (s) => s.startLine >= 2 && (docLines[s.startLine - 2]?.includes(IGNORE_MARKER) ?? false),
  );
  const sectionLinesCache = sections.map((s) => s.text.split("\n"));
  const isSectionLineIgnored = (secIdx: number, lineIdx: number): boolean => {
    const lines = sectionLinesCache[secIdx]!;
    if (lines[lineIdx]?.includes(IGNORE_MARKER)) return true;
    if (lineIdx > 0) return lines[lineIdx - 1]?.includes(IGNORE_MARKER) ?? false;
    return sectionLeadingIgnored[secIdx] === true;
  };
  const sectionLogicalLines = sections.map((_, secIdx) =>
    joinShellContinuations(sectionLinesCache[secIdx]!, (idx) => isSectionLineIgnored(secIdx, idx)),
  );

  const rawMatches: Omit<MatchedFactCheck, "id">[] = [];
  const dedupe = new Set<string>();

  const push = (
    fact: SurfaceChange,
    section: DocSection,
    matchKind: "direct" | "sibling" | "command",
    matchedLines: readonly number[],
    priority: number,
  ) => {
    const key = `${section.id}::${fact.kind}::${JSON.stringify(fact)}`;
    if (dedupe.has(key)) return;
    dedupe.add(key);
    const windowed = windowSectionText(section, matchedLines);
    rawMatches.push({
      fact,
      section,
      sectionText: windowed.text,
      sectionTruncated: windowed.truncated,
      matchKind,
      matchedLines,
      priority,
    });
  };

  for (const fact of facts) {
    switch (fact.kind) {
      case "flag_renamed": {
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const oldLines = activeFlagTokensInSection(
            section,
            fact.old_flag,
            fact.file,
            fact.old_spellings,
            sectionLeadingIgnored[secIdx],
          );
          if (oldLines.length > 0) {
            push(fact, section, "direct", oldLines, 10);
          }
        }
        break;
      }
      case "flag_removed": {
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const oldLines = activeFlagTokensInSection(
            section,
            fact.old_flag,
            fact.file,
            fact.spellings,
            sectionLeadingIgnored[secIdx],
          );
          if (oldLines.length > 0) {
            push(fact, section, "direct", oldLines, 10);
          }
        }
        break;
      }
      case "flag_added": {
        const commandParts = fact.command?.trim().split(/\s+/) ?? [];
        const hasSubcommand = commandParts.length >= 2;
        const bin = commandParts[0] ?? null;

        const commandSectionIndices = new Set<number>();
        if (hasSubcommand && fact.command !== null && bin !== null) {
          for (let i = 0; i < sections.length; i++) {
            if (
              findCommandLines(
                sections[i]!,
                fact.command,
                sectionLeadingIgnored[i],
                sectionLogicalLines[i],
              ).length > 0
            ) {
              commandSectionIndices.add(i);
            }
          }
          for (const parentIdx of [...commandSectionIndices]) {
            const parentPath = sections[parentIdx]!.headingPath;
            if (parentPath.length === 0) continue;
            let blockedSubtreeDepth: number | null = null;
            for (let j = parentIdx + 1; j < sections.length; j++) {
              const childPath = sections[j]!.headingPath;
              if (childPath.length <= parentPath.length) break;
              if (!parentPath.every((h, k) => childPath[k] === h)) break;
              if (blockedSubtreeDepth !== null) {
                if (childPath.length > blockedSubtreeDepth) continue;
                blockedSubtreeDepth = null;
              }
              if (
                sectionMentionsOtherSubcommand(
                  sections[j]!,
                  sectionLogicalLines[j]!,
                  bin,
                  fact.command,
                  sectionLeadingIgnored[j],
                )
              ) {
                blockedSubtreeDepth = childPath.length;
                continue;
              }
              commandSectionIndices.add(j);
            }
          }
        }

        if (hasSubcommand && fact.command !== null && bin !== null) {
          if (commandSectionIndices.size > 0) {
            const documentedForCommand = [...commandSectionIndices].some((idx) =>
              flagDocTokens(fact.new_flag, fact.file, fact.spellings).some(
                (tok) =>
                  activeFlagLinesForCommand(
                    sections[idx]!,
                    sectionLogicalLines[idx]!,
                    tok,
                    bin,
                    fact.command!,
                  ).length > 0,
              ),
            );
            if (documentedForCommand) break;
          } else {
            const documentedOutsideOtherCommand = sections.some(
              (s, idx) =>
                flagDocTokens(fact.new_flag, fact.file, fact.spellings).some(
                  (tok) =>
                    activeFlagLinesForCommand(s, sectionLogicalLines[idx]!, tok, bin, fact.command!).length > 0,
                ) &&
                !sectionMentionsOtherSubcommand(
                  s,
                  sectionLogicalLines[idx]!,
                  bin,
                  fact.command!,
                  sectionLeadingIgnored[idx],
                ),
            );
            if (documentedOutsideOtherCommand) break;
          }
        } else {
          const ownBins = bin !== null ? new Set([bin.toLowerCase()]) : undefined;
          if (docHasActiveFlagToken(content, fact.new_flag, fact.file, fact.spellings, ownBins)) break;
        }

        const ownBins = bin !== null ? new Set([bin.toLowerCase()]) : undefined;
        const docMentionsCommand =
          fact.command !== null &&
          (commandSectionIndices.size > 0 ||
            containsToken(content, fact.command, true) ||
            sectionLogicalLines.some((ls) => ls.some((e) => !e.ignored && containsToken(e.text, fact.command!, true))));
        const distinctiveSiblings = fact.siblings.filter((s) => !GENERIC_FLAGS.has(s));
        const anyFlagRe = /\.go$/i.test(fact.file)
          ? /(?<![\w-])--?[a-z][a-z0-9-]*(?![\w-])/
          : /--[a-z][a-z0-9-]*/;
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const leadIgnored = sectionLeadingIgnored[secIdx]!;
          const logicalLines = sectionLogicalLines[secIdx]!;
          const flagAlreadyInSection =
            hasSubcommand && fact.command !== null && bin !== null
              ? flagDocTokens(fact.new_flag, fact.file, fact.spellings).some(
                  (tok) => activeFlagLinesForCommand(section, logicalLines, tok, bin, fact.command!).length > 0,
                )
              : activeFlagTokensInSection(section, fact.new_flag, fact.file, fact.spellings, leadIgnored, ownBins).length > 0;
          if (flagAlreadyInSection) continue;
          if (
            hasSubcommand &&
            fact.command !== null &&
            bin !== null &&
            !commandSectionIndices.has(secIdx) &&
            sectionMentionsOtherSubcommand(section, logicalLines, bin, fact.command, leadIgnored)
          ) {
            continue;
          }
          const siblingHits = fact.siblings.flatMap((sib) =>
            activeFlagTokensInSection(section, sib, fact.file, fact.sibling_spellings?.[sib], leadIgnored),
          );
          const matchedDistinctiveSibs = distinctiveSiblings.filter((s) =>
            sectionHasFlagToken(section.text, s, fact.file, fact.sibling_spellings?.[s]),
          );
          const distinctiveCount = matchedDistinctiveSibs.length;
          const flagPrefix = /^--([a-z][a-z0-9]{2,})-/.exec(fact.new_flag)?.[1] ?? null;
          const samePrefixSiblingMatch =
            flagPrefix !== null &&
            matchedDistinctiveSibs.some((s) => s.startsWith(`--${flagPrefix}-`));
          const cmdLines = findCommandLines(section, fact.command, leadIgnored, logicalLines);
          const sectionHasFlagForCommand =
            hasSubcommand && fact.command !== null && bin !== null
              ? logicalLines.some(
                  (entry) =>
                    !entry.ignored &&
                    anyFlagRe.test(entry.text) &&
                    !lineInvokesOtherSubcommand(entry.text, bin, fact.command!),
                )
              : logicalLines.some((entry) => !entry.ignored && anyFlagRe.test(entry.text));
          const sectionHasOptionPlaceholder =
            fact.command !== null &&
            logicalLines.some((entry) => {
              if (entry.ignored) return false;
              if (!OPTION_PLACEHOLDER_RE.test(entry.text)) return false;
              if (hasSubcommand && bin !== null && lineInvokesOtherSubcommand(entry.text, bin, fact.command!)) {
                return false;
              }
              return (
                containsToken(entry.text, fact.command!, true) ||
                (bin !== null && containsToken(entry.text, bin, true))
              );
            });
          if (
            siblingHits.length > 0 &&
            (cmdLines.length > 0 ||
              distinctiveCount >= 2 ||
              (docMentionsCommand && distinctiveCount >= 1) ||
              samePrefixSiblingMatch)
          ) {
            push(
              fact,
              section,
              "sibling",
              [...new Set([...cmdLines, ...siblingHits])].sort((a, b) => a - b),
              cmdLines.length > 0 ? 8 : 6,
            );
          } else if (
            !(fact.helper_scoped === true && !hasSubcommand) &&
            cmdLines.length > 0 &&
            (sectionHasFlagForCommand || sectionHasOptionPlaceholder)
          ) {
            push(fact, section, "command", cmdLines, 7);
          }
        }
        break;
      }
      case "env_renamed":
      case "env_removed": {
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const lines = activeLinesInSection(section, fact.old_env, false, sectionLeadingIgnored[secIdx]);
          if (lines.length > 0) push(fact, section, "direct", lines, 10);
        }
        break;
      }
      case "env_added": {
        if (docHasActiveToken(content, fact.new_env)) break;
        let matchedBySameFileSiblings = false;
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const leadIgnored = sectionLeadingIgnored[secIdx]!;
          const matchedSibs = fact.siblings.filter(
            (s) => activeLinesInSection(section, s, false, leadIgnored).length > 0,
          );
          if (matchedSibs.length >= 2) {
            matchedBySameFileSiblings = true;
            const lines = matchedSibs.flatMap((s) => activeLinesInSection(section, s, false, leadIgnored));
            push(fact, section, "sibling", [...new Set(lines)].sort((a, b) => a - b), 7);
          }
        }
        if (!matchedBySameFileSiblings) {
          const prefixes = candidateEnvPrefixes(fact.new_env);
          if (prefixes.length > 0) {
            const isRefPath = ENV_REF_DOC_PATH_RE.test(docPath);
            const scored: { section: DocSection; lines: number[]; score: number }[] = [];
            for (let secIdx = 0; secIdx < sections.length; secIdx++) {
              const section = sections[secIdx]!;
              const secLines = sectionLinesCache[secIdx]!;
              const headingText = section.headingPath.join(" ");
              const isRefSection = isRefPath || ENV_REF_HEADING_RE.test(headingText);
              for (const { prefix, segments } of prefixes) {
                if (segments === 1 && !isRefSection) continue;
                const re = new RegExp(`(?<![\\w-])${escapeRegExp(prefix)}[A-Z0-9_]{2,}(?![\\w-])`, "g");
                const envSet = new Set<string>();
                const hitLines = new Set<number>();
                for (let lineIdx = 0; lineIdx < secLines.length; lineIdx++) {
                  if (isSectionLineIgnored(secIdx, lineIdx)) continue;
                  const line = secLines[lineIdx]!;
                  re.lastIndex = 0;
                  for (const m of line.matchAll(re)) {
                    const name = m[0];
                    if (name === fact.new_env || isStandardEnvVar(name)) continue;
                    envSet.add(name);
                    hitLines.add(section.startLine + lineIdx);
                  }
                }
                if (envSet.size >= 2) {
                  const keywords = envSuffixKeywords(fact.new_env, prefix);
                  const headingHits = keywords.filter((kw) => headingText.toLowerCase().includes(kw)).length;
                  const bodyHits = keywords.filter((kw) => section.text.toLowerCase().includes(kw)).length;
                  const hasTableOrList = /^\s*(?:\||[-*]\s+`)/m.test(section.text) ? 2 : 0;
                  const score =
                    segments * 10 +
                    headingHits * 8 +
                    bodyHits * 3 +
                    hasTableOrList +
                    Math.min(envSet.size, 6);
                  scored.push({
                    section,
                    lines: [...hitLines].sort((a, b) => a - b),
                    score,
                  });
                  break;
                }
              }
            }
            scored.sort((a, b) => b.score - a.score || a.section.startLine - b.section.startLine);
            for (const match of scored.slice(0, 2)) {
              push(fact, match.section, "sibling", match.lines, 6);
            }
          }
        }
        break;
      }
      case "default_changed": {
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const leadIgnored = sectionLeadingIgnored[secIdx]!;
          const idLines = fact.name.startsWith("--")
            ? activeFlagTokensInSection(section, fact.name, fact.file, fact.spellings, leadIgnored)
            : activeLinesInSection(section, fact.name, false, leadIgnored);
          if (idLines.length === 0) continue;
          const valLines = activeLinesInSection(section, fact.old_value, false, leadIgnored);
          const nearVal = valLines.filter((vl) => idLines.some((il) => Math.abs(il - vl) <= 3));
          if (nearVal.length > 0) {
            push(fact, section, "direct", [...new Set([...idLines, ...nearVal])].sort((a, b) => a - b), 9);
          } else if (idLines.length > 0) {
            push(fact, section, "direct", idLines, 5);
          }
        }
        break;
      }
      case "version_changed": {
        const keyword =
          fact.runtime === "nvmrc"
            ? "node"
            : fact.runtime === "toolchain"
              ? "go"
              : fact.runtime === "python-version"
                ? "python"
                : fact.runtime;
        const kwRe = new RegExp(`\\b${escapeRegExp(keyword)}(?:\\.js)?\\b`, "i");
        for (const section of sections) {
          const secLines = section.text.split("\n");
          const matched: number[] = [];
          secLines.forEach((line, idx) => {
            const hit =
              fact.runtime === "image"
                ? line.includes(fact.old_version)
                : kwRe.test(line) && fact.stale_numbers.some((n) => containsToken(line, n));
            if (hit) matched.push(section.startLine + idx);
          });
          if (matched.length > 0) push(fact, section, "direct", matched, 9);
        }
        break;
      }
      case "script_or_command_changed": {
        const scriptPkgDir = dirname(fact.file);

        if (fact.change_type === "removed" || fact.change_type === "renamed") {
          if (fact.old_name === null) break;
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const lines = scriptMentionLinesInSection(
              section,
              sectionLinesCache[secIdx]!,
              sectionLogicalLines[secIdx]!,
              fact.old_name,
              docPath,
              scriptPkgDir,
              options,
              false,
            );
            if (lines.length > 0) push(fact, section, "direct", lines, 9);
          }
        } else if (fact.change_type === "modified") {
          if (fact.old_name === null) break;
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const lines = scriptMentionLinesInSection(
              section,
              sectionLinesCache[secIdx]!,
              sectionLogicalLines[secIdx]!,
              fact.old_name,
              docPath,
              scriptPkgDir,
              options,
              false,
            );
            if (lines.length > 0) push(fact, section, "direct", lines, 5);
          }
        } else if (fact.change_type === "added" && fact.new_name !== null) {
          if (GENERIC_ADDED_SCRIPTS.has(fact.new_name)) break;
          if (docHasActiveToken(content, fact.new_name)) break;
          const colonIdx = fact.new_name.indexOf(":");
          const scriptNamespace = colonIdx > 0 ? fact.new_name.slice(0, colonIdx + 1) : null;
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const matchedSibs = fact.siblings.filter(
              (s) =>
                scriptMentionLinesInSection(
                  section,
                  sectionLinesCache[secIdx]!,
                  sectionLogicalLines[secIdx]!,
                  s,
                  docPath,
                  scriptPkgDir,
                  options,
                  true,
                ).length > 0,
            );
            if (matchedSibs.length < 2) continue;
            if (scriptNamespace !== null) {
              const hasSameNamespace = matchedSibs.some((s) => s.startsWith(scriptNamespace));
              const isGeneralScriptsSection = /\b(?:scripts|commands|contributing|workflow)\b/i.test(
                section.headingPath.join(" "),
              );
              if (!hasSameNamespace && !isGeneralScriptsSection) continue;
            }
            const lines = matchedSibs.flatMap((s) =>
              scriptMentionLinesInSection(
                section,
                sectionLinesCache[secIdx]!,
                sectionLogicalLines[secIdx]!,
                s,
                docPath,
                scriptPkgDir,
                options,
                true,
              ),
            );
            push(fact, section, "sibling", [...new Set(lines)].sort((a, b) => a - b), 5);
          }
        }
        break;
      }
      case "config_key_changed": {
        if ((fact.change_type === "removed" || fact.change_type === "renamed") && fact.old_key !== null) {
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const lines = activeConfigKeyLines(section, fact.old_key, sectionLeadingIgnored[secIdx]);
            if (lines.length > 0) push(fact, section, "direct", lines, 9);
          }
        } else if (fact.change_type === "added" && fact.new_key !== null) {
          const searchTokens = [...configKeySearchTokens(fact.new_key)];
          if (/\.go$/i.test(fact.file) && !fact.new_key.includes(".")) {
            searchTokens.push(`--${fact.new_key}`, `-${fact.new_key}`);
          }
          const alreadyDoc = searchTokens.some((tok) => docHasActiveToken(content, tok));
          if (alreadyDoc) break;
          const distinctiveSiblings = fact.siblings.filter(
            (s) => s.includes(".") || !GENERIC_CONFIG_LEAVES.has(s.toLowerCase()),
          );
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const leadIgnored = sectionLeadingIgnored[secIdx]!;
            const matchedSibs = distinctiveSiblings.filter(
              (s) => activeConfigKeyLines(section, s, leadIgnored).length > 0,
            );
            if (matchedSibs.length >= 2) {
              const lines = matchedSibs.flatMap((s) => activeConfigKeyLines(section, s, leadIgnored));
              push(fact, section, "sibling", [...new Set(lines)].sort((a, b) => a - b), 6);
            }
          }
        }
        break;
      }
      case "export_changed": {
        const directPriority = fact.low_priority === true ? 2 : 8;
        const sigPriority = fact.low_priority === true ? 1 : 6;
        if ((fact.change_type === "removed" || fact.change_type === "renamed") && fact.old_name !== null) {
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const lines = findMentions(section.text, fact.old_name, {
              leadingLineIgnored: sectionLeadingIgnored[secIdx]!,
            })
              .filter((m) => m.inCode && !m.ignored)
              .map((m) => section.startLine + m.line - 1);
            if (lines.length > 0) push(fact, section, "direct", lines, directPriority);
          }
        } else if (fact.change_type === "signature_changed" && fact.new_name !== null) {
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const lines = findMentions(section.text, fact.new_name, {
              leadingLineIgnored: sectionLeadingIgnored[secIdx]!,
            })
              .filter((m) => m.inCode && !m.ignored)
              .map((m) => section.startLine + m.line - 1);
            if (lines.length > 0) push(fact, section, "direct", lines, sigPriority);
          }
        } else if (fact.change_type === "added" && fact.new_name !== null) {
          if (docHasActiveToken(content, fact.new_name)) break;
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const leadIgnored = sectionLeadingIgnored[secIdx]!;
            const matchedSibs = fact.siblings.filter((s) =>
              findMentions(section.text, s, { leadingLineIgnored: leadIgnored }).some((m) => m.inCode && !m.ignored),
            );
            if (matchedSibs.length >= 2) {
              const lines = matchedSibs.flatMap((s) =>
                findMentions(section.text, s, { leadingLineIgnored: leadIgnored })
                  .filter((m) => m.inCode && !m.ignored)
                  .map((m) => section.startLine + m.line - 1),
              );
              push(fact, section, "sibling", [...new Set(lines)].sort((a, b) => a - b), 6);
            }
          }
        }
        break;
      }
      case "ui_or_usage_string_changed": {
        for (let secIdx = 0; secIdx < sections.length; secIdx++) {
          const section = sections[secIdx]!;
          const lines = activeLinesInSection(section, fact.old_text, true, sectionLeadingIgnored[secIdx]);
          if (lines.length > 0) push(fact, section, "direct", lines, 8);
        }
        break;
      }
      case "command_behavior_changed": {
        const flagMatch = /^(?:(.+?)\s+)?(--[a-z][a-z0-9-]*)$/.exec(fact.subject.trim());
        if (flagMatch) {
          const cmd = flagMatch[1] ?? null;
          const flag = flagMatch[2]!;
          const docMentionsCmd = cmd === null || containsToken(content, cmd, true);
          const factPkgDir = nearestPackageDir(fact.file, options.packageDirs);
          const samePkg = factPkgDir !== "" && docPath.startsWith(`${factPkgDir}/`);
          if (docMentionsCmd || samePkg) {
            for (let secIdx = 0; secIdx < sections.length; secIdx++) {
              const section = sections[secIdx]!;
              const flagLines = activeFlagTokensInSection(
                section,
                flag,
                fact.file,
                fact.spellings,
                sectionLeadingIgnored[secIdx],
              );
              if (flagLines.length > 0) {
                push(fact, section, "direct", flagLines, 7);
              }
            }
          }
        } else {
          for (let secIdx = 0; secIdx < sections.length; secIdx++) {
            const section = sections[secIdx]!;
            const lines = findCommandLines(
              section,
              fact.subject,
              sectionLeadingIgnored[secIdx],
              sectionLogicalLines[secIdx],
            );
            if (lines.length > 0) push(fact, section, "command", lines, 6);
          }
        }
        break;
      }
    }
  }

  rawMatches.sort((a, b) => b.priority - a.priority || a.section.startLine - b.section.startLine);
  return rawMatches.slice(0, maxChecksPerDoc).map((m, i) => ({
    ...m,
    id: `c${i}`,
  }));
}

export function extractShippedIdentifiers(lines: readonly string[], path: string): Identifier[] {
  if (isStylesheet(path)) return [];
  return extractIdentifiersFromLines(lines, { flags: "definitions", excludeStandardEnv: true });
}

export { extractIdentifiers };
