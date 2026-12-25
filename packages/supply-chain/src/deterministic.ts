import { addedLines, removedLines, type DiffFile, type DiffLine } from "./diff.ts";
import { hasValidStrongSri, lockfileFormat, NPM_PACKAGE_NAME, parseLockfile, registryUrlMismatch, type LockEntrySource, type LockfileParse, type LockUrl } from "./lockfile.ts";
import { parseActionRepo, type ActionEvidence } from "./action-verify.ts";
import { isValidSourceMap } from "./data-blobs.ts";
import {
  compareLocks,
  compareManifests,
  compareWorkflowsDetailed,
  DEPENDENCY_TYPES,
  loadSnapshot,
  lockModel,
  manifestModel,
  rootMatchesManifest,
  StructureError,
  workflowModel,
  yarnClassicSelectors,
  type BlobSource,
  type ChangedUsesRef,
  type DroppedYarnAlias,
  type LockModel,
  type ManifestModel,
  type StructuralFinding,
} from "./structure.ts";
import { stripComments, stripJsComments, type CommentLanguage } from "./tokenize.ts";

export { isValidSourceMap } from "./data-blobs.ts";

export type FindingSeverity = "deny" | "review";

export type RuleId =
  | "SC001"
  | "SC002"
  | "SC003"
  | "SC004"
  | "SC005"
  | "SC006"
  | "SC007"
  | "SC008"
  | "SC009"
  | "SC010"
  | "SC011"
  | "SC012"
  | "SC013"
  | "SC014"
  | "SC015"
  | "SC016"
  | "SC017"
  | "SC018"
  | "SC019"
  | "SC020"
  | "SC021";

export interface RuleDefinition {
  readonly id: RuleId;
  readonly slug: string;
  readonly title: string;
}

export const RULES: Readonly<Record<RuleId, RuleDefinition>> = {
  SC001: { id: "SC001", slug: "lifecycle-script", title: "Install lifecycle script added or changed" },
  SC002: { id: "SC002", slug: "lockfile-install-script", title: "Lockfile marks a package as running install scripts" },
  SC003: { id: "SC003", slug: "unpinned-action", title: "GitHub Action reference is not pinned to a full commit SHA" },
  SC004: { id: "SC004", slug: "workflow-permission-broadened", title: "Workflow token permission broadened or restriction removed" },
  SC005: { id: "SC005", slug: "privileged-trigger", title: "Privileged workflow trigger added" },
  SC006: { id: "SC006", slug: "dynamic-execution", title: "Dynamic code or process execution added" },
  SC007: { id: "SC007", slug: "encoded-payload", title: "Encoded or obfuscated payload added" },
  SC008: { id: "SC008", slug: "binary-blob", title: "Binary file added or changed" },
  SC009: { id: "SC009", slug: "lockfile-source", title: "Lockfile resolves a package from an unexpected source" },
  SC010: { id: "SC010", slug: "registry-config", title: "Package registry configuration changed" },
  SC011: { id: "SC011", slug: "out-of-scope-change", title: "Dependency update changes more than versions and pins" },
  SC012: { id: "SC012", slug: "semver-major", title: "Semver-major dependency bump" },
  SC013: { id: "SC013", slug: "sensitive-env-read", title: "Code reads a credential-like environment variable or file" },
  SC014: { id: "SC014", slug: "native-build", title: "Native build file added (implicit node-gyp install)" },
  SC015: { id: "SC015", slug: "new-package", title: "Lockfile adds a package whose contents this diff does not show" },
  SC016: { id: "SC016", slug: "opaque-change", title: "File changed without readable content (mode change, rename, empty, or unreadable record)" },
  SC017: { id: "SC017", slug: "lockfile-artifact-changed", title: "Lockfile changes a package's tarball or integrity without a version change" },
  SC018: { id: "SC018", slug: "lockfile-unparsed", title: "Lockfile change the analyzer could not attribute to a package" },
  SC019: { id: "SC019", slug: "malformed-diff", title: "Diff hunk is truncated or malformed" },
  SC020: { id: "SC020", slug: "unverified-install-change", title: "Install-affecting change has no verified package-content diff" },
  SC021: { id: "SC021", slug: "structure-unverified", title: "Workflow, manifest, or lockfile could not be loaded and parsed as a whole file" },
};

export interface StaticFinding {
  readonly rule: RuleId;
  readonly slug: string;
  readonly severity: FindingSeverity;
  readonly file: string;
  readonly line: number | null;
  readonly evidence: string;
}

export type FileKind = "manifest" | "lockfile" | "workflow" | "registry-config" | "source" | "docs" | "other";
export type FileScope = "repo" | "dependency";

export interface ClassifiedFile {
  readonly path: string;
  readonly kind: FileKind;
  readonly scope: FileScope;
  readonly status: DiffFile["status"];
  readonly binary: boolean;
  readonly hunkCount: number;
  readonly addedLineCount: number;
  readonly removedLineCount: number;
  /** `whole-file` when both sides were loaded by blob id and parsed, `lines` when only diff lines were read. */
  readonly analysis: "whole-file" | "lines";
}

export type BumpKind = "major" | "minor" | "patch" | "prerelease" | "ref" | "unknown";

export interface DependencyBump {
  readonly ecosystem: "npm" | "github-actions";
  readonly source: "manifest" | "lockfile" | "workflow";
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly kind: BumpKind;
  readonly file: string;
  /** Lockfile integrity (npm SRI) of the old and new versions, when the lockfile records them. */
  readonly fromIntegrity?: string | null;
  readonly integrity?: string | null;
  /** Human-readable versions, such as the `# v4.2.1` comment beside an action SHA pin. */
  readonly fromLabel?: string;
  readonly toLabel?: string;
  /** Set for a Yarn `resolutions` change, which only a Yarn lockfile covering the manifest can satisfy. */
  readonly manifestField?: "resolutions";
}

export interface AddedPackage {
  readonly name: string;
  readonly version: string;
  readonly file: string;
}

export interface WorkflowDetail {
  readonly file: string;
  readonly verified: boolean;
  readonly isPinOnly: boolean;
  readonly activeTriggers: readonly string[];
  readonly addedTriggers: readonly string[];
  readonly removedTriggers: readonly string[];
  readonly permissionChanges: readonly string[];
  readonly checkoutChanges: readonly { readonly where: string; readonly from: string | null; readonly to: string | null }[];
  readonly commandChanges: readonly { readonly where: string; readonly from: string | null; readonly to: string | null }[];
  readonly addedUsesRefs: readonly { readonly where: string; readonly ref: string; readonly isPinned: boolean }[];
}

export interface DeterministicReport {
  readonly files: readonly ClassifiedFile[];
  readonly findings: readonly StaticFinding[];
  readonly bumps: readonly DependencyBump[];
  readonly addedPackages: readonly AddedPackage[];
  readonly workflowDetails: readonly WorkflowDetail[];
  readonly hardDeny: boolean;
  readonly reviewFloor: boolean;
}

export interface DeterministicPolicy {
  /** Registry hosts that lockfiles may resolve tarballs from without review. */
  readonly allowedRegistryHosts: readonly string[];
  /** Treat semver-major bumps as requiring human review. */
  readonly reviewSemverMajor: boolean;
  /** Treat packages newly added to a lockfile as requiring human review. */
  readonly reviewNewPackages: boolean;
}

export const DEFAULT_POLICY: DeterministicPolicy = {
  allowedRegistryHosts: ["registry.npmjs.org", "registry.yarnpkg.com", "npm.pkg.github.com"],
  reviewSemverMajor: true,
  reviewNewPackages: true,
};

const CODE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|ps1|rb|pl|php|lua)$/i;
const DOC_EXTENSIONS = /\.(?:md|markdown|txt|rst|adoc)$/i;
const TEXT_EXTENSIONS = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|markdown|txt|rst|map|html?|css|lock|cjs|mjs|d\.ts|flow|gyp)$/i;
const SAFE_BINARY_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|eot)$/i;
const LIFECYCLE_KEYS_DEP =
  /"(preinstall|install|postinstall|preuninstall|uninstall|postuninstall)"\s*:\s*(?:("(?:[^"\\]|\\.)*")|(?=\s*$))/g;
const LIFECYCLE_KEYS_GIT_DEP =
  /"(preinstall|install|postinstall|preprepare|prepare|postprepare|preuninstall|uninstall|postuninstall)"\s*:\s*(?:("(?:[^"\\]|\\.)*")|(?=\s*$))/g;
const LIFECYCLE_KEYS_REPO =
  /"(preinstall|install|postinstall|prepublish|preprepare|prepare|postprepare|preuninstall|uninstall|postuninstall)"\s*:\s*(?:("(?:[^"\\]|\\.)*")|(?=\s*$))/g;
const SEMVER_VALUE = /^"[~^<>=v\s]*\d/;
const PERMISSION_SCOPES =
  "actions|attestations|checks|contents|deployments|discussions|id-token|issues|models|packages|pages|pull-requests|repository-projects|security-events|statuses";
const PERMISSION_SCOPE_SET = new Set(PERMISSION_SCOPES.split("|"));
const SCOPE_VALUE = new RegExp(`(?:^\\s*(?:-\\s*)?|[{,]\\s*)['"]?(${PERMISSION_SCOPES}|permissions)['"]?\\s*:\\s*([^,}#]*)`, "g");
const PLAIN_PERMISSION_VALUES = new Set(["read", "write", "none", "read-all", "write-all"]);
const YAML_NODE_PROPERTY = /(?:^|[\s:,[{-])[&*!][^\s,[\]{}]/u;
const PERMISSION_WRITE = new RegExp(`(?:^\\s*(?:-\\s*)?|[{,]\\s*)['"]?(${PERMISSION_SCOPES})['"]?\\s*:\\s*['"]?write\\b`);
const PERMISSION_WRITE_ALL = /(?:^\s*|[{,]\s*)['"]?permissions['"]?\s*:\s*['"]?write-all\b/;
const PERMISSION_RESTRICTION = new RegExp(
  `^\\s*permissions\\s*:|(?:^|[\\s{,])['"]?(?:${PERMISSION_SCOPES})['"]?\\s*:\\s*['"]?(?:read|none)\\b|\\bread-all\\b`,
);
const USES_KEY = /(?:^\s*(?:-\s*)?|[{,]\s*)['"]?uses['"]?\s*:\s*['"]?([^'"\s#,}\]]+)/g;
const PROSE_KEYS = new Set(["name", "run", "description", "if", "shell", "working-directory", "title", "body", "message", "default", "script"]);
const LEADING_KEY = /^\s*(?:-\s*)?['"]?([A-Za-z0-9_-]+)['"]?\s*:/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST = /@sha256:[0-9a-f]{64}$/;
const SOURCE_MAP_DATA = /\/[/*][#@]\s*sourceMappingURL=data:[^\s*]*/g;

const DYNAMIC_EXECUTION: ReadonlyArray<{ readonly pattern: RegExp; readonly label: string }> = [
  { pattern: /\beval\s*\(/, label: "eval(" },
  { pattern: /\bnew\s+Function\s*\(/, label: "new Function(" },
  { pattern: /\bFunction\s*\(\s*['"`]/, label: "Function(string)" },
  { pattern: /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"`](?:node:)?child_process['"`]/, label: "child_process import" },
  { pattern: /\b(?:Bun\.spawn(?:Sync)?|Deno\.(?:Command|run))\s*\(/, label: "runtime process spawn" },
  { pattern: /\b(?:subprocess\.(?:run|call|Popen|check_output)|os\.(?:system|popen))\s*\(/, label: "python process spawn" },
  { pattern: /\b(?:curl|wget)\s+(?:-[A-Za-z-]+\s+)*['"]?https?:\/\//, label: "curl/wget download" },
  { pattern: /\|\s*(?:ba|z|da)?sh\b/, label: "pipe to shell" },
  { pattern: /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"`](?:node:)?vm['"`]|\bvm\.(?:runIn\w*Context|Script|compileFunction)\b/, label: "node vm" },
  { pattern: /\.\s*_compile\s*\(|\bModule\s*\.\s*_load\s*\(/, label: "module compile" },
];

const ENCODED_PAYLOAD: ReadonlyArray<{ readonly pattern: RegExp; readonly label: string; readonly severity: FindingSeverity }> = [
  { pattern: /[A-Za-z0-9+/]{160,}={0,2}/, label: "long base64 literal", severity: "deny" },
  { pattern: /(?:\\x[0-9a-fA-F]{2}){6,}/, label: "hex-escaped string", severity: "review" },
  { pattern: /(?:\\u00[0-9a-fA-F]{2}){6,}/, label: "unicode-escaped string", severity: "review" },
  { pattern: /\b_0x[0-9a-f]{4,}\b/, label: "obfuscator identifier (_0x...)", severity: "review" },
  { pattern: /Buffer\.from\([^)]*['"`]base64['"`]\s*\)|\batob\s*\(/, label: "base64 decode", severity: "review" },
  { pattern: /String\.fromCharCode\s*\((?:\s*\d+\s*,){8,}/, label: "fromCharCode payload", severity: "review" },
];

const SENSITIVE_ENV =
  /process\.env(?:\.|\[\s*['"`])(?:[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIALS?)[A-Z0-9_]*|NPM_\w+|AWS_\w+|GITHUB_(?:ENV|PATH|PAT\w*|AUTH\w*)|GH_(?:PAT\w*|AUTH\w*)|ACTIONS_(?:ID_TOKEN\w*|RUNTIME_TOKEN\w*))/;
const SENSITIVE_FILES = /['"`][^'"`]*(?:\.npmrc|\.ssh\/|id_rsa|id_ed25519|\.aws\/credentials|\.docker\/config\.json|\.git-credentials|\.netrc|\.kube\/config)/;
const ENV_DUMP = /JSON\.stringify\(\s*process\.env\s*\)|Object\.(?:keys|entries|values)\(\s*process\.env\s*\)/;
const REGISTRY_SETTING = /(?:^|\s|:)(?:registry|@[\w.-]+:registry|npmRegistryServer|npmScopes|_authToken|_auth|always-auth|strict-ssl|ignore-scripts|enableScripts|cafile|ca|proxy|https-proxy)\s*[=:]/i;

function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/** Package-content diffs generated by the workflow are dependency scope. Everything in the PR's own diff is repo scope. */
export function fileScope(file: Pick<DiffFile, "source">): FileScope {
  return file.source === "package" ? "dependency" : "repo";
}

export function classifyPath(path: string, scope: FileScope = "repo"): FileKind {
  const name = basename(path);
  if (name === "package.json") return "manifest";
  if (lockfileFormat(path) !== null) return "lockfile";
  if (scope === "repo" && (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || /(^|\/)action\.ya?ml$/.test(path))) {
    return "workflow";
  }
  if (name === ".npmrc" || name === ".yarnrc" || name === ".yarnrc.yml" || name === "bunfig.toml") {
    return "registry-config";
  }
  if (!/\.d\.[cm]?ts$/i.test(name) && CODE_EXTENSIONS.test(name)) return "source";
  if (DOC_EXTENSIONS.test(name) || /^(?:license|licence|changelog|readme|history|authors|notice)(?:\.|$)/i.test(name)) {
    return "docs";
  }
  return "other";
}

function truncateEvidence(text: string, max = 160): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 3)}...` : trimmed;
}

function stripYamlComment(text: string): string {
  return text.replace(/\s+#.*$/, "");
}

function indentOf(text: string): string {
  return /^\s*/.exec(text)?.[0] ?? "";
}

function pairedChanges(
  file: DiffFile,
  normalize: (text: string) => string = (t) => t,
): { added: DiffLine[]; removed: DiffLine[] } {
  const added: DiffLine[] = [];
  const removed: DiffLine[] = [];
  for (const hunk of file.hunks) {
    let i = 0;
    const lines = hunk.lines;
    while (i < lines.length) {
      if (lines[i]?.kind === "ctx") {
        i += 1;
        continue;
      }
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i]?.kind === "del") dels.push(lines[i++]!);
      while (i < lines.length && lines[i]?.kind === "add") adds.push(lines[i++]!);
      const max = Math.max(dels.length, adds.length);
      for (let k = 0; k < max; k++) {
        const del = dels[k];
        const add = adds[k];
        const same =
          del !== undefined &&
          add !== undefined &&
          indentOf(del.text) === indentOf(add.text) &&
          normalize(del.text).trimEnd() === normalize(add.text).trimEnd();
        if (same) continue;
        if (add !== undefined) added.push(add);
        if (del !== undefined) removed.push(del);
      }
    }
  }
  return { added, removed };
}

function parseVersion(raw: string): { major: number; minor: number; patch: number; pre: boolean } | null {
  const match = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(raw);
  if (!match) {
    const short = /(\d+)(?:\.(\d+))?/.exec(raw);
    if (!short) return null;
    return { major: Number(short[1]), minor: Number(short[2] ?? 0), patch: 0, pre: false };
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] !== undefined,
  };
}

export function classifyBump(from: string, to: string): BumpKind {
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (a === null || b === null) return "unknown";
  if (b.major !== a.major) return "major";
  if (b.minor !== a.minor) return a.major === 0 ? "major" : "minor";
  if (b.patch !== a.patch) return a.major === 0 && a.minor === 0 ? "major" : "patch";
  if (a.pre || b.pre) return "prerelease";
  return "unknown";
}

const DEPENDENCY_ENTRY = /^\s*"((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)"\s*:\s*"([~^<>=v\s]*\d[\w.+\-<>=|\s]*)"\s*,?\s*$/i;
const NON_DEPENDENCY_KEYS = new Set(["version", "node", "npm", "bun", "pnpm", "yarn"]);

function manifestBumps(file: DiffFile): DependencyBump[] {
  const removed = new Map<string, string>();
  for (const line of removedLines(file)) {
    const match = DEPENDENCY_ENTRY.exec(line.text);
    if (match?.[1] && match[2] && !NON_DEPENDENCY_KEYS.has(match[1])) {
      removed.set(match[1], match[2].trim());
    }
  }
  const bumps: DependencyBump[] = [];
  for (const line of addedLines(file)) {
    const match = DEPENDENCY_ENTRY.exec(line.text);
    if (!match?.[1] || !match[2] || NON_DEPENDENCY_KEYS.has(match[1])) continue;
    const previous = removed.get(match[1]);
    const next = match[2].trim();
    if (previous === undefined || previous === next) continue;
    bumps.push({
      ecosystem: "npm",
      source: "manifest",
      name: match[1],
      from: previous,
      to: next,
      kind: classifyBump(previous, next),
      file: file.path,
    });
  }
  return bumps;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface LockfileChanges {
  readonly bumps: DependencyBump[];
  readonly added: AddedPackage[];
  readonly findings: StaticFinding[];
}

function lockFinding(rule: RuleId, severity: FindingSeverity, file: DiffFile, line: number | null, evidence: string): StaticFinding {
  return { rule, slug: RULES[rule].slug, severity, file: file.path, line, evidence: truncateEvidence(evidence) };
}

/**
 * Lockfile changes resolved from `parseLockfile`. Anything the parser cannot attribute or pair,
 * and any tarball or integrity swap at an unchanged version, becomes a review finding so an
 * unrecognized change can never pass as clean.
 */
export function lockfileChanges(file: DiffFile, structural: LockfileParse | null = null): LockfileChanges {
  const bumps: DependencyBump[] = [];
  const added: AddedPackage[] = [];
  const findings: StaticFinding[] = [];
  if (file.status === "deleted") {
    findings.push(lockFinding("SC016", "review", file, null, `${basename(file.path)} deleted`));
    return { bumps, added, findings };
  }
  const parsed = structural ?? parseLockfile(file);
  if (structural === null && lockfileFormat(file.path) === "pnpm") {
    findings.push(lockFinding("SC018", "review", file, null, "pnpm-lock.yaml verification is not supported for auto-merge"));
  }
  if (parsed.unsupported) {
    findings.push(lockFinding("SC016", "review", file, null, `${basename(file.path)} is not a text lockfile the analyzer can read`));
    return { bumps, added, findings };
  }
  for (const line of parsed.unattributed) {
    findings.push(lockFinding("SC018", "review", file, line.newLine ?? line.oldLine, line.text));
  }
  for (const issue of parsed.ambiguous) {
    findings.push(lockFinding("SC018", "review", file, issue.line, `${issue.key}: ${issue.detail}`));
  }
  for (const issue of parsed.artifactChanged) {
    findings.push(lockFinding("SC017", "review", file, issue.line, `${issue.key}: ${issue.detail}`));
  }
  for (const url of parsed.urls) {
    const mismatch = registryUrlMismatch(url.url, url.name, url.version);
    if (mismatch !== null) findings.push(lockFinding("SC009", "deny", file, url.line, `${url.key}: ${mismatch}`));
  }
  for (const pkg of parsed.added) {
    if (pkg.version === null) {
      findings.push(lockFinding("SC018", "review", file, pkg.line, `${pkg.key}: added entry without a visible version`));
      continue;
    }
    added.push({ name: pkg.name, version: pkg.version, file: file.path });
  }
  for (const bump of parsed.bumps) {
    if (!NPM_PACKAGE_NAME.test(bump.name) || !EXACT_VERSION.test(bump.from) || !EXACT_VERSION.test(bump.to)) {
      findings.push(lockFinding("SC018", "review", file, bump.line, `${bump.key}: ${bump.from} -> ${bump.to}`));
      continue;
    }
    bumps.push({
      ecosystem: "npm",
      source: "lockfile",
      name: bump.name,
      from: bump.from,
      to: bump.to,
      kind: classifyBump(bump.from, bump.to),
      file: file.path,
      fromIntegrity: bump.fromIntegrity,
      integrity: bump.toIntegrity,
    });
  }
  return { bumps, added, findings };
}

export function lockfileBumps(file: DiffFile): DependencyBump[] {
  return lockfileChanges(file).bumps;
}

function splitUses(ref: string): { name: string; version: string | null } {
  const trimmed = ref.trim();
  if (trimmed.startsWith("./")) return { name: trimmed, version: null };
  if (trimmed.startsWith("docker://")) {
    const at = trimmed.lastIndexOf("@");
    if (at > "docker://".length) return { name: trimmed.slice(0, at), version: trimmed.slice(at + 1) };
    const colon = trimmed.lastIndexOf(":");
    const slash = trimmed.lastIndexOf("/");
    if (colon > "docker://".length && colon > slash) {
      return { name: trimmed.slice(0, colon), version: trimmed.slice(colon + 1) };
    }
    return { name: trimmed, version: null };
  }
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return { name: trimmed, version: null };
  return { name: trimmed.slice(0, at), version: trimmed.slice(at + 1) };
}

function trailingComment(text: string): string | null {
  const match = /#\s*(.+)$/.exec(text);
  return match?.[1]?.trim() ?? null;
}

function isProseLine(text: string): boolean {
  if (/^\s*#/.test(text)) return true;
  const match = LEADING_KEY.exec(text);
  const key = match?.[1];
  if (key === undefined || !PROSE_KEYS.has(key)) return false;
  const value = text.slice(match?.[0].length ?? 0);
  return !/[{}[\],?&*!]/.test(value);
}

const BLOCK_SCALAR_START = /^(\s*)(-\s+)?['"]?([A-Za-z0-9_-]+)['"]?\s*:\s*[|>][-+0-9]*\s*(?:#.*)?$/;

function scanBlockScalars(file: DiffFile): { prose: Set<DiffLine>; config: Map<DiffLine, string> } {
  const inside = new Set<DiffLine>();
  const config = new Map<DiffLine, string>();
  for (const hunk of file.hunks) {
    for (const side of ["old", "new"] as const) {
      let blockIndent: number | null = null;
      let blockKey: string | null = null;
      for (const line of hunk.lines) {
        if (side === "old" ? line.kind === "add" : line.kind === "del") continue;
        const indent = indentOf(line.text).length;
        if (blockIndent !== null) {
          if (line.text.trim() === "" || indent > blockIndent) {
            if (blockKey !== null && PROSE_KEYS.has(blockKey)) inside.add(line);
            else if (blockKey !== null) config.set(line, blockKey);
            continue;
          }
          blockIndent = null;
          blockKey = null;
        }
        const start = BLOCK_SCALAR_START.exec(line.text);
        if (start) {
          blockIndent = (start[1]?.length ?? 0) + (start[2]?.length ?? 0);
          blockKey = start[3] ?? null;
        }
      }
    }
  }
  return { prose: inside, config };
}

function usesRefs(text: string): string[] {
  if (isProseLine(text)) return [];
  const refs = [...text.matchAll(USES_KEY), ...stripYamlComment(text).matchAll(USES_KEY)].map((m) => m[1] ?? "");
  return [...new Set(refs.filter((r) => r.length > 0))];
}

function actionBumps(file: DiffFile): DependencyBump[] {
  const removed = new Map<string, { version: string; comment: string | null }>();
  for (const line of removedLines(file)) {
    for (const ref of usesRefs(line.text)) {
      const { name, version } = splitUses(ref);
      if (version !== null) removed.set(name, { version, comment: trailingComment(line.text) });
    }
  }
  const bumps: DependencyBump[] = [];
  for (const line of addedLines(file)) {
    for (const ref of usesRefs(line.text)) {
      const { name, version } = splitUses(ref);
      const previous = removed.get(name);
      if (version === null || previous === undefined || previous.version === version) continue;
      const fromLabel = previous.comment ?? previous.version;
      const toLabel = trailingComment(line.text) ?? version;
      bumps.push({
        ecosystem: "github-actions",
        source: "workflow",
        name,
        from: previous.version,
        to: version,
        kind: FULL_SHA.test(version) && previous.comment === null ? "ref" : classifyBump(fromLabel, toLabel),
        file: file.path,
        fromLabel,
        toLabel,
      });
    }
  }
  return bumps;
}

function structuralActionBumps(
  file: DiffFile,
  changedUses: readonly ChangedUsesRef[],
): { bumps: DependencyBump[]; unmappedPinChanges: string[] } {
  const removedComments = new Map<string, string>();
  for (const line of removedLines(file)) {
    const comment = trailingComment(line.text);
    if (comment === null) continue;
    for (const ref of usesRefs(line.text)) {
      const { name, version } = splitUses(ref);
      if (version !== null) removedComments.set(`${name}\0${version}`, comment);
    }
  }
  const addedComments = new Map<string, string>();
  for (const line of addedLines(file)) {
    const comment = trailingComment(line.text);
    if (comment === null) continue;
    for (const ref of usesRefs(line.text)) {
      const { name, version } = splitUses(ref);
      if (version !== null) addedComments.set(`${name}\0${version}`, comment);
    }
  }

  const bumps: DependencyBump[] = [];
  const unmappedPinChanges: string[] = [];
  for (const change of changedUses) {
    if (change.to.startsWith("./")) continue;
    const prev = splitUses(change.from);
    const next = splitUses(change.to);
    if (prev.name === next.name && prev.version !== null && next.version !== null && prev.version !== next.version) {
      const fromComment = removedComments.get(`${prev.name}\0${prev.version}`) ?? null;
      const toComment = addedComments.get(`${next.name}\0${next.version}`) ?? null;
      const fromLabel = fromComment ?? prev.version;
      const toLabel = toComment ?? next.version;
      bumps.push({
        ecosystem: "github-actions",
        source: "workflow",
        name: next.name,
        from: prev.version,
        to: next.version,
        kind: FULL_SHA.test(next.version) && fromComment === null ? "ref" : classifyBump(fromLabel, toLabel),
        file: file.path,
        fromLabel,
        toLabel,
      });
    } else if (next.version !== null && (FULL_SHA.test(next.version) || next.version.startsWith("sha256:"))) {
      unmappedPinChanges.push(`${change.where}: changed action pin ${change.from} -> ${change.to} has no verified provenance`);
    }
  }
  return { bumps, unmappedPinChanges };
}

function finding(
  rule: RuleId,
  severity: FindingSeverity,
  file: DiffFile,
  line: DiffLine | null,
  evidence: string,
): StaticFinding {
  return {
    rule,
    slug: RULES[rule].slug,
    severity,
    file: file.path,
    line: line?.newLine ?? line?.oldLine ?? null,
    evidence: truncateEvidence(evidence),
  };
}

const LIFECYCLE_NAMES_DEP = new Set([
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
]);
const LIFECYCLE_NAMES_GIT_DEP = new Set([...LIFECYCLE_NAMES_DEP, "preprepare", "prepare", "postprepare"]);
const LIFECYCLE_NAMES_REPO = new Set([...LIFECYCLE_NAMES_GIT_DEP, "prepublish"]);

type ManifestLifecycleMode = "repo" | "git-dependency" | "dependency";

function lineHooks(text: string, mode: ManifestLifecycleMode): { hooks: Set<string>; structural: boolean } {
  const names =
    mode === "repo" ? LIFECYCLE_NAMES_REPO : mode === "git-dependency" ? LIFECYCLE_NAMES_GIT_DEP : LIFECYCLE_NAMES_DEP;
  const pattern =
    mode === "repo" ? LIFECYCLE_KEYS_REPO : mode === "git-dependency" ? LIFECYCLE_KEYS_GIT_DEP : LIFECYCLE_KEYS_DEP;
  const trimmed = text.trim().replace(/,$/, "");
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        const scripts = (typeof record.scripts === "object" && record.scripts !== null ? record.scripts : {}) as Record<string, unknown>;
        const hooks = new Set<string>();
        for (const [key, value] of Object.entries(scripts)) {
          if (names.has(key) && typeof value === "string") hooks.add(`${key}=${value}`);
        }
        return { hooks, structural: true };
      }
    } catch {
    }
  }
  const hooks = new Set<string>();
  for (const hook of text.matchAll(pattern)) {
    // `"install": "^0.13.0"` is a dependency on the npm package named install, not a hook.
    if (hook[2] !== undefined && SEMVER_VALUE.test(hook[2])) continue;
    hooks.add(`${hook[1]}=${hook[2] ?? ""}`);
  }
  return { hooks, structural: false };
}

function packageNameFromDepManifest(path: string): string | null {
  const m = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(path);
  return m?.[1] ?? null;
}

function checkManifest(
  file: DiffFile,
  added: readonly DiffLine[],
  removed: readonly DiffLine[],
  verifiedRegistryManifest = false,
): StaticFinding[] {
  const scope = fileScope(file);
  const mode: ManifestLifecycleMode =
    scope === "repo" ? "repo" : verifiedRegistryManifest ? "dependency" : "git-dependency";
  const out: StaticFinding[] = [];
  const before = new Set<string>();
  for (const line of removed) {
    const parsed = lineHooks(line.text, mode);
    if (parsed.structural) for (const hook of parsed.hooks) before.add(hook);
  }
  for (const line of added) {
    const { hooks, structural } = lineHooks(line.text, mode);
    const fresh = structural ? [...hooks].filter((h) => !before.has(h)) : [...hooks];
    if (fresh.length > 0) out.push(finding("SC001", "deny", file, line, structural ? `new hook ${fresh.join(", ")}` : line.text));
  }
  return out;
}

function unexplainedManifestChanges(file: DiffFile, added: readonly DiffLine[], removed: readonly DiffLine[]): DiffLine[] {
  const removedNames = new Set(removed.map((l) => DEPENDENCY_ENTRY.exec(l.text)?.[1]).filter((n): n is string => n !== undefined));
  const out: DiffLine[] = [];
  for (const line of added) {
    if (STRUCTURAL_JSON.test(line.text)) continue;
    const name = DEPENDENCY_ENTRY.exec(line.text)?.[1];
    if (name === undefined || NON_DEPENDENCY_KEYS.has(name) || !removedNames.has(name)) out.push(line);
  }
  for (const line of removed) {
    if (STRUCTURAL_JSON.test(line.text)) continue;
    const name = DEPENDENCY_ENTRY.exec(line.text)?.[1];
    if (name === undefined || NON_DEPENDENCY_KEYS.has(name)) out.push(line);
  }
  void file;
  return out;
}

const STRUCTURAL_JSON = /^\s*[{}[\],]*\s*$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function satisfies(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
}

function checkLockfileLines(file: DiffFile, lines: readonly DiffLine[], policy: DeterministicPolicy): StaticFinding[] {
  const out: StaticFinding[] = [];
  for (const line of lines) {
    if (/"hasInstallScript"\s*:\s*true/.test(line.text) || /\brequiresBuild\s*:\s*true/.test(line.text)) {
      out.push(finding("SC002", "review", file, line, line.text));
    }
    const isSourceLine =
      basename(file.path) === "bun.lock" || /(?:"resolved"\s*:|^\s*resolved\s+"|^\s*resolution\s*:|\btarball\s*:)/.test(line.text);
    if (!isSourceLine) continue;
    const urls = [...line.text.matchAll(/((?:git\+)?(?:https?|ssh|git|file):\/\/[^\s"',}]+|github:[^\s"',}]+)/g)].map(
      (m) => m[1] ?? "",
    );
    for (const url of urls) {
      if (url.startsWith("http://")) {
        out.push(finding("SC009", "deny", file, line, `insecure source ${url}`));
        continue;
      }
      if (!url.startsWith("https://")) {
        out.push(finding("SC009", "review", file, line, `non-registry source ${url}`));
        continue;
      }
      let host = "";
      try {
        host = new URL(url).host;
      } catch {
        host = "";
      }
      if (!policy.allowedRegistryHosts.includes(host)) {
        out.push(finding("SC009", "review", file, line, `unlisted registry host ${host || url}`));
      }
    }
  }
  return out;
}

function checkSourceUrl(file: DiffFile, url: string, policy: DeterministicPolicy, label: string): StaticFinding | null {
  if (url.startsWith("http://")) return lockFinding("SC009", "deny", file, null, `${label}: insecure source ${url}`);
  if (!url.startsWith("https://")) return lockFinding("SC009", "review", file, null, `${label}: non-registry source ${url}`);
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    host = "";
  }
  if (!policy.allowedRegistryHosts.includes(host)) return lockFinding("SC009", "review", file, null, `${label}: unlisted registry host ${host || url}`);
  return null;
}

function structuralFinding(file: DiffFile, f: StructuralFinding): StaticFinding {
  return lockFinding(f.rule, f.severity, file, null, f.evidence);
}

function dirOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at === -1 ? "" : path.slice(0, at);
}

function joinPath(...parts: string[]): string {
  return parts.filter((p) => p !== "" && p !== ".").join("/");
}

function checkUnpinnedUsesLines(file: DiffFile, added: readonly DiffLine[], blocks: ReadonlySet<DiffLine>): StaticFinding[] {
  const out: StaticFinding[] = [];
  for (const line of added) {
    const text = line.text;
    if (blocks.has(line) || isProseLine(text)) continue;
    for (const ref of usesRefs(text)) {
      if (ref.startsWith("./")) continue;
      if (ref.startsWith("docker://")) {
        if (!DOCKER_DIGEST.test(ref)) out.push(finding("SC003", "deny", file, line, `${ref} has no sha256 digest`));
        continue;
      }
      if (/^[|>]/.test(ref)) {
        out.push(finding("SC003", "review", file, line, `${text} (block scalar uses value)`));
        continue;
      }
      const { version } = splitUses(ref);
      if (version === null || !FULL_SHA.test(version)) out.push(finding("SC003", "deny", file, line, text));
    }
  }
  return out;
}

function actionMetadataFindings(file: DiffFile, actionEvidence: readonly ActionEvidence[] | null | undefined): StaticFinding[] {
  const checks = (actionEvidence ?? [])
    .filter((e) => e.fetchedInRun === true && file.path.startsWith(`actions/${e.repo}/`))
    .flatMap((e) => e.metadataChecks ?? [])
    .filter((c) => c.path === file.path);
  if (checks.length === 0) {
    return [lockFinding("SC020", "review", file, null, `action metadata ${file.path} changed without a structural check of its complete blobs`)];
  }
  return checks.flatMap((c) => c.findings.map((f) => lockFinding(f.rule, f.severity, file, null, f.evidence)));
}

function checkWorkflow(file: DiffFile, added: readonly DiffLine[], removed: readonly DiffLine[]): StaticFinding[] {
  const out: StaticFinding[] = [];
  const scan = scanBlockScalars(file);
  const blocks = scan.prose;
  for (const line of [...added, ...removed]) {
    const key = scan.config.get(line);
    if (key === undefined) continue;
    const rule: RuleId | null =
      key === "uses"
        ? "SC003"
        : key === "on" || key === "pull_request_target" || key === "workflow_run"
          ? "SC005"
          : key === "permissions" || PERMISSION_SCOPE_SET.has(key)
            ? "SC004"
            : null;
    if (rule === null) continue;
    out.push(finding(rule, "review", file, line, `block scalar value under ${key} changed: ${line.text}`));
  }
  for (const line of added) {
    if (scan.config.has(line) || blocks.has(line) || isProseLine(line.text)) continue;
    const bareWrite = /^\s*['"]?write(?:-all)?['"]?\s*(?:[,}\]#]|$)/.test(line.text);
    const danglingScope = new RegExp(`(?:^\\s*(?:-\\s*)?|[{,]\\s*)['"]?(?:${PERMISSION_SCOPES}|permissions)['"]?\\s*:\\s*(?:#.*)?$`).test(line.text);
    const complexKey = /^\s*[?:](?:\s|$)/.test(line.text);
    let unplainScope = false;
    for (const m of [...line.text.matchAll(SCOPE_VALUE), ...stripYamlComment(line.text).matchAll(SCOPE_VALUE)]) {
      const value = (m[2] ?? "").trim().replace(/^['"]|['"]$/g, "");
      if (value !== "" && !value.startsWith("{") && !PLAIN_PERMISSION_VALUES.has(value)) unplainScope = true;
    }
    const nodeProperty = YAML_NODE_PROPERTY.test(line.text);
    if (bareWrite || (danglingScope && !/^\s*permissions\s*:\s*(?:#.*)?$/.test(line.text)) || complexKey || unplainScope || nodeProperty) {
      out.push(finding("SC004", "review", file, line, `unresolved permission or YAML node value: ${line.text}`));
    }
  }
  out.push(...checkUnpinnedUsesLines(file, added, blocks));
  for (const line of added) {
    const text = line.text;
    if (blocks.has(line) || isProseLine(text)) continue;
    const code = stripYamlComment(text);
    const forms = [code, text];
    if (forms.some((f) => PERMISSION_WRITE_ALL.test(f) || PERMISSION_WRITE.test(f))) {
      out.push(finding("SC004", "deny", file, line, text));
    }
    if (forms.some((f) => /\bpull_request_target\b/.test(f))) {
      out.push(finding("SC005", "deny", file, line, text));
    } else if (forms.some((f) => /\bworkflow_run\b/.test(f))) {
      out.push(finding("SC005", "review", file, line, text));
    }
  }
  for (const line of removed) {
    if (blocks.has(line) || isProseLine(line.text)) continue;
    if (PERMISSION_RESTRICTION.test(stripYamlComment(line.text))) {
      out.push(finding("SC004", "review", file, line, `removed: ${line.text}`));
    }
  }
  return out;
}

const JS_TS_FILE = /\.[cm]?[jt]sx?$/i;
const JSX_FILE = /\.[jt]sx$/i;
const PYTHON_FILE = /\.py$/i;
const SHELL_FILE = /\.(?:sh|bash|zsh)$/i;
const RUBY_FILE = /\.rb$/i;
const PERL_FILE = /\.pl$/i;
const DEPENDENCY_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function commentLanguageFor(path: string): CommentLanguage | null {
  if (JSX_FILE.test(path)) return "jsx";
  if (JS_TS_FILE.test(path)) return "js";
  if (PYTHON_FILE.test(path)) return "python";
  if (SHELL_FILE.test(path)) return "shell";
  if (RUBY_FILE.test(path)) return "ruby";
  if (PERL_FILE.test(path)) return "perl";
  return null;
}
const EMPTY_NEW_FUNCTION = /^(?:new\s+)?Function\s*\(\s*(?:""|''|``)\s*\)$/;
const MAX_SIGNATURE_CHARS = 4096;
const MAX_MATCHES_PER_LINE = 256;
const JS_UNARY_KEYWORDS = new Set(["new", "typeof", "void", "delete", "await", "yield"]);
const TS_TRANSPILER = new Bun.Transpiler({
  loader: "ts",
  tsconfig: { compilerOptions: { importsNotUsedAsValues: "preserve" } },
});

export type CodeScopeKind = "executable" | "unverified-test" | "verified-declaration" | "verified-data";

function normalizeRelPath(baseDir: string, specifier: string): string {
  const raw = specifier.startsWith("/") ? specifier.slice(1) : baseDir === "" ? specifier : `${baseDir}/${specifier}`;
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

const RUNTIME_REF_PATTERNS: readonly RegExp[] = [
  /\brequire(?:\.resolve)?\s*\(\s*['"`]([^'"`\n]+)['"`]\s*\)/g,
  /\bimport\s*\(\s*['"`]([^'"`\n]+)['"`]\s*\)/g,
];

const STATEMENT_REF_PATTERNS: ReadonlyArray<readonly [keyword: string, pattern: RegExp]> = [
  ["import", /import\s+(?!type\b)(?:[^'"`\n]+?\s+from\s+)?['"`]([^'"`\n]+)['"`]/y],
  ["export", /export\s+(?!type\b)[^'"`\n]+?\s+from\s+['"`]([^'"`\n]+)['"`]/y],
];

/** Same matches as prefixing `pattern` with `(?:^|[;\n])\s*`, which rescans a run of blank lines once per line. */
function statementSpecifiers(text: string, keyword: string, pattern: RegExp): string[] {
  const out: string[] = [];
  let from = 0;
  for (let at = text.indexOf(keyword); at !== -1; at = text.indexOf(keyword, from)) {
    from = at + keyword.length;
    let start = at;
    let newline = false;
    while (start > 0 && !newline && /\s/.test(text[start - 1]!)) newline = /[\n\r\u2028\u2029]/.test(text[--start]!);
    if (!newline && start > 0 && text[start - 1] !== ";") continue;
    pattern.lastIndex = at;
    const m = pattern.exec(text);
    if (m === null) continue;
    from = pattern.lastIndex;
    out.push(m[1]!);
  }
  return out;
}

const MANIFEST_TYPE_ONLY_LINE = /^\s*"(?:types|typings|typesVersions)"\s*:/;
const MANIFEST_STRING_PATH = /"(\.{1,2}\/[^"\\]+|[^"\\]+\.(?:[cm]?[jt]sx?|map|d\.[cm]?ts|json|snap|ya?ml))"/g;

/**
 * Find every diff file path that is referenced at runtime by another file in the diff (via
 * CommonJS `require`, ESM `import`/`export ... from`, dynamic `import()`, or non-type manifest
 * entrypoints). Runtime-referenced files stay in full executable scope regardless of extension.
 */
export function collectRuntimeReferences(files: readonly DiffFile[]): Set<string> {
  const knownPaths = new Set(files.map((f) => f.path));
  const refs = new Set<string>();

  const recordCandidate = (baseDir: string, rawSpec: string) => {
    const spec = rawSpec.split(/[?#]/, 1)[0] ?? rawSpec;
    if (spec === "") return;
    const base = normalizeRelPath(baseDir, spec);
    const candidates = [
      base,
      `${base}.js`,
      `${base}.cjs`,
      `${base}.mjs`,
      `${base}.ts`,
      `${base}.cts`,
      `${base}.mts`,
      `${base}.json`,
      `${base}/index.js`,
      `${base}/index.cjs`,
      `${base}/index.mjs`,
    ];
    for (const candidate of candidates) {
      if (knownPaths.has(candidate)) refs.add(candidate);
    }
  };

  for (const file of files) {
    if (file.status === "deleted" || file.binary) continue;
    const baseDir = dirOf(file.path);
    const kind = classifyPath(file.path, fileScope(file));
    if (kind === "manifest") {
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.kind === "del") continue;
          if (MANIFEST_TYPE_ONLY_LINE.test(line.text)) continue;
          for (const m of line.text.matchAll(MANIFEST_STRING_PATH)) {
            if (m[1]) recordCandidate(baseDir, m[1]);
          }
        }
      }
      continue;
    }
    if (kind !== "source" && kind !== "other") continue;
    const rawText = file.hunks
      .flatMap((h) => h.lines.filter((l) => l.kind !== "del").map((l) => l.text))
      .join("\n");
    const stripped = JS_TS_FILE.test(file.path) ? stripJsComments(rawText) : null;
    const scanTexts = stripped?.ok && stripped.text !== rawText ? [stripped.text, rawText] : [rawText];
    for (const text of scanTexts) {
      const specs = [
        ...RUNTIME_REF_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[1]!)),
        ...STATEMENT_REF_PATTERNS.flatMap(([keyword, pattern]) => statementSpecifiers(text, keyword, pattern)),
      ];
      for (const spec of specs) {
        if (spec.startsWith("./") || spec.startsWith("../") || spec.includes("/")) recordCandidate(baseDir, spec);
      }
    }
  }
  return refs;
}

function wholeAfterText(file: DiffFile, blobs?: BlobSource | null): string | null {
  if (file.incomplete || file.binary || file.status === "deleted") return null;
  if (blobs && fileScope(file) === "repo" && file.newBlob !== null) {
    const snap = loadSnapshot(file, blobs);
    if (snap.ok && snap.after !== null) return snap.after;
  }
  const hunk = file.hunks.length === 1 ? file.hunks[0] : undefined;
  if (
    file.status === "added" &&
    hunk !== undefined &&
    hunk.oldStart === 0 &&
    hunk.oldLines === 0 &&
    hunk.newStart <= 1 &&
    hunk.lines.every((l) => l.kind === "add")
  ) {
    return hunk.lines.map((l) => l.text).join("\n");
  }
  return null;
}

function wholeBeforeAfterText(file: DiffFile, blobs?: BlobSource | null): { before: string | null; after: string | null } | null {
  if (file.incomplete || file.binary) return null;
  if (blobs && fileScope(file) === "repo" && file.oldBlob !== null && file.newBlob !== null) {
    const snap = loadSnapshot(file, blobs);
    if (snap.ok) return { before: snap.before, after: snap.after };
  }
  const hunk = file.hunks.length === 1 ? file.hunks[0] : undefined;
  if (
    file.status === "added" &&
    hunk !== undefined &&
    hunk.oldStart === 0 &&
    hunk.oldLines === 0 &&
    hunk.newStart <= 1 &&
    hunk.lines.every((l) => l.kind === "add")
  ) {
    return {
      before: null,
      after: hunk.lines.map((l) => l.text).join("\n"),
    };
  }
  return null;
}

interface TopDtsToken {
  readonly kind: "word" | "str" | "brace" | "paren" | "bracket" | "semi" | "op";
  readonly text: string;
  readonly rawEmpty?: boolean;
  readonly precededByNewline: boolean;
}

const DTS_STATEMENT_STARTERS = new Set([
  "declare",
  "export",
  "interface",
  "type",
  "import",
  "const",
  "let",
  "var",
  "function",
  "class",
  "abstract",
  "enum",
  "namespace",
  "module",
  "async",
  "return",
  "throw",
  "if",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "with",
  "debugger",
]);
const DTS_TYPE_CONTINUATION_OPS = new Set(["=", "|", "&", "?", ":", ",", "<", "=>", ".", "+", "-"]);
const DTS_TYPE_CONTINUATION_WORDS = new Set([
  "extends",
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "unique",
  "in",
  "is",
  "asserts",
  "new",
  "abstract",
  "as",
]);
const DTS_AMBIENT_BLOCK_KINDS = new Set(["global", "module", "namespace", "class", "interface", "enum"]);
const DTS_AMBIENT_VALUE_KINDS = new Set(["const", "let", "var", "function", "type"]);

function tokenizeTopLevelDts(code: string): TopDtsToken[] | null {
  const tokens: TopDtsToken[] = [];
  const len = code.length;
  let i = 0;
  let precededByNewline = true;

  const scanString = (quote: string): boolean => {
    i += 1;
    while (i < len) {
      const ch = code[i]!;
      if (ch === "\\") {
        if (i + 1 >= len) return false;
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  };

  const scanTemplate = (): boolean => {
    i += 1;
    while (i < len) {
      const ch = code[i]!;
      if (ch === "\\") {
        if (i + 1 >= len) return false;
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        return true;
      }
      if (ch === "$" && code[i + 1] === "{") {
        i += 2;
        if (!scanBalanced("{", "}")) return false;
        continue;
      }
      i += 1;
    }
    return false;
  };

  const scanBalanced = (open: string, close: string): boolean => {
    let depth = 1;
    while (i < len && depth > 0) {
      const ch = code[i]!;
      if (ch === "'" || ch === '"') {
        if (!scanString(ch)) return false;
        continue;
      }
      if (ch === "`") {
        if (!scanTemplate()) return false;
        continue;
      }
      if (ch === open) depth += 1;
      else if (ch === close) depth -= 1;
      i += 1;
    }
    return depth === 0;
  };

  while (i < len) {
    const ch = code[i]!;
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      precededByNewline = true;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v" || ch === "\uFEFF") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i;
      if (!scanString(ch)) return null;
      tokens.push({ kind: "str", text: code.slice(start, i), precededByNewline });
      precededByNewline = false;
      continue;
    }
    if (ch === "`") {
      const start = i;
      if (!scanTemplate()) return null;
      tokens.push({ kind: "str", text: code.slice(start, i), precededByNewline });
      precededByNewline = false;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      const close = ch === "{" ? "}" : ch === "(" ? ")" : "]";
      const kind = ch === "{" ? "brace" : ch === "(" ? "paren" : "bracket";
      const bodyStart = i + 1;
      i += 1;
      if (!scanBalanced(ch, close)) return null;
      const bodyEnd = i - 1;
      tokens.push({
        kind,
        text: ch,
        ...(kind === "brace" ? { rawEmpty: code.slice(bodyStart, bodyEnd).trim() === "" } : {}),
        precededByNewline,
      });
      precededByNewline = false;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      return null;
    }
    if (ch === ";") {
      tokens.push({ kind: "semi", text: ";", precededByNewline });
      precededByNewline = false;
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i]!)) i += 1;
      tokens.push({ kind: "word", text: code.slice(start, i), precededByNewline });
      precededByNewline = false;
      continue;
    }
    if (ch === "=" && code[i + 1] === ">") {
      tokens.push({ kind: "op", text: "=>", precededByNewline });
      precededByNewline = false;
      i += 2;
      continue;
    }
    tokens.push({ kind: "op", text: ch, precededByNewline });
    precededByNewline = false;
    i += 1;
  }

  return tokens;
}

function isDeclarationOnlySyntax(strippedCode: string): boolean {
  const tokens = tokenizeTopLevelDts(strippedCode);
  if (tokens === null) return false;

  let pos = 0;
  const len = tokens.length;

  const prevIsContinuation = (index: number): boolean => {
    const prev = tokens[index - 1];
    if (prev === undefined) return false;
    if (prev.kind === "op") return DTS_TYPE_CONTINUATION_OPS.has(prev.text);
    if (prev.kind === "word") return DTS_TYPE_CONTINUATION_WORDS.has(prev.text);
    return false;
  };

  const isAsiBoundary = (index: number, angleDepth: number): boolean => {
    if (angleDepth > 0) return false;
    const tok = tokens[index];
    if (tok === undefined || !tok.precededByNewline) return false;
    if (tok.kind !== "word" || !DTS_STATEMENT_STARTERS.has(tok.text)) return false;
    if (tok.text === "import" && tokens[index + 1]?.kind === "paren") return false;
    return !prevIsContinuation(index);
  };

  const consumeUntilBoundary = () => {
    let angleDepth = 0;
    while (pos < len) {
      const tok = tokens[pos]!;
      if (tok.kind === "semi") {
        pos += 1;
        return;
      }
      if (isAsiBoundary(pos, angleDepth)) return;
      if (tok.kind === "op" && tok.text === "<") angleDepth += 1;
      else if (tok.kind === "op" && tok.text === ">" && angleDepth > 0) angleDepth -= 1;
      pos += 1;
    }
  };

  const consumeBlockDeclaration = (): boolean => {
    let angleDepth = 0;
    while (pos < len) {
      const tok = tokens[pos]!;
      if (tok.kind === "brace" && angleDepth === 0) {
        pos += 1;
        return true;
      }
      if (tok.kind === "semi") {
        pos += 1;
        return true;
      }
      if (isAsiBoundary(pos, angleDepth)) return false;
      if (tok.kind === "op" && tok.text === "<") angleDepth += 1;
      else if (tok.kind === "op" && tok.text === ">" && angleDepth > 0) angleDepth -= 1;
      pos += 1;
    }
    return false;
  };

  const consumeAmbientFunctionSignature = (): boolean => {
    if (tokens[pos]?.text === "*") return false;
    if (tokens[pos]?.kind === "word") pos += 1;
    if (tokens[pos]?.text === "<") {
      let depth = 0;
      do {
        const tok = tokens[pos++]!;
        if (tok.text === "<") depth += 1;
        else if (tok.text === ">") depth -= 1;
      } while (pos < len && depth > 0);
      if (depth !== 0) return false;
    }
    if (tokens[pos]?.kind !== "paren") return false;
    pos += 1;
    if (tokens[pos]?.text !== ":") {
      return pos === len || tokens[pos]?.kind === "semi" || isAsiBoundary(pos, 0);
    }

    pos += 1;
    const start = pos;
    let depth = 0;
    while (pos < len) {
      const tok = tokens[pos]!;
      if (tok.kind === "semi" || isAsiBoundary(pos, depth)) break;
      if (tok.kind === "brace" && depth === 0 && !prevIsContinuation(pos)) return false;
      if (tok.kind === "word" && tok.text === "import" && !prevIsContinuation(pos)) return false;
      if (tok.text === "<") depth += 1;
      else if (tok.text === ">") depth -= 1;
      if (depth < 0) return false;
      pos += 1;
    }
    return pos > start && depth === 0;
  };

  const consumeOptionalImportAttributes = () => {
    const kw = tokens[pos];
    if (kw?.kind === "word" && (kw.text === "with" || kw.text === "assert") && tokens[pos + 1]?.kind === "brace") {
      pos += 2;
    }
  };

  const consumeDeclareBody = (): boolean => {
    const first = tokens[pos];
    if (first === undefined || first.kind !== "word") return false;
    if (first.text === "abstract" && tokens[pos + 1]?.kind === "word" && tokens[pos + 1]?.text === "class") {
      pos += 2;
      return consumeBlockDeclaration();
    }
    if (first.text === "const" && tokens[pos + 1]?.kind === "word" && tokens[pos + 1]?.text === "enum") {
      pos += 2;
      return consumeBlockDeclaration();
    }
    if (first.text === "module" && tokens[pos + 1]?.kind === "str") {
      pos += 2;
      if (tokens[pos]?.kind === "brace") {
        pos += 1;
        return true;
      }
      if (tokens[pos]?.kind === "semi") {
        pos += 1;
        return true;
      }
      return pos >= len || tokens[pos]!.precededByNewline;
    }
    if (DTS_AMBIENT_BLOCK_KINDS.has(first.text)) {
      pos += 1;
      return consumeBlockDeclaration();
    }
    if (DTS_AMBIENT_VALUE_KINDS.has(first.text)) {
      pos += 1;
      consumeUntilBoundary();
      return true;
    }
    return false;
  };

  while (pos < len) {
    while (pos < len && tokens[pos]!.kind === "semi") pos += 1;
    if (pos >= len) return true;

    const tok = tokens[pos]!;
    if (tok.kind !== "word") return false;

    if (tok.text === "declare") {
      pos += 1;
      if (!consumeDeclareBody()) return false;
      continue;
    }

    if (tok.text === "interface") {
      pos += 1;
      if (!consumeBlockDeclaration()) return false;
      continue;
    }

    if (tok.text === "type") {
      if (tokens[pos + 1]?.kind !== "word") return false;
      pos += 2;
      consumeUntilBoundary();
      continue;
    }

    if (tok.text === "import") {
      if (tokens[pos + 1]?.kind !== "word" || tokens[pos + 1]?.text !== "type") return false;
      const clause = tokens[pos + 2];
      if (clause === undefined) return false;
      if (clause.kind === "word" && clause.text === "from") return false;
      if (clause.kind !== "brace" && !(clause.kind === "op" && clause.text === "*") && clause.kind !== "word") return false;
      pos += 2;
      let sawFrom = false;
      while (pos < len) {
        const t = tokens[pos]!;
        if (t.kind === "word" && t.text === "from") {
          if (tokens[pos + 1]?.kind !== "str") return false;
          pos += 2;
          consumeOptionalImportAttributes();
          sawFrom = true;
          break;
        }
        if (t.kind === "semi" || (t.kind === "op" && t.text === "=")) return false;
        pos += 1;
      }
      if (!sawFrom) return false;
      continue;
    }

    if (tok.text === "export") {
      const next = tokens[pos + 1];
      if (next === undefined) return false;
      if (next.kind === "word" && next.text === "declare") {
        pos += 2;
        if (!consumeDeclareBody()) return false;
        continue;
      }
      if (next.kind === "word" && next.text === "interface") {
        pos += 2;
        if (!consumeBlockDeclaration()) return false;
        continue;
      }
      if (next.kind === "word" && next.text === "default" && tokens[pos + 2]?.kind === "word" && tokens[pos + 2]?.text === "interface") {
        pos += 3;
        if (!consumeBlockDeclaration()) return false;
        continue;
      }
      if (next.kind === "word" && next.text === "default" && tokens[pos + 2]?.kind === "word" && tokens[pos + 2]?.text === "function") {
        pos += 3;
        if (!consumeAmbientFunctionSignature()) return false;
        continue;
      }
      if (next.kind === "word" && next.text === "type") {
        const afterType = tokens[pos + 2];
        if (afterType === undefined) return false;
        if (afterType.kind === "brace") {
          pos += 3;
          if (tokens[pos]?.kind === "word" && tokens[pos]?.text === "from") {
            if (tokens[pos + 1]?.kind !== "str") return false;
            pos += 2;
            consumeOptionalImportAttributes();
          }
          continue;
        }
        if (afterType.kind === "op" && afterType.text === "*") {
          pos += 3;
          if (tokens[pos]?.kind === "word" && tokens[pos]?.text === "as") {
            if (tokens[pos + 1]?.kind !== "word") return false;
            pos += 2;
          }
          if (tokens[pos]?.kind !== "word" || tokens[pos]?.text !== "from" || tokens[pos + 1]?.kind !== "str") return false;
          pos += 2;
          consumeOptionalImportAttributes();
          continue;
        }
        if (afterType.kind === "word") {
          pos += 3;
          consumeUntilBoundary();
          continue;
        }
        return false;
      }
      if (next.kind === "brace" && next.rawEmpty === true) {
        if (tokens[pos + 2]?.kind === "word" && tokens[pos + 2]?.text === "from") return false;
        pos += 2;
        continue;
      }
      if (
        next.kind === "word" &&
        next.text === "as" &&
        tokens[pos + 2]?.kind === "word" &&
        tokens[pos + 2]?.text === "namespace" &&
        tokens[pos + 3]?.kind === "word"
      ) {
        pos += 4;
        continue;
      }
      return false;
    }

    return false;
  }

  return true;
}

export function isPureTypeDeclaration(text: string): boolean {
  try {
    const emitted = TS_TRANSPILER.transformSync(text);
    const trimmed = emitted.trim();
    if (trimmed !== "" && trimmed !== "export {};") {
      // Bun.Transpiler preserves `/*! ... */` legal license comments in its output; strip comments
      // before checking for zero runtime emit so pure `.d.ts` files with license headers still verify.
      const stripped = stripJsComments(emitted);
      if (!stripped.ok) return false;
      const codeOnly = stripped.text.trim();
      if (codeOnly !== "" && codeOnly !== "export {};") return false;
    }
    const origStripped = stripJsComments(text);
    if (!origStripped.ok) return false;
    return isDeclarationOnlySyntax(origStripped.text);
  } catch {
    return false;
  }
}

export function verifiedActionPairsForBumps(bumps: readonly DependencyBump[]): Set<string> {
  const byRepo = new Map<string, Set<string>>();
  for (const b of bumps) {
    if (b.ecosystem !== "github-actions") continue;
    const repo = parseActionRepo(b.name);
    if (repo === null || !FULL_SHA.test(b.from) || !FULL_SHA.test(b.to)) continue;
    const pairs = byRepo.get(repo) ?? new Set<string>();
    pairs.add(`${b.from}..${b.to}`);
    byRepo.set(repo, pairs);
  }
  const unique = new Set<string>();
  for (const [repo, pairs] of byRepo) {
    if (pairs.size === 1) {
      const [pair] = pairs;
      unique.add(`${repo}\0${pair}`);
    }
  }
  return unique;
}

export function collectVerifiedDataBlobs(
  evidence?: readonly PackageEvidence[] | null,
  actionEvidence?: readonly ActionEvidence[] | null,
  verifiedActionPairs?: ReadonlySet<string> | null,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const item of evidence ?? []) {
    for (const [path, blob] of Object.entries(item.verifiedDataBlobs ?? {})) {
      if (path.startsWith(`node_modules/${item.name}/`) && FULL_SHA.test(blob)) out.set(path, blob);
    }
  }
  for (const item of actionEvidence ?? []) {
    if (
      !item.diffIncluded ||
      item.reachableFrom === "" ||
      parseActionRepo(item.repo) !== item.repo ||
      !FULL_SHA.test(item.from) ||
      !FULL_SHA.test(item.to)
    ) {
      continue;
    }
    if (
      item.fetchedInRun !== true &&
      verifiedActionPairs !== undefined &&
      verifiedActionPairs !== null &&
      !verifiedActionPairs.has(`${item.repo}\0${item.from}..${item.to}`)
    ) {
      continue;
    }
    for (const [path, blob] of Object.entries(item.verifiedDataBlobs ?? {})) {
      if (path.startsWith(`actions/${item.repo}/`) && /\.map$/i.test(path) && FULL_SHA.test(blob)) out.set(path, blob);
    }
  }
  return out;
}

/**
 * Decide whether a non-manifest/lockfile/workflow/docs file can be excluded as provably inert
 * data (valid Source Map v3 `.map`, verified from a complete blob or integrity-verified
 * upstream evidence), lowered to review for SC006/SC007 matches as a declaration-only
 * `.d.[cm]?ts` file, checked with an unverified-reachability review floor (shipped dependency
 * test), or kept in full executable scope. Runtime data such as `.json` configs stays in scope
 * when reachability is unknown.
 */
export function classifyCodeFile(
  file: DiffFile,
  runtimeRefs: ReadonlySet<string>,
  blobs?: BlobSource | null,
  verifiedDataBlobs?: ReadonlyMap<string, string> | null,
): CodeScopeKind {
  const scope = fileScope(file);
  if (runtimeRefs.has(file.path)) return "executable";

  const verifiedBlobMatch =
    scope === "dependency" &&
    !file.incomplete &&
    !file.binary &&
    file.status !== "deleted" &&
    file.newBlob !== null &&
    FULL_SHA.test(file.newBlob) &&
    verifiedDataBlobs?.get(file.path) === file.newBlob;

  if (/\.map$/i.test(file.path)) {
    if (verifiedBlobMatch) return "verified-data";
    const text = wholeAfterText(file, blobs);
    return text !== null && isValidSourceMap(text) ? "verified-data" : "executable";
  }

  if (/\.d\.[cm]?ts$/i.test(file.path)) {
    if (verifiedBlobMatch) return "verified-declaration";
    const text = wholeAfterText(file, blobs);
    return text !== null && isPureTypeDeclaration(text) ? "verified-declaration" : "executable";
  }

  if (scope === "dependency" && DEPENDENCY_TEST_FILE.test(file.path)) {
    return "unverified-test";
  }

  return "executable";
}

function isSafeMidJsdocLine(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return true;
  if (!trimmed.startsWith("*")) return false;
  if (trimmed === "*" || trimmed === "*/") return true;
  if (trimmed.includes("*/")) return false;
  if (!/^\*\s+/.test(trimmed)) return false;
  const body = trimmed.replace(/^\*\s+/, "");
  if (body.startsWith("@")) return true;
  const twoWords = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(body);
  return twoWords?.[1] !== undefined && !JS_UNARY_KEYWORDS.has(twoWords[1]);
}

function isSafeMidJsdocHunk(sideLines: readonly DiffLine[]): boolean {
  const nonEmpty = sideLines.filter((l) => l.text.trim() !== "");
  if (nonEmpty.length === 0) return false;
  if (!nonEmpty.some((l) => l.kind === "ctx")) return false;
  return nonEmpty.every((line) => isSafeMidJsdocLine(line.text));
}

function leadingMidJsdocEndIndex(sideLines: readonly DiffLine[]): number {
  let hasCtx = false;
  for (let i = 0; i < sideLines.length; i++) {
    const line = sideLines[i]!;
    const trimmed = line.text.trim();
    if (trimmed === "") continue;
    if (line.kind === "ctx") hasCtx = true;
    if (trimmed === "*/") {
      return hasCtx && line.kind === "ctx" ? i : -1;
    }
    if (!isSafeMidJsdocLine(line.text)) return -1;
  }
  return -1;
}

function hasUnbalancedBlockCommentDelimiter(text: string, lang: CommentLanguage): boolean {
  if (!text.includes("/*") && !text.includes("*/")) return false;
  if (stripComments(text, lang).ok) return false;
  let depth = 0;
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === "/" && text[i + 1] === "*") {
      depth += 1;
      i += 1;
    } else if (text[i] === "*" && text[i + 1] === "/") {
      if (depth === 0) return true;
      depth -= 1;
      i += 1;
    }
  }
  return depth !== 0;
}

function hasUnbalancedMultilineDelimiter(text: string, lang: CommentLanguage): boolean {
  if (lang === "js" || lang === "jsx") {
    if (hasUnbalancedBlockCommentDelimiter(text, lang)) return true;
    if (text.includes("`") || text.includes("${")) {
      const res = stripComments(text, lang);
      if (!res.ok && (res.reason === "unterminated template literal" || res.reason === "unterminated template expression")) {
        return true;
      }
    }
    return false;
  }
  if (lang === "python") {
    if (text.includes('"""') || text.includes("'''")) {
      const res = stripComments(text, lang);
      if (!res.ok && res.reason === "unterminated triple-quoted string") return true;
    }
    return false;
  }
  if (lang === "shell") {
    if (text.includes("'") || text.includes('"') || text.includes("<<")) {
      return !stripComments(text, lang).ok;
    }
    return false;
  }
  return false;
}

function touchesMultilineDelimiter(text: string, lang: CommentLanguage): boolean {
  if (lang === "js" || lang === "jsx") {
    return hasUnbalancedBlockCommentDelimiter(text, lang) || text.includes("`") || text.includes("${");
  }
  if (lang === "python") {
    return text.includes('"""') || text.includes("'''");
  }
  if (lang === "shell") {
    return text.includes("'") || text.includes('"') || text.includes("<<");
  }
  return false;
}

function leadingContextBlockCommentEndIndex(sideLines: readonly DiffLine[]): number {
  for (let i = 0; i < sideLines.length; i++) {
    const line = sideLines[i]!;
    if (line.kind !== "ctx") return -1;
    if (line.text.includes("/*")) return -1;
    if (line.text.trim() === "*/") return i;
  }
  return -1;
}

interface StrippedSide {
  readonly lines: Map<DiffLine, string>;
  readonly error: string | null;
  readonly fellBack: boolean;
}

function stripCommentsOnSide(
  lines: readonly DiffLine[],
  side: "add" | "del",
  path: string,
  wholeStrippedLines: readonly string[] | null,
  wholeError: string | null,
): StrippedSide {
  const out = new Map<DiffLine, string>();
  const lang = commentLanguageFor(path);
  const isJs = lang === "js" || lang === "jsx";
  const sideLines = lines.filter((l) => l.kind === "ctx" || l.kind === side);

  if (!sideLines.some((l) => l.kind === side)) {
    return { lines: out, error: null, fellBack: false };
  }

  if (lang === null) {
    for (const line of sideLines) {
      if (line.kind === side) out.set(line, line.text.replace(SOURCE_MAP_DATA, ""));
    }
    return { lines: out, error: null, fellBack: false };
  }

  if (wholeError !== null) {
    for (const line of sideLines) {
      if (line.kind === side) out.set(line, side === "add" ? line.text.replace(SOURCE_MAP_DATA, "") : "");
    }
    return { lines: out, error: wholeError, fellBack: false };
  }

  if (wholeStrippedLines !== null) {
    for (const line of sideLines) {
      if (line.kind !== side) continue;
      const lineNo = side === "add" ? line.newLine : line.oldLine;
      const stripped = lineNo !== null && lineNo >= 1 && lineNo <= wholeStrippedLines.length
        ? wholeStrippedLines[lineNo - 1]!
        : line.text;
      out.set(line, stripped.replace(SOURCE_MAP_DATA, ""));
    }
    return { lines: out, error: null, fellBack: false };
  }

  if (isJs && isSafeMidJsdocHunk(sideLines)) {
    for (const line of sideLines) {
      if (line.kind === side) out.set(line, "");
    }
    return { lines: out, error: null, fellBack: false };
  }

  let startIdx = 0;
  if (isJs) {
    const jsdocEnd = leadingMidJsdocEndIndex(sideLines);
    const endIdx = jsdocEnd >= 0 ? jsdocEnd : leadingContextBlockCommentEndIndex(sideLines);
    if (endIdx >= 0) {
      for (let i = 0; i <= endIdx; i++) {
        const line = sideLines[i]!;
        if (line.kind === side) out.set(line, "");
      }
      startIdx = endIdx + 1;
    }
  }

  const remaining = sideLines.slice(startIdx);
  if (remaining.length === 0) {
    return { lines: out, error: null, fellBack: false };
  }

  const joined = remaining.map((l) => l.text).join("\n");
  let tokenized = stripComments(joined, lang);
  let activeSlice = remaining;
  if (isJs && !tokenized.ok && tokenized.reason === "unterminated block comment") {
    let lastChanged = -1;
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (remaining[i]?.kind === side) {
        lastChanged = i;
        break;
      }
    }
    if (lastChanged >= 0 && lastChanged < remaining.length - 1) {
      const trimmed = remaining.slice(0, lastChanged + 1);
      const retry = stripComments(trimmed.map((l) => l.text).join("\n"), lang);
      if (retry.ok) {
        tokenized = retry;
        activeSlice = trimmed;
      }
    }
  }

  if (!tokenized.ok) {
    for (const line of remaining) {
      if (line.kind === side) out.set(line, line.text.replace(SOURCE_MAP_DATA, ""));
    }
    return { lines: out, error: null, fellBack: true };
  }

  const strippedLines = tokenized.text.split("\n");
  for (let idx = 0; idx < activeSlice.length; idx++) {
    const line = activeSlice[idx]!;
    if (line.kind === side) {
      out.set(line, (strippedLines[idx] ?? line.text).replace(SOURCE_MAP_DATA, ""));
    }
  }
  return { lines: out, error: null, fellBack: false };
}

function isImportMatch(matchText: string): boolean {
  return /^(?:from\s+|require\s*\(|import\s*\()/.test(matchText);
}

function findStatementStart(text: string, index: number): number {
  const floor = Math.max(0, index - MAX_SIGNATURE_CHARS);
  let quote: string | null = null;
  let lastSemi = floor;
  for (let i = floor; i < index; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === ";") lastSemi = i + 1;
  }
  return lastSemi;
}

function findMatchingParenEnd(text: string, openPos: number, limit: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openPos; i < limit; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function matchSignature(text: string, index: number, matchText: string): string | null {
  if (isImportMatch(matchText)) {
    const stmtStart = findStatementStart(text, index);
    const limit = Math.min(text.length, stmtStart + MAX_SIGNATURE_CHARS);
    const openParen = matchText.indexOf("(");
    let end: number;
    if (openParen !== -1) {
      end = findMatchingParenEnd(text, index + openParen, limit);
      if (end === -1) return null;
      while (end < limit && /\s/.test(text[end]!)) end += 1;
      if (end < limit && text[end] === ".") {
        end += 1;
        while (end < limit && /[A-Za-z0-9_$]/.test(text[end]!)) end += 1;
        while (end < limit && /\s/.test(text[end]!)) end += 1;
        if (end < limit && text[end] === "(") {
          const chainedEnd = findMatchingParenEnd(text, end, limit);
          if (chainedEnd === -1) return null;
          end = chainedEnd;
        }
      }
    } else {
      end = index + matchText.length;
      if (end > limit) return null;
      while (end < limit && text[end] === " ") end += 1;
      if (end < limit && text[end] === ";") end += 1;
    }
    return text.slice(stmtStart, end).replace(/\s+/g, " ").trim();
  }

  const limit = Math.min(text.length, index + MAX_SIGNATURE_CHARS);
  const openParen = matchText.indexOf("(");
  if (openParen === -1) {
    if (text.length > limit) return null;
    return text.slice(index).replace(/\s+/g, " ").trim();
  }
  const end = findMatchingParenEnd(text, index + openParen, limit);
  if (end === -1) return null;
  return text.slice(index, end).replace(/\s+/g, " ").trim();
}

function collectExactSignatures(lines: readonly string[], pattern: RegExp): Map<string, number> {
  const exact = new Map<string, number>();
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (const text of lines) {
    if (text.search(pattern) === -1) continue;
    let seen = 0;
    for (const m of text.matchAll(global)) {
      if (++seen > MAX_MATCHES_PER_LINE) break;
      const sig = matchSignature(text, m.index ?? 0, m[0]);
      if (sig === null) continue;
      exact.set(sig, (exact.get(sig) ?? 0) + 1);
    }
  }
  return exact;
}

type MatchOutcome = "none" | "cancelled" | "new";

function matchWithBudget(
  text: string,
  pattern: RegExp,
  budget: Map<string, number>,
  skipEmptyCall?: RegExp,
): MatchOutcome {
  if (text.search(pattern) === -1) return "none";
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  let seen = 0;
  let cancelled = false;
  for (const m of text.matchAll(global)) {
    if (++seen > MAX_MATCHES_PER_LINE) return "new";
    const sig = matchSignature(text, m.index ?? 0, m[0]);
    if (sig !== null && m[0].includes("(") && skipEmptyCall?.test(sig)) continue;
    const remaining = sig === null ? 0 : (budget.get(sig) ?? 0);
    if (remaining > 0) {
      budget.set(sig!, remaining - 1);
      cancelled = true;
      continue;
    }
    return "new";
  }
  return cancelled ? "cancelled" : "none";
}

function checkCode(
  file: DiffFile,
  added: readonly DiffLine[],
  codeScope: CodeScopeKind,
  blobs?: BlobSource | null,
): StaticFinding[] {
  if (codeScope === "verified-data") return [];
  const dynamicSeverity: FindingSeverity = codeScope === "unverified-test" || codeScope === "verified-declaration" ? "review" : "deny";
  const addedSet = new Set(added);
  const out: StaticFinding[] = [];

  const lang = commentLanguageFor(file.path);
  let wholeAddLines: readonly string[] | null = null;
  let wholeDelLines: readonly string[] | null = null;
  let wholeAddError: string | null = null;
  let wholeDelError: string | null = null;

  if (lang !== null) {
    const whole = wholeBeforeAfterText(file, blobs);
    if (whole !== null) {
      if (whole.after !== null) {
        const res = stripComments(whole.after, lang);
        if (res.ok) wholeAddLines = res.text.split("\n");
        else wholeAddError = res.reason;
      }
      if (whole.before !== null) {
        const res = stripComments(whole.before, lang);
        if (res.ok) wholeDelLines = res.text.split("\n");
        else wholeDelError = res.reason;
      }
    }
  }

  let reportedTokenizerError = false;
  const noteTokenizerFailure = (reason: string, line: DiffLine | null) => {
    if (reportedTokenizerError) return;
    reportedTokenizerError = true;
    out.push(finding("SC016", "review", file, line, `comment tokenizer failed (${reason}), keeping raw text in scope`));
  };

  for (const hunk of file.hunks) {
    const addSide = stripCommentsOnSide(hunk.lines, "add", file.path, wholeAddLines, wholeAddError);
    const delSide = stripCommentsOnSide(hunk.lines, "del", file.path, wholeDelLines, wholeDelError);
    const addStripped = addSide.lines;
    const delStripped = delSide.lines;
    const anyFallback = addSide.fellBack || delSide.fellBack;
    const delimiterBreakout =
      lang !== null &&
      wholeDelLines === null &&
      hunk.lines.some((l) => l.kind !== "ctx" && (anyFallback ? touchesMultilineDelimiter(l.text, lang) : hasUnbalancedMultilineDelimiter(l.text, lang)));

    if (anyFallback) {
      for (const line of hunk.lines) {
        if (line.kind === "add") {
          addStripped.set(line, line.text.replace(SOURCE_MAP_DATA, ""));
        } else if (line.kind === "del") {
          if (delimiterBreakout || addSide.fellBack !== delSide.fellBack) {
            delStripped.set(line, "");
          } else if ((lang === "js" || lang === "jsx") && isSafeMidJsdocLine(line.text)) {
            delStripped.set(line, "");
          } else if (lang !== null) {
            const single = stripComments(line.text, lang);
            delStripped.set(line, single.ok && single.text === line.text ? line.text.replace(SOURCE_MAP_DATA, "") : "");
          } else {
            delStripped.set(line, line.text.replace(SOURCE_MAP_DATA, ""));
          }
        }
      }
    } else if (delimiterBreakout) {
      for (const line of hunk.lines) {
        if (line.kind === "del") delStripped.set(line, "");
      }
    }
    if (addSide.error !== null) {
      noteTokenizerFailure(addSide.error, hunk.lines.find((l) => l.kind === "add") ?? null);
    } else if (delSide.error !== null) {
      noteTokenizerFailure(delSide.error, hunk.lines.find((l) => l.kind === "del") ?? null);
    }

    let i = 0;
    const lines = hunk.lines;
    while (i < lines.length) {
      if (lines[i]?.kind === "ctx") {
        i += 1;
        continue;
      }
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i]?.kind === "del") dels.push(lines[i++]!);
      while (i < lines.length && lines[i]?.kind === "add") adds.push(lines[i++]!);

      const activeAdds = adds.filter((l) => addedSet.has(l));
      if (activeAdds.length === 0) continue;

      const delTexts = dels.map((l) => delStripped.get(l) ?? l.text.replace(SOURCE_MAP_DATA, ""));
      const addTexts = activeAdds.map((l) => addStripped.get(l) ?? l.text.replace(SOURCE_MAP_DATA, ""));

      const dynamicBudget = DYNAMIC_EXECUTION.map((rule) => collectExactSignatures(delTexts, rule.pattern));
      const encodedBudget = ENCODED_PAYLOAD.map((rule) => collectExactSignatures(delTexts, rule.pattern));

      const rawDelTexts = dels.map((l) => l.text.replace(SOURCE_MAP_DATA, ""));
      const rawAddTexts = activeAdds.map((l) => l.text.replace(SOURCE_MAP_DATA, ""));
      const rawDynamicBudget = DYNAMIC_EXECUTION.map((rule) => collectExactSignatures(rawDelTexts, rule.pattern));
      const rawEncodedBudget = ENCODED_PAYLOAD.map((rule) => collectExactSignatures(rawDelTexts, rule.pattern));

      for (let idx = 0; idx < activeAdds.length; idx++) {
        const line = activeAdds[idx]!;
        const raw = rawAddTexts[idx]!;
        const text = addTexts[idx]!;
        let dynamicHit = false;
        let cancelledDynamicLabel: string | null = null;
        for (let r = 0; r < DYNAMIC_EXECUTION.length; r++) {
          const rule = DYNAMIC_EXECUTION[r]!;
          const outcome = matchWithBudget(text, rule.pattern, dynamicBudget[r]!, EMPTY_NEW_FUNCTION);
          if (outcome === "new") {
            const suffix =
              codeScope === "unverified-test"
                ? " (unverified reachability in shipped test file)"
                : codeScope === "verified-declaration"
                  ? " (declaration-only .d.ts)"
                  : "";
            out.push(finding("SC006", dynamicSeverity, file, line, `${rule.label}${suffix}: ${text}`));
            dynamicHit = true;
            break;
          }
          if (outcome === "cancelled" && anyFallback && cancelledDynamicLabel === null) {
            cancelledDynamicLabel = rule.label;
          }
        }
        if (!dynamicHit && cancelledDynamicLabel !== null) {
          out.push(finding("SC006", "review", file, line, `${cancelledDynamicLabel} (cancelled only via partial-hunk raw fallback): ${text}`));
          dynamicHit = true;
        }

        let encodedHit = false;
        let cancelledEncodedLabel: string | null = null;
        for (let r = 0; r < ENCODED_PAYLOAD.length; r++) {
          const rule = ENCODED_PAYLOAD[r]!;
          const outcome = matchWithBudget(text, rule.pattern, encodedBudget[r]!);
          if (outcome === "new") {
            const severity: FindingSeverity = codeScope === "verified-declaration" ? "review" : rule.severity;
            const suffix = codeScope === "verified-declaration" ? " (declaration-only .d.ts)" : "";
            out.push(finding("SC007", severity, file, line, `${rule.label}${suffix}: ${text}`));
            encodedHit = true;
            break;
          }
          if (outcome === "cancelled" && anyFallback && cancelledEncodedLabel === null) {
            cancelledEncodedLabel = rule.label;
          }
        }
        if (!encodedHit && cancelledEncodedLabel !== null) {
          out.push(finding("SC007", "review", file, line, `${cancelledEncodedLabel} (cancelled only via partial-hunk raw fallback): ${text}`));
          encodedHit = true;
        }

        if (!dynamicHit && text !== raw) {
          for (let r = 0; r < DYNAMIC_EXECUTION.length; r++) {
            const rule = DYNAMIC_EXECUTION[r]!;
            if (matchWithBudget(raw, rule.pattern, rawDynamicBudget[r]!, EMPTY_NEW_FUNCTION) === "new") {
              out.push(finding("SC006", "review", file, line, `${rule.label} (only visible before comment stripping): ${raw}`));
              break;
            }
          }
        }
        if (!encodedHit && text !== raw) {
          for (let r = 0; r < ENCODED_PAYLOAD.length; r++) {
            const rule = ENCODED_PAYLOAD[r]!;
            if (matchWithBudget(raw, rule.pattern, rawEncodedBudget[r]!) === "new") {
              out.push(finding("SC007", "review", file, line, `${rule.label} (only visible before comment stripping): ${raw}`));
              break;
            }
          }
        }
        const sensitive = (s: string) => SENSITIVE_ENV.test(s) || SENSITIVE_FILES.test(s) || ENV_DUMP.test(s);
        if (sensitive(text) || (text !== raw && sensitive(raw))) {
          out.push(finding("SC013", "review", file, line, text !== raw && !sensitive(text) ? raw : text));
        }
      }
    }
  }
  return out;
}

function checkRegistryConfig(file: DiffFile, added: readonly DiffLine[], removed: readonly DiffLine[]): StaticFinding[] {
  const out: StaticFinding[] = [];
  for (const line of added) {
    if (REGISTRY_SETTING.test(line.text)) out.push(finding("SC010", "deny", file, line, line.text));
  }
  for (const line of removed) {
    if (REGISTRY_SETTING.test(line.text)) out.push(finding("SC010", "deny", file, line, `removed: ${line.text}`));
  }
  return out;
}

const EMPTY_GIT_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

function checkOpaque(file: DiffFile, kind: FileKind): StaticFinding[] {
  if (file.status === "deleted") return [];
  if (kind === "lockfile" && lockfileFormat(file.path) === "bun-binary" && fileScope(file) === "repo") return [];
  if (file.binary) {
    return [finding("SC008", SAFE_BINARY_EXTENSIONS.test(file.path) ? "review" : "deny", file, null, `binary ${file.status} ${file.path}`)];
  }
  if (file.hunks.length > 0) {
    return file.modeChanged ? [finding("SC016", "review", file, null, `mode change on ${file.path}`)] : [];
  }
  if (
    file.status === "added" &&
    !file.modeChanged &&
    file.newMode === "100644" &&
    file.oldBlob !== null &&
    /^0+$/.test(file.oldBlob) &&
    file.newBlob !== null &&
    file.newBlob.length >= 7 &&
    EMPTY_GIT_BLOB.startsWith(file.newBlob)
  ) {
    if (file.newBlob === EMPTY_GIT_BLOB) return [];
    return [finding("SC016", "review", file, null, `empty file with abbreviated blob id: ${file.path}`)];
  }
  if (file.status === "renamed" || file.modeChanged || TEXT_EXTENSIONS.test(file.path) || kind !== "other") {
    const what = file.status === "renamed" ? `renamed from ${file.oldPath ?? "?"}` : file.modeChanged ? "mode change" : "no readable content";
    return [finding("SC016", "review", file, null, `${what}: ${file.path}`)];
  }
  return [finding("SC008", SAFE_BINARY_EXTENSIONS.test(file.path) ? "review" : "deny", file, null, `opaque ${file.status} ${file.path}`)];
}

export interface AnalyzeOptions {
  readonly policy?: Partial<DeterministicPolicy>;
  /** Where to load each side of a changed file by its blob id. Without it, only diff lines are read. */
  readonly blobs?: BlobSource | null;
  /**
   * When true, every repo workflow, manifest, and lockfile change that was not verified as a whole
   * file gets an SC021 review floor. The gate turns this on, the line-level tests leave it off.
   */
  readonly requireStructure?: boolean;
  /** Ties each file's blob ids to the analyzed commits. Returns a reason when they don't match. */
  readonly verifyFile?: ((file: DiffFile) => string | null) | null;
  /**
   * Records from `package-diff --evidence`, one per verified tarball pair. When given, every
   * lockfile bump needs a record whose name, versions, and both integrity values match exactly.
   */
  readonly evidence?: readonly PackageEvidence[] | null;
  /**
   * Verified GitHub Action provenance and compare-diff records from `verifyActionBump`. Every
   * GitHub Actions SHA bump needs a matching verified record or SC020 floors the decision at review.
   */
  readonly actionEvidence?: readonly ActionEvidence[] | null;
  /** `collectRuntimeReferences` of these same files, when the caller already has it. */
  readonly runtimeRefs?: ReadonlySet<string>;
}

export interface PackageEvidence {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly fromIntegrity: string;
  readonly toIntegrity: string;
  /** Optional 40-char git blob SHA-1 of the verified `to` tarball's top-level `package.json`. */
  readonly manifestBlob?: string;
  /** Optional map of `node_modules/<name>/<rel>` -> 40-char git blob SHA-1 verified as inert data by `package-diff`. */
  readonly verifiedDataBlobs?: Readonly<Record<string, string>>;
}

function integritySet(value: string | null | undefined): string {
  return (value ?? "")
    .split(/[\s,]+/)
    .filter((v) => v !== "")
    .sort()
    .join(" ");
}

const GIT_HOST_NAMES = new Set(["codeload.github.com", "github.com", "gitlab.com", "bitbucket.org", "git.sr.ht"]);

function isGitOrNonRegistryUrl(url: string): boolean {
  if (/^(?:git\+|git:|github:|gitlab:|bitbucket:|ssh:|file:|link:|workspace:)/i.test(url)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url.replace(/#.*$/, ""));
  } catch {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  if (GIT_HOST_NAMES.has(host) || host.startsWith("codeload.")) return true;
  const path = parsed.pathname.toLowerCase();
  if (path.endsWith(".git") || path.includes("/tar.gz/") || path.includes("/archive/")) return true;
  return false;
}

function isProvenRegistryEntry(entry: LockEntrySource, policy: DeterministicPolicy): boolean {
  if (entry.version === null || entry.version === "") return false;
  if (entry.resolutionType !== undefined && entry.resolutionType !== null && entry.resolutionType !== "tarball") {
    return false;
  }
  if (entry.resolved === null || entry.resolved === "") return false;
  if (isGitOrNonRegistryUrl(entry.resolved)) return false;
  let parsed: URL;
  try {
    parsed = new URL(entry.resolved.replace(/#.*$/, ""));
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (!policy.allowedRegistryHosts.includes(parsed.host)) return false;
  if (registryUrlMismatch(entry.resolved, entry.name, entry.version) !== null) return false;
  if (!hasValidStrongSri(entry.integrity)) return false;
  return true;
}

function extractManifestVersion(lines: readonly DiffLine[]): string | null {
  const found = new Set<string>();
  for (const line of lines) {
    const trimmed = line.text.trim().replace(/,$/, "");
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const v = (parsed as Record<string, unknown>).version;
          if (typeof v === "string" && EXACT_VERSION.test(v)) found.add(v);
        }
        continue;
      } catch {
      }
    }
    const m = /^\s*"version"\s*:\s*"([^"]+)"\s*,?\s*$/.exec(line.text);
    if (m?.[1] !== undefined && EXACT_VERSION.test(m[1])) found.add(m[1]);
  }
  return found.size === 1 ? [...found][0]! : null;
}

/**
 * Run every deterministic invariant over the parsed diff. Deny findings block auto-merge
 * regardless of any Jev answer. Review findings floor the decision at human review.
 */
export function analyzeDiff(files: readonly DiffFile[], options: AnalyzeOptions = {}): DeterministicReport {
  const policy: DeterministicPolicy = { ...DEFAULT_POLICY, ...options.policy };
  const findings: StaticFinding[] = [];
  const bumps: DependencyBump[] = [];
  const addedPackages: AddedPackage[] = [];
  const classified: ClassifiedFile[] = [];
  const workflowDetails: WorkflowDetail[] = [];
  const manifestsBefore = new Map<string, ManifestModel>();
  const manifestsAfter = new Map<string, ManifestModel>();
  const lockRoots: { file: DiffFile; before: LockModel | null; model: LockModel; dirs: readonly string[] }[] = [];
  const yarnAliasDrops: { file: DiffFile; model: LockModel; dropped: readonly DroppedYarnAlias[] }[] = [];
  const runtimeRefs = options.runtimeRefs ?? collectRuntimeReferences(files);
  const deferredActionCode: { file: DiffFile; added: readonly DiffLine[] }[] = [];
  const verifiedPackageDataBlobs = collectVerifiedDataBlobs(options.evidence, null);
  const provenRegistryIntegrities = new Map<string, Set<string>>();
  const nonRegistryVersions = new Set<string>();
  const nonRegistryNames = new Set<string>();

  const recordLockEntrySources = (sources: Iterable<LockEntrySource>) => {
    for (const entry of sources) {
      if (entry.version === null || entry.version === "") {
        nonRegistryNames.add(entry.name);
        continue;
      }
      const key = `${entry.name}\0${entry.version}`;
      if (isProvenRegistryEntry(entry, policy)) {
        const set = provenRegistryIntegrities.get(key) ?? new Set<string>();
        set.add(integritySet(entry.integrity));
        provenRegistryIntegrities.set(key, set);
      } else {
        nonRegistryVersions.add(key);
      }
    }
  };

  const isVerifiedRegistryManifest = (file: DiffFile): boolean => {
    if (fileScope(file) !== "dependency" || file.incomplete || file.binary || file.status === "deleted") return false;
    if (file.newBlob === null || !FULL_SHA.test(file.newBlob)) return false;
    const depPkg = packageNameFromDepManifest(file.path);
    if (depPkg === null || nonRegistryNames.has(depPkg)) return false;
    if (options.evidence === null || options.evidence === undefined || options.evidence.length === 0) return false;
    const fromVersion = extractManifestVersion(removedLines(file));
    const toVersion = extractManifestVersion(addedLines(file));
    if (fromVersion === null || toVersion === null || fromVersion === toVersion) return false;
    const key = `${depPkg}\0${toVersion}`;
    if (nonRegistryVersions.has(key)) return false;
    const integrities = provenRegistryIntegrities.get(key);
    if (integrities === undefined || integrities.size !== 1) return false;
    const provenToIntegrity = [...integrities][0]!;
    if (provenToIntegrity === "") return false;
    const matchingLockBumps = bumps.filter(
      (b) =>
        b.ecosystem === "npm" &&
        b.source === "lockfile" &&
        b.name === depPkg &&
        b.from === fromVersion &&
        b.to === toVersion &&
        integritySet(b.integrity) === provenToIntegrity,
    );
    if (matchingLockBumps.length === 0) return false;
    return matchingLockBumps.some((bump) =>
      options.evidence!.some(
        (e) =>
          e.name === depPkg &&
          e.from === fromVersion &&
          e.to === toVersion &&
          hasValidStrongSri(e.toIntegrity) &&
          integritySet(e.fromIntegrity) === integritySet(bump.fromIntegrity) &&
          integritySet(e.toIntegrity) === provenToIntegrity &&
          typeof e.manifestBlob === "string" &&
          FULL_SHA.test(e.manifestBlob) &&
          file.newBlob === e.manifestBlob,
      ),
    );
  };

  const orderedFiles = [
    ...files.filter((f) => fileScope(f) === "repo"),
    ...files.filter((f) => fileScope(f) !== "repo"),
  ];

  for (const file of orderedFiles) {
    const scope = fileScope(file);
    const kind = classifyPath(file.path, scope);
    const { added, removed } = pairedChanges(file, kind === "workflow" ? stripYamlComment : undefined);

    let structured = false;
    const structural: StaticFinding[] = [];
    let structuralManifestBumps: DependencyBump[] | null = null;
    let structuralWorkflowBumps: DependencyBump[] | null = null;
    let structuralUnmappedPins: string[] = [];
    let structuralLock: LockfileParse | null = null;
    let structuralLockModel: LockModel | null = null;
    const wantsStructure = scope === "repo" && (kind === "workflow" || kind === "manifest" || kind === "lockfile") && !file.binary;
    if (wantsStructure && lockfileFormat(file.path) !== "bun-binary") {
      const unbound = options.verifyFile?.(file) ?? null;
      const snapshot = !options.blobs
        ? ({ ok: false, reason: "no blob source was given" } as const)
        : unbound !== null
          ? ({ ok: false, reason: unbound } as const)
          : loadSnapshot(file, options.blobs);
      try {
        if (!snapshot.ok) throw new StructureError(snapshot.reason);
        const renamed = file.oldPath !== null && file.oldPath !== file.path;
        const before = renamed ? null : snapshot.before;
        const { after } = snapshot;
        if (after === null) {
          if (kind === "manifest") structural.push(lockFinding("SC020", "review", file, null, "package.json deleted"));
          if (kind === "workflow") structural.push(lockFinding("SC011", "review", file, null, `${file.path} deleted`));
          structured = true;
        } else if (kind === "workflow") {
          const isAction = /(^|\/)action\.ya?ml$/.test(file.path);
          const prior = before === null ? null : workflowModel(before, file.path);
          const cmp = compareWorkflowsDetailed(prior, workflowModel(after, file.path), isAction);
          structural.push(...cmp.findings.map((f) => structuralFinding(file, f)));
          const derived = structuralActionBumps(file, cmp.changedUses);
          structuralWorkflowBumps = derived.bumps;
          structuralUnmappedPins = derived.unmappedPinChanges;
          workflowDetails.push({
            file: file.path,
            verified: true,
            isPinOnly: cmp.isPinOnly,
            activeTriggers: cmp.activeTriggers,
            addedTriggers: cmp.addedTriggers,
            removedTriggers: cmp.removedTriggers,
            permissionChanges: cmp.permissionChanges,
            checkoutChanges: cmp.checkoutChanges,
            commandChanges: cmp.commandChanges,
            addedUsesRefs: cmp.addedUsesRefs,
          });
          structured = true;
        } else if (kind === "manifest") {
          const prior = before === null ? null : manifestModel(before);
          const next = manifestModel(after);
          const delta = compareManifests(prior, next);
          structural.push(...delta.findings.map((f) => structuralFinding(file, f)));
          structuralManifestBumps = delta.bumps.map((b) => ({
            ecosystem: "npm",
            source: "manifest",
            name: b.name,
            from: b.from,
            to: b.to,
            kind: classifyBump(b.from, b.to),
            file: file.path,
            ...(b.type === "resolutions" ? { manifestField: "resolutions" as const } : {}),
          }));
          if (prior !== null) manifestsBefore.set(file.path, prior);
          manifestsAfter.set(file.path, next);
          structured = true;
        } else {
          const prior = before === null ? null : lockModel(file.path, before);
          const next = lockModel(file.path, after);
          const delta = compareLocks(prior, next);
          const urls: LockUrl[] = [];
          for (const u of delta.urls) {
            const bad = checkSourceUrl(file, u.url, policy, u.key);
            if (bad !== null) structural.push(bad);
            urls.push(u);
          }
          for (const i of delta.installScripts) structural.push(lockFinding("SC002", "review", file, null, `${i.key}: ${i.detail}`));
          if (delta.otherChanged) structural.push(lockFinding("SC018", "review", file, null, "lockfile settings outside package entries changed"));
          for (const issue of delta.newIssues) structural.push(lockFinding("SC018", "review", file, null, issue));
          if (before === null) structural.push(lockFinding("SC018", "review", file, null, `${basename(file.path)} added`));
          if (delta.changedRoots.length > 0) lockRoots.push({ file, before: prior, model: next, dirs: delta.changedRoots });
          if (delta.droppedYarnAliases.length > 0) yarnAliasDrops.push({ file, model: next, dropped: delta.droppedYarnAliases });
          structuralLockModel = next;
          structuralLock = {
            bumps: delta.bumps,
            added: delta.added,
            artifactChanged: delta.artifactChanged,
            ambiguous: delta.ambiguous,
            unattributed: [],
            urls,
            unsupported: false,
          };
          structured = true;
        }
      } catch (error) {
        if (!(error instanceof StructureError)) throw error;
        if (options.requireStructure === true || options.blobs) {
          findings.push(finding("SC021", "review", file, null, `${file.path}: ${error.message}`));
        }
      }
    }

    classified.push({
      path: file.path,
      kind,
      scope,
      status: file.status,
      binary: file.binary,
      hunkCount: file.hunks.length,
      addedLineCount: addedLines(file).length,
      removedLineCount: removedLines(file).length,
      analysis: structured ? "whole-file" : "lines",
    });
    findings.push(...structural);

    if (file.incomplete) {
      findings.push(finding("SC019", "review", file, null, `hunk line counts do not match in ${file.path}`));
    }
    findings.push(...checkOpaque(file, kind));

    if (kind === "manifest") {
      if (structuralManifestBumps !== null) {
        bumps.push(...structuralManifestBumps);
      } else {
        findings.push(...checkManifest(file, added, removed, isVerifiedRegistryManifest(file)));
        if (scope === "repo") {
          bumps.push(...manifestBumps(file));
          for (const line of unexplainedManifestChanges(file, added, removed)) {
            findings.push(finding("SC020", "review", file, line, `manifest change outside a dependency range bump: ${line.text}`));
          }
        }
      }
    } else if (kind === "lockfile") {
      findings.push(...checkLockfileLines(file, added, policy));
      if (scope === "repo") {
        if (structuralLockModel !== null) {
          recordLockEntrySources(structuralLockModel.entries.values());
        } else {
          const parsedLock = parseLockfile(file);
          recordLockEntrySources(parsedLock.entrySources ?? []);
        }
        const changes = lockfileChanges(file, structuralLock);
        bumps.push(...changes.bumps);
        addedPackages.push(...changes.added);
        findings.push(...changes.findings);
      }
    } else if (kind === "workflow") {
      if (!structured) {
        findings.push(...checkWorkflow(file, added, removed));
        bumps.push(...actionBumps(file));
      } else {
        if (structuralWorkflowBumps !== null) bumps.push(...structuralWorkflowBumps);
        for (const detail of structuralUnmappedPins) {
          findings.push(lockFinding("SC020", "review", file, null, detail));
        }
      }
    } else if (kind === "registry-config") {
      findings.push(...checkRegistryConfig(file, added, removed));
    } else if (kind === "source" || kind === "other") {
      if (scope === "dependency" && file.path.startsWith("actions/")) {
        deferredActionCode.push({ file, added });
      } else {
        const blobs = scope === "repo" ? options.blobs : null;
        findings.push(...checkCode(file, added, classifyCodeFile(file, runtimeRefs, blobs, verifiedPackageDataBlobs), blobs));
      }
    }

    if (basename(file.path) === "binding.gyp" && file.status === "added") {
      findings.push(finding("SC014", "review", file, null, "binding.gyp added, npm runs node-gyp rebuild on install"));
    }

    if (scope === "repo" && kind !== "manifest" && kind !== "lockfile" && kind !== "workflow") {
      findings.push(finding("SC011", "review", file, null, `${file.status} ${file.path}`));
    }
  }

  if (deferredActionCode.length > 0) {
    const verifiedActionDataBlobs = collectVerifiedDataBlobs(null, options.actionEvidence, verifiedActionPairsForBumps(bumps));
    for (const { file, added } of deferredActionCode) {
      if (/^actions\/[^/]+\/[^/]+\/(?:.*\/)?action\.ya?ml$/i.test(file.path)) {
        findings.push(...checkUnpinnedUsesLines(file, added, scanBlockScalars(file).prose));
        if (file.status !== "deleted") findings.push(...actionMetadataFindings(file, options.actionEvidence));
      }
      findings.push(...checkCode(file, added, classifyCodeFile(file, runtimeRefs, null, verifiedActionDataBlobs), null));
    }
  }

  for (const { file, before, model, dirs } of lockRoots) {
    for (const dir of dirs) {
      const manifestPath = joinPath(dirOf(file.path), dir, "package.json");
      const manifest = manifestsAfter.get(manifestPath);
      if (manifest === undefined) {
        findings.push(lockFinding("SC018", "review", file, null, `importer ${dir || "."} ranges changed without a verified ${manifestPath} change`));
      } else if (!rootMatchesManifest(model, dir, manifest, before?.roots.get(dir), manifestsBefore.get(manifestPath))) {
        findings.push(lockFinding("SC018", "review", file, null, `importer ${dir || "."} ranges do not match ${manifestPath}`));
      }
    }
  }

  for (const { file, model, dropped } of yarnAliasDrops) {
    const rootPath = joinPath(dirOf(file.path), "package.json");
    const prior = manifestsBefore.get(rootPath);
    const next = manifestsAfter.get(rootPath);
    const selectors = yarnClassicSelectors(model);
    const hasWorkspaces = (m: ManifestModel) => (JSON.parse(m.rest) as Record<string, unknown>).workspaces !== undefined;
    const readable = prior !== undefined && next !== undefined && !hasWorkspaces(prior) && !hasWorkspaces(next);
    for (const drop of dropped) {
      const reconciled =
        readable &&
        DEPENDENCY_TYPES.every((type) => {
          const range = next.deps[type].get(drop.alias);
          return range === undefined || (range !== drop.range && selectors.has(`${drop.alias}@${range}`));
        });
      if (!reconciled) {
        findings.push(lockFinding("SC018", "review", file, null, `yarn alias descriptor ${drop.selector} dropped without a matching ${rootPath} update`));
      }
    }
  }

  const packageManifests = files.filter((f) => f.source === "package" && basename(f.path) === "package.json");
  const lockVersions = new Map<string, string[]>();
  for (const b of bumps) if (b.source === "lockfile") lockVersions.set(b.name, [...(lockVersions.get(b.name) ?? []), b.to]);
  for (const p of addedPackages) lockVersions.set(p.name, [...(lockVersions.get(p.name) ?? []), p.version]);
  const seenCoverage = new Set<string>();
  for (const bump of bumps) {
    if (bump.ecosystem === "github-actions") {
      const toIsPinned = FULL_SHA.test(bump.to) || bump.to.startsWith("sha256:");
      if (toIsPinned) {
        const repo = parseActionRepo(bump.name);
        const matchedEvidence =
          repo !== null && FULL_SHA.test(bump.from) && FULL_SHA.test(bump.to)
            ? (options.actionEvidence ?? []).find(
                (e) => e.repo === repo && e.from === bump.from && e.to === bump.to && e.diffIncluded && e.reachableFrom !== "",
              )
            : undefined;
        const sourceAnalyzed =
          matchedEvidence !== undefined &&
          (matchedEvidence.fetchedInRun === true ||
            (files.some((f) => f.source === "package" && f.path.startsWith(`actions/${repo}/`)) &&
              new Set(
                bumps
                  .filter((b) => b.ecosystem === "github-actions" && parseActionRepo(b.name) === repo)
                  .map((b) => `${b.from}..${b.to}`),
              ).size === 1));
        if (!sourceAnalyzed) {
          const evidence = `no verified action provenance and source diff for ${bump.name} ${bump.from} -> ${bump.to}`;
          if (!seenCoverage.has(evidence)) {
            seenCoverage.add(evidence);
            findings.push({ rule: "SC020", slug: RULES.SC020.slug, severity: "review", file: bump.file, line: null, evidence: truncateEvidence(evidence) });
          }
        }
      }
      continue;
    }
    if (bump.ecosystem !== "npm") continue;
    let evidence: string | null = null;
    if (bump.source === "lockfile") {
      const fromVersion = new RegExp(`"version"\\s*:\\s*"${escapeRegExp(bump.from)}"`);
      const toVersion = new RegExp(`"version"\\s*:\\s*"${escapeRegExp(bump.to)}"`);
      const covered = packageManifests.some(
        (f) =>
          f.path === `node_modules/${bump.name}/package.json` &&
          removedLines(f).some((l) => fromVersion.test(l.text)) &&
          addedLines(f).some((l) => toVersion.test(l.text)),
      );
      if (!covered) evidence = `no package-content diff for ${bump.name} ${bump.from} -> ${bump.to}`;
      else if (
        options.evidence !== null &&
        options.evidence !== undefined &&
        !options.evidence.some(
          (e) =>
            e.name === bump.name &&
            e.from === bump.from &&
            e.to === bump.to &&
            integritySet(e.fromIntegrity) === integritySet(bump.fromIntegrity) &&
            integritySet(e.toIntegrity) === integritySet(bump.integrity) &&
            integritySet(bump.integrity) !== "",
        )
      ) {
        evidence = `no verified tarball evidence for ${bump.name} ${bump.from} -> ${bump.to} at the lockfile's integrity`;
      }
    } else if (bump.source === "manifest") {
      if (bump.manifestField === "resolutions") {
        const manifestDir = dirOf(bump.file);
        const covers = (lockPath: string) => {
          if (basename(lockPath) !== "yarn.lock") return false;
          const lockDir = dirOf(lockPath);
          return lockDir === "" || manifestDir === lockDir || manifestDir.startsWith(`${lockDir}/`);
        };
        const locked = [
          ...bumps.filter((b) => b.source === "lockfile" && b.name === bump.name && covers(b.file)).map((b) => b.to),
          ...addedPackages.filter((p) => p.name === bump.name && covers(p.file)).map((p) => p.version),
        ];
        if (!locked.some((v) => satisfies(v, bump.to))) {
          evidence = `${bump.name} resolution ${bump.from} -> ${bump.to} in ${bump.file} has no version in a Yarn lockfile covering it that satisfies it`;
        }
      } else {
        const locked = lockVersions.get(bump.name) ?? [];
        if (!locked.some((v) => satisfies(v, bump.to))) {
          evidence = `${bump.name} range ${bump.from} -> ${bump.to} has no lockfile version that satisfies it`;
        }
      }
    }
    if (evidence === null || seenCoverage.has(evidence)) continue;
    seenCoverage.add(evidence);
    findings.push({ rule: "SC020", slug: RULES.SC020.slug, severity: "review", file: bump.file, line: null, evidence: truncateEvidence(evidence) });
  }

  if (policy.reviewSemverMajor) {
    for (const bump of bumps) {
      if (bump.kind === "major" && bump.source !== "lockfile") {
        findings.push({
          rule: "SC012",
          slug: RULES.SC012.slug,
          severity: "review",
          file: bump.file,
          line: null,
          evidence: truncateEvidence(`${bump.name} ${bump.fromLabel ?? bump.from} -> ${bump.toLabel ?? bump.to}`),
        });
      }
    }
  }

  if (policy.reviewNewPackages) {
    for (const pkg of addedPackages) {
      findings.push({
        rule: "SC015",
        slug: RULES.SC015.slug,
        severity: "review",
        file: pkg.file,
        line: null,
        evidence: truncateEvidence(`${pkg.name}@${pkg.version}`),
      });
    }
  }

  return {
    files: classified,
    findings,
    bumps,
    addedPackages,
    workflowDetails,
    hardDeny: findings.some((f) => f.severity === "deny"),
    reviewFloor: findings.some((f) => f.severity === "review"),
  };
}
