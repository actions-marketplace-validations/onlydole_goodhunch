import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, type Document } from "yaml";
import type { DiffFile } from "./diff.ts";
import {
  hasValidStrongSri,
  isDefaultRegistryTarballUrl,
  lockfileFormat,
  nameFromPackageLockKey,
  NPM_PACKAGE_NAME,
  parseNpmAlias,
  splitPackageSpec,
  splitYarnSelectors,
  yarnSelectorTargets,
  type LockAdded,
  type LockBump,
  type LockIssue,
  type LockUrl,
} from "./lockfile.ts";

export class StructureError extends Error {}

export interface BlobSource {
  readonly label: string;
  read(hash: string): Uint8Array | null;
}

const NULL_BLOB = /^0+$/;
const MAX_BLOB_BYTES = 32 * 1024 * 1024;

export function gitBlobHash(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

const FULL_HASH = /^[0-9a-f]{40}$/;

/** Lazy fetching is off so objects a partial clone lacks are only fetched by the per-object calls, as needed. */
function catFileBatch(repo: string, mode: "--batch-check" | "--batch", names: readonly string[], maxBuffer: number): Buffer | null {
  if (names.length === 0) return null;
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
  const result = spawnSync("git", ["-C", repo, "cat-file", mode], { input: `${names.join("\n")}\n`, maxBuffer, env });
  return result.status === 0 ? result.stdout : null;
}

function blobInfo(repo: string, names: readonly string[]): Map<string, { hash: string; size: number }> {
  const found = new Map<string, { hash: string; size: number }>();
  const rows = catFileBatch(repo, "--batch-check", names, MAX_BLOB_BYTES)?.toString("latin1").split("\n") ?? [];
  if (rows.length !== names.length + 1 || rows.at(-1) !== "") return found;
  for (const [i, name] of names.entries()) {
    const row = /^([0-9a-f]{40}) blob (\d+)$/.exec(rows[i]!);
    if (row !== null) found.set(name, { hash: row[1]!, size: Number(row[2]) });
  }
  return found;
}

function readBlobs(repo: string, hashes: readonly string[]): Map<string, Uint8Array> {
  const wanted: Array<{ hash: string; size: number }> = [];
  let total = 0;
  for (const [name, info] of blobInfo(repo, hashes)) {
    if (info.hash !== name || total + info.size > MAX_BLOB_BYTES) continue;
    total += info.size;
    wanted.push(info);
  }
  const reply = catFileBatch(repo, "--batch", wanted.map((w) => w.hash), MAX_BLOB_BYTES + wanted.length * 100);
  const blobs = new Map<string, Uint8Array>();
  if (reply === null) return blobs;
  let at = 0;
  for (const { hash, size } of wanted) {
    const header = `${hash} blob ${size}\n`;
    const start = at + header.length;
    if (reply.toString("latin1", at, start) !== header || reply[start + size] !== 0x0a) return new Map();
    blobs.set(hash, reply.subarray(start, start + size));
    at = start + size + 1;
  }
  return at === reply.length ? blobs : new Map();
}

export function gitBlobSource(repo: string, expected: Iterable<string | null> = []): BlobSource {
  let batch: Map<string, Uint8Array> | null = null;
  return {
    label: `git ${repo}`,
    read(hash) {
      if (!/^[0-9a-f]{7,40}$/.test(hash)) return null;
      batch ??= readBlobs(repo, [...new Set(expected)].filter((h) => h !== null && FULL_HASH.test(h) && !NULL_BLOB.test(h)) as string[]);
      const known = batch.get(hash);
      if (known !== undefined) return known;
      const result = spawnSync("git", ["-C", repo, "cat-file", "blob", hash], { maxBuffer: MAX_BLOB_BYTES });
      return result.status === 0 ? new Uint8Array(result.stdout) : null;
    },
  };
}

export function treeBlobSource(...roots: string[]): BlobSource {
  const byHash = new Map<string, Uint8Array>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) {
        const bytes = new Uint8Array(readFileSync(full));
        byHash.set(gitBlobHash(bytes), bytes);
      }
    }
  };
  for (const root of roots) if (existsSync(root)) walk(root);
  return {
    label: `trees ${roots.join(", ")}`,
    read(hash) {
      if (byHash.has(hash)) return byHash.get(hash) ?? null;
      const matches = [...byHash.keys()].filter((k) => k.startsWith(hash));
      return matches.length === 1 ? (byHash.get(matches[0] ?? "") ?? null) : null;
    },
  };
}

export function gitRevisionBinding(repo: string, base: string, head: string, expected: readonly DiffFile[] = []): (file: DiffFile) => string | null {
  let batch: Map<string, { hash: string }> | null = null;
  const lookUpExpected = () => {
    // Git can normalize a non-ASCII argument but not stdin, and a newline would split a name.
    const names = expected.flatMap((f) => [`${base}:${f.oldPath ?? f.path}`, `${head}:${f.path}`]).filter((n) => /^[0-9a-f]{40}:[\x20-\x7e]+$/.test(n));
    return blobInfo(repo, [...new Set(names)]);
  };
  const resolve = (rev: string, path: string, expect: string | null): string | null => {
    batch ??= lookUpExpected();
    // A batched id can only confirm the diff, so any disagreement is asked again on its own.
    if (expect !== null && batch.get(`${rev}:${path}`)?.hash === expect) return expect;
    const result = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${rev}:${path}`], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const commitOf = (rev: string): boolean =>
    spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { encoding: "utf8" }).status === 0;
  const unresolved = [base, head].filter((rev) => !commitOf(rev));
  return (file) => {
    if (unresolved.length > 0) return `revision ${unresolved.join(", ")} does not resolve to a commit`;
    if (file.oldBlob === null || file.newBlob === null) return "diff has no blob ids";
    if (!/^[0-9a-f]{40}$/.test(file.oldBlob) || !/^[0-9a-f]{40}$/.test(file.newBlob)) return "blob ids are abbreviated, build the diff with --full-index";
    const expectOld = NULL_BLOB.test(file.oldBlob) ? null : file.oldBlob;
    const expectNew = NULL_BLOB.test(file.newBlob) ? null : file.newBlob;
    const actualOld = resolve(base, file.oldPath ?? file.path, expectOld);
    const actualNew = resolve(head, file.path, expectNew);
    if (actualOld !== expectOld) return `old blob is not ${base}:${file.oldPath ?? file.path}`;
    if (actualNew !== expectNew) return `new blob is not ${head}:${file.path}`;
    return null;
  };
}

export type Snapshot = { readonly ok: true; readonly before: string | null; readonly after: string | null } | { readonly ok: false; readonly reason: string };

function readSide(source: BlobSource, hash: string): string {
  const bytes = source.read(hash);
  if (bytes === null) throw new StructureError(`blob ${hash} is not available from ${source.label}`);
  if (bytes.length > MAX_BLOB_BYTES) throw new StructureError(`blob ${hash} is larger than ${MAX_BLOB_BYTES} bytes`);
  if (!gitBlobHash(bytes).startsWith(hash)) throw new StructureError(`blob ${hash} does not hash to its id`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new StructureError(`blob ${hash} is not valid UTF-8`);
  }
}

export function loadSnapshot(file: DiffFile, source: BlobSource): Snapshot {
  if (file.oldBlob === null || file.newBlob === null) {
    return { ok: false, reason: "diff has no blob ids, build it with git diff --full-index" };
  }
  try {
    const before = NULL_BLOB.test(file.oldBlob) ? null : readSide(source, file.oldBlob);
    const after = NULL_BLOB.test(file.newBlob) ? null : readSide(source, file.newBlob);
    return { ok: true, before, after };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export type Plain = string | null | Plain[] | PlainMap;
export interface PlainMap {
  readonly [key: string]: Plain;
}

const MAX_DEPTH = 64;
const MAX_ALIAS_EXPANSIONS = 1000;

function parseStrictYamlDocs(text: string): Plain[] {
  const docs = parseAllDocuments(text, {
    version: "1.2",
    schema: "core",
    uniqueKeys: true,
    merge: false,
    strict: true,
    prettyErrors: false,
  });
  const list = Array.isArray(docs) ? docs : [docs];
  return list.map((rawDoc) => {
    const doc = rawDoc as Document.Parsed;
    const problem = doc.errors[0] ?? doc.warnings[0];
    if (problem !== undefined) throw new StructureError(`YAML ${problem.code}: ${problem.message.split("\n")[0]}`);
    let expansions = 0;
    const convert = (node: unknown, depth: number): Plain => {
      if (depth > MAX_DEPTH) throw new StructureError("YAML nesting is too deep");
      if (node === null || node === undefined) return null;
      if (isAlias(node)) {
        expansions += 1;
        if (expansions > MAX_ALIAS_EXPANSIONS) throw new StructureError("too many YAML alias expansions");
        return convert(node.resolve(doc), depth + 1);
      }
      if (isScalar(node)) {
        if (node.tag !== undefined) throw new StructureError(`explicit YAML tag ${node.tag}`);
        if (node.value === null) return null;
        if (typeof node.value === "string") return node.value;
        const source = (node as { source?: unknown }).source;
        return typeof source === "string" ? source : String(node.value);
      }
      if (isSeq(node)) {
        if (node.tag !== undefined) throw new StructureError(`explicit YAML tag ${node.tag}`);
        return node.items.map((item) => convert(item, depth + 1));
      }
      if (isMap(node)) {
        if (node.tag !== undefined) throw new StructureError(`explicit YAML tag ${node.tag}`);
        const out: Record<string, Plain> = Object.create(null) as Record<string, Plain>;
        const folded = new Set<string>();
        for (const pair of node.items) {
          const keyNode = pair.key;
          if (!isScalar(keyNode) || keyNode.tag !== undefined) throw new StructureError("YAML key is not a plain scalar");
          const raw = keyNode.value;
          const key = typeof raw === "string" ? raw : String((keyNode as { source?: unknown }).source ?? raw);
          if (key === "<<") throw new StructureError("YAML merge keys are not supported");
          const lower = key.toLowerCase();
          if (folded.has(lower)) throw new StructureError(`YAML keys collide when lowercased: ${key}`);
          folded.add(lower);
          out[key] = convert(pair.value, depth + 1);
        }
        return out;
      }
      throw new StructureError("unsupported YAML node");
    };
    return convert(doc.contents, 0);
  });
}

export function parseStrictYaml(text: string): Plain {
  const list = parseStrictYamlDocs(text);
  if (list.length !== 1) throw new StructureError(`expected one YAML document, found ${list.length}`);
  return list[0]!;
}

function isPlainMap(value: unknown): value is PlainMap {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(map: PlainMap, key: string): Plain | undefined {
  for (const k of Object.keys(map)) if (k.toLowerCase() === key) return map[k];
  return undefined;
}

export const PERMISSION_SCOPE_LIST = [
  "actions",
  "attestations",
  "checks",
  "contents",
  "deployments",
  "discussions",
  "id-token",
  "issues",
  "models",
  "packages",
  "pages",
  "pull-requests",
  "repository-projects",
  "security-events",
  "statuses",
] as const;

export type PermissionLevel = "none" | "read" | "write";
export type Permissions =
  | { readonly kind: "default" }
  | { readonly kind: "all"; readonly level: PermissionLevel }
  | { readonly kind: "scopes"; readonly scopes: ReadonlyMap<string, PermissionLevel> };

export interface JobModel {
  readonly id: string;
  readonly permissions: Permissions | null;
  readonly secretsInherit: boolean;
}

export interface WorkflowModel {
  readonly triggers: ReadonlySet<string>;
  readonly permissions: Permissions | null;
  readonly jobs: ReadonlyMap<string, JobModel>;
  readonly uses: ReadonlyMap<string, string>;
  readonly checkoutRefs: ReadonlyMap<string, string>;
  readonly commands: ReadonlyMap<string, string>;
  readonly shape: string;
}

function maskRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.startsWith("./")) return trimmed;
  if (trimmed.startsWith("docker://")) return `${trimmed.replace(/[@:][^@:/]*$/, "")}@*`;
  const at = trimmed.lastIndexOf("@");
  return at > 0 ? `${trimmed.slice(0, at)}@*` : trimmed;
}

function maskSteps(steps: Plain | undefined): Plain | undefined {
  if (!Array.isArray(steps)) return steps;
  return steps.map((step) => {
    if (!isPlainMap(step)) return step;
    const out: Record<string, Plain> = Object.assign(Object.create(null) as Record<string, Plain>, step);
    for (const k of Object.keys(out)) if (k.toLowerCase() === "uses" && typeof out[k] === "string") out[k] = maskRef(out[k] as string);
    return out;
  });
}

function maskedShape(doc: PlainMap, isAction: boolean): string {
  const fresh = (from: PlainMap): Record<string, Plain> => Object.assign(Object.create(null) as Record<string, Plain>, from);
  const out = fresh(doc);
  for (const k of Object.keys(out)) {
    const lower = k.toLowerCase();
    if (isAction && lower === "runs" && isPlainMap(out[k])) {
      const runs = fresh(out[k] as PlainMap);
      for (const rk of Object.keys(runs)) if (rk.toLowerCase() === "steps") runs[rk] = maskSteps(runs[rk]) ?? null;
      out[k] = runs;
    }
    if (!isAction && lower === "jobs" && isPlainMap(out[k])) {
      const jobs = Object.create(null) as Record<string, Plain>;
      for (const [id, job] of Object.entries(out[k] as PlainMap)) {
        if (!isPlainMap(job)) {
          jobs[id] = job;
          continue;
        }
        const j = fresh(job);
        for (const jk of Object.keys(j)) {
          if (jk.toLowerCase() === "uses" && typeof j[jk] === "string") j[jk] = maskRef(j[jk] as string);
          if (jk.toLowerCase() === "steps") j[jk] = maskSteps(j[jk]) ?? null;
        }
        jobs[id] = j;
      }
      out[k] = jobs;
    }
  }
  return canonicalJson(out);
}

function parsePermissions(value: Plain | undefined, where: string): Permissions | null {
  if (value === undefined) return null;
  if (value === null) throw new StructureError(`${where} permissions is empty`);
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "read-all" || v === "read") return { kind: "all", level: "read" };
    if (v === "write-all" || v === "write") return { kind: "all", level: "write" };
    if (v === "none") return { kind: "all", level: "none" };
    throw new StructureError(`${where} permissions value ${JSON.stringify(value)} is not a literal level`);
  }
  if (!isPlainMap(value)) throw new StructureError(`${where} permissions is not a mapping`);
  const scopes = new Map<string, PermissionLevel>();
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") throw new StructureError(`${where} permission ${key} is not a literal level`);
    const level = raw.trim().toLowerCase();
    if (level !== "none" && level !== "read" && level !== "write") {
      throw new StructureError(`${where} permission ${key}: ${JSON.stringify(raw)} is not a literal level`);
    }
    scopes.set(key.toLowerCase(), level);
  }
  return { kind: "scopes", scopes };
}

function parseTriggers(value: Plain | undefined): Set<string> {
  if (value === undefined || value === null) return new Set();
  if (typeof value === "string") return new Set([value.trim().toLowerCase()]);
  if (Array.isArray(value)) {
    return new Set(
      value.map((v) => {
        if (typeof v !== "string") throw new StructureError("trigger list entry is not a string");
        return v.trim().toLowerCase();
      }),
    );
  }
  return new Set(Object.keys(value).map((k) => k.toLowerCase()));
}

function collectSteps(
  steps: Plain | undefined,
  where: string,
  uses: Map<string, string>,
  checkoutRefs: Map<string, string>,
  commands: Map<string, string>,
): void {
  if (steps === undefined || steps === null) return;
  if (!Array.isArray(steps)) throw new StructureError(`${where} steps is not a list`);
  for (const [index, step] of steps.entries()) {
    if (!isPlainMap(step)) throw new StructureError(`${where} has a step that is not a mapping`);
    const loc = `${where} step ${index + 1}`;
    const ref = field(step, "uses");
    if (ref !== undefined) {
      if (typeof ref !== "string") throw new StructureError(`${where} has a non-string uses value`);
      const trimmed = ref.trim();
      uses.set(loc, trimmed);
      const actionName = trimmed.split("@", 1)[0]?.toLowerCase() ?? "";
      if (actionName === "actions/checkout" || actionName.endsWith("/checkout")) {
        const withMap = field(step, "with");
        const withRef = isPlainMap(withMap) ? field(withMap, "ref") : undefined;
        checkoutRefs.set(loc, typeof withRef === "string" ? withRef.trim() : "<default>");
      }
      const withMap = field(step, "with");
      const script = isPlainMap(withMap) ? field(withMap, "script") : undefined;
      if (typeof script === "string" && script.trim() !== "") {
        commands.set(`${loc} (script)`, script);
      }
    }
    const run = field(step, "run");
    if (typeof run === "string" && run.trim() !== "") {
      commands.set(loc, run);
    }
  }
}

export function workflowModel(text: string, path: string): WorkflowModel {
  const doc = parseStrictYaml(text);
  if (!isPlainMap(doc)) throw new StructureError("workflow is not a mapping");
  const uses = new Map<string, string>();
  const checkoutRefs = new Map<string, string>();
  const commands = new Map<string, string>();
  if (/(^|\/)action\.ya?ml$/.test(path)) {
    const runs = field(doc, "runs");
    if (runs !== undefined && runs !== null) {
      if (!isPlainMap(runs)) throw new StructureError("runs is not a mapping");
      collectSteps(field(runs, "steps"), "runs", uses, checkoutRefs, commands);
    }
    return { triggers: new Set(), permissions: null, jobs: new Map(), uses, checkoutRefs, commands, shape: maskedShape(doc, true) };
  }
  const jobs = new Map<string, JobModel>();
  const rawJobs = field(doc, "jobs");
  if (rawJobs !== undefined && rawJobs !== null) {
    if (!isPlainMap(rawJobs)) throw new StructureError("jobs is not a mapping");
    for (const [id, job] of Object.entries(rawJobs)) {
      if (!isPlainMap(job)) throw new StructureError(`job ${id} is not a mapping`);
      const reusable = field(job, "uses");
      if (reusable !== undefined) {
        if (typeof reusable !== "string") throw new StructureError(`job ${id} has a non-string uses value`);
        uses.set(`job ${id}`, reusable.trim());
      }
      collectSteps(field(job, "steps"), `job ${id}`, uses, checkoutRefs, commands);
      const secrets = field(job, "secrets");
      jobs.set(id.toLowerCase(), {
        id,
        permissions: parsePermissions(field(job, "permissions"), `job ${id}`),
        secretsInherit: typeof secrets === "string" && secrets.trim().toLowerCase() === "inherit",
      });
    }
  }
  return {
    triggers: parseTriggers(field(doc, "on")),
    permissions: parsePermissions(field(doc, "permissions"), "workflow"),
    jobs,
    uses,
    checkoutRefs,
    commands,
    shape: maskedShape(doc, false),
  };
}

export interface StructuralFinding {
  readonly rule: "SC001" | "SC002" | "SC003" | "SC004" | "SC005" | "SC009" | "SC011" | "SC017" | "SC018" | "SC020";
  readonly severity: "deny" | "review";
  readonly evidence: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST = /@sha256:[0-9a-f]{64}$/;

type EffectiveLevel = PermissionLevel | "default";

function levelOf(perms: Permissions, scope: string): EffectiveLevel {
  if (perms.kind === "default") return "default";
  if (perms.kind === "all") return perms.level;
  return perms.scopes.get(scope) ?? "none";
}

function scopesOf(...perms: Permissions[]): Set<string> {
  const out = new Set<string>(PERMISSION_SCOPE_LIST);
  for (const p of perms) if (p.kind === "scopes") for (const s of p.scopes.keys()) out.add(s);
  return out;
}

function broadened(before: EffectiveLevel, after: EffectiveLevel): boolean {
  if (after === "write") return before !== "write";
  if (after === "default") return before !== "default";
  return false;
}

function describe(perms: Permissions): string {
  if (perms.kind === "default") return "repository default";
  if (perms.kind === "all") return `${perms.level}-all`;
  return `{ ${[...perms.scopes].map(([k, v]) => `${k}: ${v}`).join(", ")} }`;
}

export interface ChangedUsesRef {
  readonly where: string;
  readonly from: string;
  readonly to: string;
}

export interface WorkflowComparison {
  readonly findings: readonly StructuralFinding[];
  readonly isPinOnly: boolean;
  readonly activeTriggers: readonly string[];
  readonly addedTriggers: readonly string[];
  readonly removedTriggers: readonly string[];
  readonly permissionChanges: readonly string[];
  readonly checkoutChanges: readonly { readonly where: string; readonly from: string | null; readonly to: string | null }[];
  readonly commandChanges: readonly { readonly where: string; readonly from: string | null; readonly to: string | null }[];
  readonly addedUsesRefs: readonly { readonly where: string; readonly ref: string; readonly isPinned: boolean }[];
  readonly changedUses: readonly ChangedUsesRef[];
}

function isPinnedUsesRef(ref: string): boolean {
  if (ref.startsWith("./")) return true;
  if (ref.startsWith("docker://")) return DOCKER_DIGEST.test(ref);
  const at = ref.lastIndexOf("@");
  const version = at > 0 ? ref.slice(at + 1) : null;
  return version !== null && FULL_SHA.test(version);
}

export function compareWorkflowsDetailed(before: WorkflowModel | null, after: WorkflowModel, isAction: boolean): WorkflowComparison {
  const out: StructuralFinding[] = [];
  const addedUsesRefs: { where: string; ref: string; isPinned: boolean }[] = [];
  const changedUses: ChangedUsesRef[] = [];
  let changedPinnedExternalUses = 0;
  let hasNonPinUsesChange = false;

  if (before === null) out.push({ rule: "SC011", severity: "review", evidence: isAction ? "action added" : "workflow added" });
  else if (before.shape !== after.shape) out.push({ rule: "SC011", severity: "review", evidence: "workflow changed outside action pin updates" });
  for (const [where, ref] of after.uses) {
    const prior = before?.uses.get(where);
    if (prior === ref) continue;
    const pinned = isPinnedUsesRef(ref);
    addedUsesRefs.push({ where, ref, isPinned: pinned });
    if (prior !== undefined) changedUses.push({ where, from: prior, to: ref });
    if (ref.startsWith("./")) {
      hasNonPinUsesChange = true;
      continue;
    }
    if (ref.startsWith("docker://")) {
      if (!DOCKER_DIGEST.test(ref)) out.push({ rule: "SC003", severity: "deny", evidence: `uses: ${ref} has no sha256 digest` });
      else if (prior !== undefined && isPinnedUsesRef(prior) && maskRef(prior) === maskRef(ref)) changedPinnedExternalUses += 1;
      else hasNonPinUsesChange = true;
      continue;
    }
    const at = ref.lastIndexOf("@");
    const version = at > 0 ? ref.slice(at + 1) : null;
    if (version === null || !FULL_SHA.test(version)) out.push({ rule: "SC003", severity: "deny", evidence: `${where} uses: ${ref}` });
    else if (prior !== undefined && isPinnedUsesRef(prior) && maskRef(prior) === maskRef(ref)) changedPinnedExternalUses += 1;
    else hasNonPinUsesChange = true;
  }

  const checkoutChanges: { where: string; from: string | null; to: string | null }[] = [];
  for (const [where, ref] of after.checkoutRefs) {
    const prior = before?.checkoutRefs.get(where) ?? null;
    if (prior !== ref) checkoutChanges.push({ where, from: prior, to: ref });
  }
  const commandChanges: { where: string; from: string | null; to: string | null }[] = [];
  for (const [where, cmd] of after.commands) {
    const prior = before?.commands.get(where) ?? null;
    if (prior !== cmd) commandChanges.push({ where, from: prior, to: cmd });
  }

  if (isAction) {
    const isPinOnly = before !== null && before.shape === after.shape && changedPinnedExternalUses > 0 && !hasNonPinUsesChange && out.length === 0;
    return {
      findings: out,
      isPinOnly,
      activeTriggers: [],
      addedTriggers: [],
      removedTriggers: [],
      permissionChanges: [],
      checkoutChanges,
      commandChanges,
      addedUsesRefs,
      changedUses,
    };
  }

  const beforeTriggers = before?.triggers ?? new Set<string>();
  const addedTriggers: string[] = [];
  const removedTriggers: string[] = [];
  for (const trigger of after.triggers) {
    if (beforeTriggers.has(trigger)) continue;
    addedTriggers.push(trigger);
    if (trigger === "pull_request_target") out.push({ rule: "SC005", severity: "deny", evidence: `on: ${trigger} added` });
    else if (trigger === "workflow_run") out.push({ rule: "SC005", severity: "review", evidence: `on: ${trigger} added` });
  }
  for (const trigger of beforeTriggers) {
    if (!after.triggers.has(trigger)) removedTriggers.push(trigger);
  }

  const permissionChanges: string[] = [];
  const none: Permissions = { kind: "all", level: "none" };
  const defaultPerms: Permissions = { kind: "default" };
  const beforeTop = before === null ? none : (before.permissions ?? defaultPerms);
  const afterTop = after.permissions ?? defaultPerms;
  const jobIds = new Set([...after.jobs.keys()]);
  const check = (label: string, from: Permissions, to: Permissions) => {
    const grew = [...scopesOf(from, to)].filter((s) => broadened(levelOf(from, s), levelOf(to, s)));
    if (grew.length > 0) {
      const evidence = `${label} permissions ${describe(from)} -> ${describe(to)} (${grew.join(", ")})`;
      permissionChanges.push(evidence);
      out.push({ rule: "SC004", severity: "deny", evidence });
    }
  };
  if (jobIds.size === 0) check("workflow", beforeTop, afterTop);
  for (const id of jobIds) {
    const job = after.jobs.get(id);
    if (job === undefined) continue;
    const prior = before?.jobs.get(id);
    const from = prior !== undefined ? (prior.permissions ?? beforeTop) : beforeTop;
    check(`job ${job.id}`, from, job.permissions ?? afterTop);
    if (job.secretsInherit && !(prior?.secretsInherit ?? false)) {
      const evidence = `job ${job.id} now inherits all secrets`;
      permissionChanges.push(evidence);
      out.push({ rule: "SC004", severity: "review", evidence });
    }
  }
  const isPinOnly = before !== null && before.shape === after.shape && changedPinnedExternalUses > 0 && !hasNonPinUsesChange && out.length === 0;
  return {
    findings: out,
    isPinOnly,
    activeTriggers: [...after.triggers].sort(),
    addedTriggers: addedTriggers.sort(),
    removedTriggers: removedTriggers.sort(),
    permissionChanges,
    checkoutChanges,
    commandChanges,
    addedUsesRefs,
    changedUses,
  };
}

export function compareWorkflows(before: WorkflowModel | null, after: WorkflowModel, isAction: boolean): StructuralFinding[] {
  return [...compareWorkflowsDetailed(before, after, isAction).findings];
}

export const DEPENDENCY_TYPES = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
export type DependencyType = (typeof DEPENDENCY_TYPES)[number];
export type DependencyMap = ReadonlyMap<string, string>;

export interface ManifestModel {
  readonly deps: Readonly<Record<DependencyType, DependencyMap>>;
  readonly resolutions: DependencyMap;
  readonly scripts: ReadonlyMap<string, string>;
  readonly rest: string;
}

const LIFECYCLE_SCRIPTS = new Set([
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
]);
/**
 * Root manifests run `prepublish` and `preprepare`/`prepare`/`postprepare` on `npm ci` and
 * argument-free `npm install`. Registry tarballs do not run `prepare` on install.
 */
const REPO_LIFECYCLE_SCRIPTS = new Set([
  ...LIFECYCLE_SCRIPTS,
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
]);

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function stringMap(value: unknown, where: string): Map<string, string> {
  const out = new Map<string, string>();
  if (value === undefined) return out;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StructureError(`${where} is not an object`);
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") throw new StructureError(`${where}.${k} is not a string`);
    out.set(k, v);
  }
  return out;
}

function parseJsonObject(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new StructureError(`${what} is not valid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StructureError(`${what} is not a JSON object`);
  return value as Record<string, unknown>;
}

function assertNoDuplicateJsonKeys(text: string, what: string): void {
  const stack: Set<string>[] = [];
  const pattern = /"(?:[^"\\]|\\.)*"\s*:|[{}[\]]|"(?:[^"\\]|\\.)*"/g;
  const kinds: string[] = [];
  for (const m of text.matchAll(pattern)) {
    const token = m[0];
    if (token === "{") {
      stack.push(new Set());
      kinds.push("{");
    } else if (token === "[") kinds.push("[");
    else if (token === "}") {
      stack.pop();
      kinds.pop();
    } else if (token === "]") kinds.pop();
    else if (token.endsWith(":") && kinds[kinds.length - 1] === "{") {
      const key = JSON.parse(token.slice(0, -1).trim()) as string;
      const seen = stack[stack.length - 1];
      if (seen?.has(key)) throw new StructureError(`${what} has duplicate key ${JSON.stringify(key)}`);
      seen?.add(key);
    }
  }
}

export function manifestModel(text: string): ManifestModel {
  assertNoDuplicateJsonKeys(text, "package.json");
  const json = parseJsonObject(text, "package.json");
  const deps = Object.fromEntries(DEPENDENCY_TYPES.map((t) => [t, stringMap(json[t], t)])) as unknown as Record<DependencyType, DependencyMap>;
  const resolutions = stringMap(json.resolutions, "resolutions");
  const scripts = stringMap(json.scripts, "scripts");
  const rest: Record<string, unknown> = { ...json };
  for (const t of DEPENDENCY_TYPES) delete rest[t];
  delete rest.resolutions;
  delete rest.scripts;
  return { deps, resolutions, scripts, rest: canonicalJson(rest) };
}

export interface ManifestDelta {
  readonly bumps: readonly { readonly type: DependencyType | "resolutions"; readonly name: string; readonly from: string; readonly to: string }[];
  readonly findings: readonly StructuralFinding[];
}

const PLAIN_SEMVER_RANGE = /^(?:[~^]|>=?|<=?|=)?v?\d+(?:\.\d+(?:\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?$/;

export function compareManifests(before: ManifestModel | null, after: ManifestModel, scope: "repo" | "dependency" = "repo"): ManifestDelta {
  const lifecycleScripts = scope === "repo" ? REPO_LIFECYCLE_SCRIPTS : LIFECYCLE_SCRIPTS;
  const findings: StructuralFinding[] = [];
  const bumps: ManifestDelta["bumps"][number][] = [];
  for (const [name, value] of after.scripts) {
    if (!lifecycleScripts.has(name)) continue;
    const prior = before?.scripts.get(name);
    if (prior !== value) findings.push({ rule: "SC001", severity: "deny", evidence: `scripts.${name}: ${value}` });
  }
  const otherScripts = (m: ManifestModel | null) =>
    canonicalJson(Object.fromEntries([...(m?.scripts ?? new Map<string, string>())].filter(([k]) => !lifecycleScripts.has(k))));
  if (before === null) {
    findings.push({ rule: "SC020", severity: "review", evidence: "package.json added" });
    return { bumps, findings };
  }
  if (otherScripts(before) !== otherScripts(after)) findings.push({ rule: "SC020", severity: "review", evidence: "scripts changed" });
  if (before.rest !== after.rest) findings.push({ rule: "SC020", severity: "review", evidence: "package.json fields outside dependencies changed" });
  for (const type of [...DEPENDENCY_TYPES, "resolutions"] as const) {
    const beforeRanges = type === "resolutions" ? before.resolutions : before.deps[type];
    const afterRanges = type === "resolutions" ? after.resolutions : after.deps[type];
    for (const [name, range] of afterRanges) {
      const prior = beforeRanges.get(name);
      if (prior === undefined) findings.push({ rule: "SC020", severity: "review", evidence: `${type}.${name} added at ${range}` });
      else if (prior !== range) {
        if (
          type === "resolutions" &&
          (!NPM_PACKAGE_NAME.test(name) || !PLAIN_SEMVER_RANGE.test(prior.trim()) || !PLAIN_SEMVER_RANGE.test(range.trim()))
        ) {
          findings.push({ rule: "SC020", severity: "review", evidence: `${type}.${name} changed from ${prior} to ${range}` });
        } else {
          bumps.push({ type, name, from: prior, to: range });
        }
      }
    }
    for (const [name, range] of beforeRanges) {
      if (!afterRanges.has(name)) findings.push({ rule: "SC020", severity: "review", evidence: `${type}.${name} removed (was ${range})` });
    }
  }
  return { bumps, findings };
}

export interface LockEntry {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly resolved: string | null;
  readonly resolutionType?: string | null;
  readonly integrity: string | null;
  readonly checksum: string | null;
  readonly installScript: boolean;
  readonly meta: unknown;
}

export interface LockModel {
  readonly format: "package-lock" | "bun" | "yarn-berry" | "yarn-classic" | "pnpm";
  readonly entries: ReadonlyMap<string, LockEntry>;
  readonly roots: ReadonlyMap<string, Readonly<Partial<Record<DependencyType, DependencyMap>>>>;
  readonly rootStyle: "typed" | "merged" | "none";
  readonly other: string;
  readonly issues: readonly string[];
  readonly resolutions?: Readonly<Record<string, string>>;
  readonly overrides?: ReadonlyMap<string, string>;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function typedDeps(record: Record<string, unknown>, where: string, types: readonly DependencyType[] = DEPENDENCY_TYPES) {
  const out: Partial<Record<DependencyType, DependencyMap>> = {};
  for (const t of types) {
    if (record[t] !== undefined) out[t] = stringMap(record[t], `${where}.${t}`);
  }
  return out;
}

const NPM_META_FIELDS = [
  "name",
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bundleDependencies",
  "bin",
  "os",
  "cpu",
  "libc",
  "link",
  "inBundle",
] as const;

function pick(record: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) if (record[f] !== undefined) out[f] = record[f];
  return out;
}

function stripFields(record: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out = { ...record };
  for (const f of fields) delete out[f];
  return out;
}

function npmModel(text: string): LockModel {
  assertNoDuplicateJsonKeys(text, "package-lock.json");
  const json = parseJsonObject(text, "package-lock.json");
  const version = json.lockfileVersion;
  if (version !== 2 && version !== 3) throw new StructureError(`package-lock lockfileVersion ${String(version)} is not supported`);
  const packages = json.packages;
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) throw new StructureError("package-lock has no packages object");
  const entries = new Map<string, LockEntry>();
  const roots = new Map<string, Partial<Record<DependencyType, DependencyMap>>>();
  const rootRest: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(packages as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new StructureError(`packages[${key}] is not an object`);
    const pkg = raw as Record<string, unknown>;
    if (key === "" || !key.includes("node_modules/")) {
      roots.set(key, typedDeps(pkg, `packages[${JSON.stringify(key)}]`));
      rootRest[key] = stripFields(pkg, DEPENDENCY_TYPES);
      continue;
    }
    const link = pkg.link === true;
    const entryVersion = link ? `link:${str(pkg.resolved) ?? ""}` : str(pkg.version);
    if (entryVersion === null) throw new StructureError(`packages[${key}] has no version`);
    entries.set(key, {
      key,
      name: str(pkg.name) ?? nameFromPackageLockKey(key),
      version: entryVersion,
      resolved: link ? null : str(pkg.resolved),
      integrity: str(pkg.integrity),
      checksum: null,
      installScript: pkg.hasInstallScript === true,
      meta: pick(pkg, NPM_META_FIELDS),
    });
  }
  const issues: string[] = [];
  const walk = (deps: unknown, prefix: string) => {
    if (deps === undefined) return;
    if (typeof deps !== "object" || deps === null) throw new StructureError("legacy dependencies is not an object");
    for (const [name, raw] of Object.entries(deps as Record<string, unknown>)) {
      const dep = raw as Record<string, unknown>;
      const path = `${prefix}node_modules/${name}`;
      const entry = entries.get(path);
      const legacyVersion = str(dep.version);
      if (entry === undefined) {
        if (legacyVersion?.startsWith("file:") !== true) issues.push(`legacy dependencies entry ${path} has no packages entry`);
      } else {
        if (legacyVersion !== null && !/^(?:file:|npm:)/.test(legacyVersion) && legacyVersion !== entry.version) {
          issues.push(`legacy ${path} version ${legacyVersion} disagrees with ${entry.version}`);
        }
        const legacyResolved = str(dep.resolved);
        if (legacyResolved !== null && entry.resolved !== null && legacyResolved !== entry.resolved) issues.push(`legacy ${path} resolved disagrees`);
        const legacyIntegrity = str(dep.integrity);
        if (legacyIntegrity !== null && entry.integrity !== null && legacyIntegrity !== entry.integrity) issues.push(`legacy ${path} integrity disagrees`);
      }
      walk(dep.dependencies, `${path}/`);
    }
  };
  walk(json.dependencies, "");
  const other = canonicalJson({ ...stripFields(json, ["packages", "dependencies"]), roots: rootRest });
  return { format: "package-lock", entries, roots, rootStyle: "typed", other, issues };
}

function splitSpec(spec: string): { name: string; version: string } {
  const parts = splitPackageSpec(spec);
  if (parts === null) throw new StructureError(`package spec ${spec} has no version`);
  return parts;
}

function bunModel(text: string): LockModel {
  let json: unknown;
  try {
    json = Bun.JSONC.parse(text);
  } catch {
    throw new StructureError("bun.lock is not valid JSONC");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new StructureError("bun.lock is not an object");
  const record = json as Record<string, unknown>;
  const entries = new Map<string, LockEntry>();
  const roots = new Map<string, Partial<Record<DependencyType, DependencyMap>>>();
  const rootRest: Record<string, unknown> = {};
  const workspaces = record.workspaces;
  if (typeof workspaces !== "object" || workspaces === null || Array.isArray(workspaces)) throw new StructureError("bun.lock has no workspaces object");
  for (const [path, raw] of Object.entries(workspaces as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new StructureError(`workspaces[${path}] is not an object`);
    roots.set(path, typedDeps(raw as Record<string, unknown>, `workspaces[${JSON.stringify(path)}]`));
    rootRest[path] = stripFields(raw as Record<string, unknown>, DEPENDENCY_TYPES);
  }
  const packages = record.packages ?? {};
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) throw new StructureError("bun.lock packages is not an object");
  for (const [key, raw] of Object.entries(packages as Record<string, unknown>)) {
    if (!Array.isArray(raw) || typeof raw[0] !== "string") throw new StructureError(`bun.lock packages[${key}] is not a tuple`);
    const { name, version } = splitSpec(raw[0]);
    const integrity = [...raw].reverse().find((v): v is string => typeof v === "string" && /^sha\d+-/.test(v)) ?? null;
    const registry = raw.length >= 4 && typeof raw[1] === "string" && raw[1] !== "" ? raw[1] : null;
    // npm tuples are [spec, registry, info, integrity]. Other shapes keep everything after the spec.
    const meta = raw.length === 4 && typeof raw[3] === "string" ? raw[2] : raw.slice(1).filter((v) => v !== integrity);
    entries.set(key, { key, name, version, resolved: registry, integrity, checksum: null, installScript: false, meta });
  }
  const other = canonicalJson({ ...stripFields(record, ["packages", "workspaces"]), workspaces: rootRest });
  return { format: "bun", entries, roots, rootStyle: "typed", other, issues: [] };
}

function yarnBerryModel(doc: PlainMap): LockModel {
  const entries = new Map<string, LockEntry>();
  const roots = new Map<string, Partial<Record<DependencyType, DependencyMap>>>();
  const otherParts: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(doc)) {
    if (key === "__metadata") {
      otherParts[key] = raw;
      continue;
    }
    if (!isPlainMap(raw)) throw new StructureError(`yarn.lock entry ${key} is not a mapping`);
    const resolution = str(field(raw, "resolution"));
    const version = str(field(raw, "version"));
    if (resolution === null || version === null) throw new StructureError(`yarn.lock entry ${key} has no resolution or version`);
    const ws = /@workspace:(.*)$/.exec(resolution);
    if (ws) {
      const dir = ws[1] === "." ? "" : (ws[1] ?? "");
      const deps = new Map<string, string>();
      for (const t of ["dependencies", "peerDependencies"]) {
        const m = field(raw, t.toLowerCase());
        if (m !== undefined) for (const [n, r] of stringMap(m, `${key}.${t}`)) deps.set(n, r.replace(/^npm:/, ""));
      }
      roots.set(dir, { dependencies: deps });
      otherParts[key] = { ...raw, dependencies: undefined, peerDependencies: undefined };
      continue;
    }
    entries.set(key, {
      key,
      name: splitSpec(resolution).name,
      version,
      resolved: resolution,
      integrity: null,
      checksum: str(field(raw, "checksum")),
      installScript: false,
      meta: Object.fromEntries(Object.entries(raw).filter(([k]) => !["version", "resolution", "checksum"].includes(k.toLowerCase()))),
    });
  }
  return { format: "yarn-berry", entries, roots, rootStyle: "merged", other: canonicalJson(otherParts), issues: [] };
}

function unquote(text: string): string {
  const t = text.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return JSON.parse(t) as string;
  return t;
}

function yarnClassicModel(text: string): LockModel {
  const entries = new Map<string, LockEntry>();
  const issues: string[] = [];
  let current: { key: string; fields: Map<string, string>; sections: string[] } | null = null;
  let inSection = false;
  let section = "";
  const flush = () => {
    if (current === null) return;
    const version = current.fields.get("version");
    if (version === undefined) throw new StructureError(`yarn.lock entry ${current.key} has no version`);
    const selectors = splitYarnSelectors(current.key);
    if (selectors === null || selectors.some((selector) => splitPackageSpec(selector) === null)) {
      throw new StructureError(`yarn.lock entry ${current.key} has invalid selectors`);
    }
    const names = yarnSelectorTargets(selectors);
    if (names.size > 1) issues.push(`yarn.lock entry ${current.key} resolves to multiple packages`);
    entries.set(current.key, {
      key: current.key,
      name: [...names].sort().join("|"),
      version,
      resolved: current.fields.get("resolved") ?? null,
      integrity: current.fields.get("integrity") ?? null,
      checksum: null,
      installScript: false,
      meta: [...current.sections].sort(),
    });
  };
  for (const [index, line] of text.replace(/\r\n/g, "\n").split("\n").entries()) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      if (!line.endsWith(":")) throw new StructureError(`yarn.lock line ${index + 1} is not an entry header`);
      flush();
      const key = line.slice(0, -1);
      if (entries.has(key)) throw new StructureError(`yarn.lock has duplicate entry ${key}`);
      current = { key, fields: new Map(), sections: [] };
      inSection = false;
      continue;
    }
    if (current === null) throw new StructureError(`yarn.lock line ${index + 1} is outside an entry`);
    if (line.startsWith("    ")) {
      if (!inSection) throw new StructureError(`yarn.lock line ${index + 1} is nested outside a section`);
      current.sections.push(`${section} ${line.trim()}`);
      continue;
    }
    const m = /^ {2}(\S+)(?: (.+))?$/.exec(line);
    if (!m) throw new StructureError(`yarn.lock line ${index + 1} is not a field`);
    const key = m[1] ?? "";
    if (m[2] === undefined) {
      if (!key.endsWith(":")) throw new StructureError(`yarn.lock line ${index + 1} has no value`);
      inSection = true;
      section = key;
      continue;
    }
    inSection = false;
    if (current.fields.has(key)) throw new StructureError(`yarn.lock entry ${current.key} repeats ${key}`);
    current.fields.set(key, unquote(m[2]));
  }
  flush();
  return { format: "yarn-classic", entries, roots: new Map(), rootStyle: "none", other: "", issues };
}

function pnpmKey(key: string): { name: string; version: string } {
  const bare = key.replace(/^\//, "").replace(/\(.*$/, "");
  return splitSpec(bare);
}

const PNPM_HEADER_TOP_KEYS = new Set([
  "lockfileversion",
  "settings",
  "importers",
  "packages",
  "snapshots",
  "time",
  "catalogs",
]);
const PNPM_HEADER_IMPORTER_KEYS = new Set(["configdependencies", "packagemanagerdependencies"]);

function isPnpmHeaderDoc(doc: PlainMap): boolean {
  const versionText = str(field(doc, "lockfileversion"));
  if (versionText === null || Number.parseFloat(versionText) < 6) return false;
  for (const key of Object.keys(doc)) {
    if (!PNPM_HEADER_TOP_KEYS.has(key.toLowerCase())) return false;
  }
  const importers = field(doc, "importers");
  if (!isPlainMap(importers)) return false;
  let sawHeaderDeps = false;
  for (const raw of Object.values(importers)) {
    if (!isPlainMap(raw)) return false;
    for (const k of Object.keys(raw)) {
      if (!PNPM_HEADER_IMPORTER_KEYS.has(k.toLowerCase())) return false;
      sawHeaderDeps = true;
    }
  }
  return sawHeaderDeps;
}

function pnpmModel(doc: PlainMap, headerDoc?: PlainMap): LockModel {
  const versionText = str(field(doc, "lockfileversion"));
  if (versionText === null || Number.parseFloat(versionText) < 6) throw new StructureError(`pnpm lockfileVersion ${String(versionText)} is not supported`);
  const entries = new Map<string, LockEntry>();
  const packages = field(doc, "packages") ?? {};
  if (!isPlainMap(packages)) throw new StructureError("pnpm packages is not a mapping");
  const snapshots = field(doc, "snapshots") ?? {};
  if (!isPlainMap(snapshots)) throw new StructureError("pnpm snapshots is not a mapping");
  const snapshotsByPackage = new Map<string, Record<string, Plain>>();
  for (const [snapKey, snap] of Object.entries(snapshots)) {
    const base = snapKey.replace(/^\//, "").replace(/\(.*$/, "");
    if (!Object.hasOwn(packages, base) && !Object.hasOwn(packages, `/${base}`)) {
      throw new StructureError(`pnpm snapshot ${snapKey} has no packages entry`);
    }
    const group = snapshotsByPackage.get(base) ?? {};
    group[snapKey] = snap;
    snapshotsByPackage.set(base, group);
  }
  for (const [key, raw] of Object.entries(packages)) {
    if (!isPlainMap(raw)) throw new StructureError(`pnpm packages[${key}] is not a mapping`);
    const { name, version } = pnpmKey(key);
    const resolution = field(raw, "resolution");
    const res = isPlainMap(resolution) ? resolution : {};
    const resType = str(field(res, "type"));
    const resTarball = str(field(res, "tarball"));
    const resRepo = str(field(res, "repo"));
    const resDir = str(field(res, "directory"));
    entries.set(key, {
      key,
      name,
      version: str(field(raw, "version")) ?? version,
      resolved: resTarball ?? resRepo ?? (resDir !== null ? `file:${resDir}` : null),
      resolutionType: resType ?? (resRepo !== null ? "git" : resDir !== null ? "directory" : null),
      integrity: str(field(res, "integrity")),
      checksum: null,
      installScript: str(field(raw, "requiresbuild")) === "true",
      meta: {
        entry: Object.fromEntries(Object.entries(raw).filter(([k]) => !["resolution", "version"].includes(k.toLowerCase()))),
        snapshots: snapshotsByPackage.get(key.replace(/^\//, "")) ?? {},
      },
    });
  }
  const roots = new Map<string, Partial<Record<DependencyType, DependencyMap>>>();
  const resolutions: Record<string, string> = {};
  const issues: string[] = [];
  const importers = field(doc, "importers") ?? {};
  if (!isPlainMap(importers)) throw new StructureError("pnpm importers is not a mapping");
  const packageIds = new Set([...entries.values()].map((e) => `${e.name}@${e.version}`));
  for (const [dir, raw] of Object.entries(importers)) {
    if (!isPlainMap(raw)) throw new StructureError(`pnpm importers[${dir}] is not a mapping`);
    const typed: Partial<Record<DependencyType, DependencyMap>> = {};
    for (const t of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
      const deps = field(raw, t.toLowerCase());
      if (deps === undefined) continue;
      if (!isPlainMap(deps)) throw new StructureError(`pnpm importers[${dir}].${t} is not a mapping`);
      const map = new Map<string, string>();
      for (const [name, spec] of Object.entries(deps)) {
        if (!isPlainMap(spec)) throw new StructureError(`pnpm importers[${dir}].${t}.${name} is not a mapping`);
        const specifier = str(field(spec, "specifier"));
        const resolved = str(field(spec, "version"));
        if (specifier === null || resolved === null) throw new StructureError(`pnpm importers[${dir}].${t}.${name} is incomplete`);
        map.set(name, specifier);
        resolutions[`${dir}\0${t}\0${name}`] = resolved;
        const bare = resolved.replace(/\(.*$/, "");
        if (!bare.startsWith("link:") && !packageIds.has(`${name}@${bare}`)) issues.push(`importer ${dir} ${name}@${bare} has no packages entry`);
        const locator = `${name}@${resolved}`;
        // pnpm 9 keeps the install graph in snapshots. Earlier formats keep it in packages.
        const graph = Number.parseFloat(versionText) >= 9 ? snapshots : packages;
        if (!bare.startsWith("link:") && packageIds.has(`${name}@${bare}`) && !Object.hasOwn(graph, locator) && !Object.hasOwn(graph, `/${locator}`)) {
          issues.push(`importer ${dir} ${locator} has no snapshot`);
        }
      }
      typed[t] = map;
    }
    roots.set(dir === "." ? "" : dir, typed);
  }
  const otherParts: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(doc)) {
    const lower = key.toLowerCase();
    if (lower === "packages" || lower === "importers" || lower === "snapshots") continue;
    otherParts[key] = value;
  }
  if (headerDoc !== undefined) {
    otherParts.__pnpmHeaderDoc = headerDoc;
  }
  const overrides = new Map<string, string>();
  const rawOverrides = field(doc, "overrides");
  if (isPlainMap(rawOverrides)) {
    for (const [key, value] of Object.entries(rawOverrides)) {
      if (typeof value === "string") overrides.set(key, value);
    }
  }
  return { format: "pnpm", entries, roots, rootStyle: "typed", other: canonicalJson(otherParts), issues, resolutions, overrides };
}

export function lockModel(path: string, text: string): LockModel {
  const format = lockfileFormat(path);
  if (format === "package-lock") return npmModel(text);
  if (format === "bun") return bunModel(text);
  if (format === "pnpm") {
    const docs = parseStrictYamlDocs(text);
    if (docs.length === 1) {
      const doc = docs[0];
      if (!isPlainMap(doc)) throw new StructureError("pnpm-lock.yaml is not a mapping");
      return pnpmModel(doc);
    }
    if (docs.length === 2) {
      const [header, main] = docs;
      if (!isPlainMap(header) || !isPlainMap(main)) throw new StructureError("pnpm-lock.yaml documents must be mappings");
      if (!isPnpmHeaderDoc(header)) throw new StructureError("pnpm-lock.yaml has an unexpected second YAML document");
      return pnpmModel(main, header);
    }
    throw new StructureError(`expected one YAML document, found ${docs.length}`);
  }
  if (format === "yarn") {
    if (/^__metadata:/m.test(text)) {
      const doc = parseStrictYaml(text);
      if (!isPlainMap(doc)) throw new StructureError("yarn.lock is not a mapping");
      return yarnBerryModel(doc);
    }
    return yarnClassicModel(text);
  }
  throw new StructureError(`${path} is not a text lockfile`);
}

export interface LockDelta {
  readonly bumps: readonly LockBump[];
  readonly added: readonly LockAdded[];
  readonly artifactChanged: readonly LockIssue[];
  readonly ambiguous: readonly LockIssue[];
  readonly urls: readonly LockUrl[];
  readonly installScripts: readonly LockIssue[];
  readonly otherChanged: boolean;
  readonly newIssues: readonly string[];
  readonly changedRoots: readonly string[];
  readonly droppedYarnAliases: readonly DroppedYarnAlias[];
}

export interface DroppedYarnAlias {
  readonly selector: string;
  readonly alias: string;
  readonly range: string;
}

export function yarnClassicSelectors(model: LockModel): Set<string> {
  const out = new Set<string>();
  if (model.format !== "yarn-classic") return out;
  for (const key of model.entries.keys()) for (const selector of splitYarnSelectors(key) ?? []) out.add(selector);
  return out;
}

function droppedYarnAliases(before: LockModel | null, after: LockModel): DroppedYarnAlias[] {
  if (before === null || after.format !== "yarn-classic" || before.format !== "yarn-classic") return [];
  const kept = yarnClassicSelectors(after);
  const out: DroppedYarnAlias[] = [];
  for (const selector of yarnClassicSelectors(before)) {
    if (kept.has(selector)) continue;
    const spec = splitPackageSpec(selector);
    if (spec === null || parseNpmAlias(spec.version) === null) continue;
    out.push({ selector, alias: spec.name, range: spec.version });
  }
  return out;
}

function unbump(value: unknown, bumps: readonly { name: string; from: string; to: string }[], only?: string): unknown {
  const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const swapString = (text: string, key?: string) => {
    let out = text;
    for (const b of bumps) {
      if (out.includes(`${b.name}@${b.to}`)) {
        const ref = new RegExp(`(^|[^\\w@/.-])${escape(b.name)}@${escape(b.to)}(?![\\w.+-])`, "g");
        out = out.replace(ref, (_m, lead: string) => `${lead}${b.name}@${b.from}`);
      }
      const owner = key ?? only;
      if (owner === b.name && (out === b.to || out.startsWith(`${b.to}(`))) out = `${b.from}${out.slice(b.to.length)}`;
    }
    return out;
  };
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return swapString(v, key);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (typeof v === "object" && v !== null) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [swapString(k), walk(x, k)]));
    }
    return v;
  };
  return walk(value);
}

function sameRoot(a: Readonly<Partial<Record<DependencyType, DependencyMap>>> | undefined, b: Readonly<Partial<Record<DependencyType, DependencyMap>>> | undefined): boolean {
  const norm = (r: typeof a) =>
    canonicalJson(Object.fromEntries(Object.entries(r ?? {}).map(([t, m]) => [t, Object.fromEntries([...(m ?? new Map<string, string>())])])));
  return norm(a) === norm(b);
}

const EDGE_FIELDS: readonly string[] = ["dependencies", "optionalDependencies", "peerDependencies"];

function declaredNames(meta: unknown): Set<string> {
  const names = new Set<string>();
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return names;
  for (const f of EDGE_FIELDS) {
    const m = (meta as Record<string, unknown>)[f];
    if (typeof m === "object" && m !== null && !Array.isArray(m)) for (const n of Object.keys(m)) names.add(n);
  }
  return names;
}

function declaredRanges(meta: unknown): Map<string, string> {
  const ranges = new Map<string, string>();
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return ranges;
  for (const f of EDGE_FIELDS) {
    const m = (meta as Record<string, unknown>)[f];
    if (typeof m === "object" && m !== null && !Array.isArray(m)) for (const [n, r] of Object.entries(m)) ranges.set(n, `${f}\0${JSON.stringify(r)}`);
  }
  return ranges;
}

function rootNames(root: Readonly<Partial<Record<DependencyType, DependencyMap>>> | undefined): Set<string> {
  const names = new Set<string>();
  for (const m of Object.values(root ?? {})) for (const n of m?.keys() ?? []) names.add(n);
  return names;
}

function danglingReferences(model: LockModel, names: ReadonlySet<string>): string[] {
  if (names.size === 0) return [];
  const provided = new Set<string>();
  const wanted = new Set<string>();
  const want = (name: string, ref: string) => {
    const target = parseNpmAlias(ref)?.name;
    if (names.has(name) || (target !== undefined && names.has(target))) wanted.add(`${name}@${ref}`);
  };
  if (model.format === "pnpm") {
    for (const e of model.entries.values()) {
      provided.add(e.key.replace(/^\//, ""));
      const meta = e.meta as { entry?: Record<string, unknown>; snapshots?: Record<string, unknown> } | null;
      const sources: unknown[] = [meta?.entry, ...Object.values(meta?.snapshots ?? {})];
      for (const k of Object.keys(meta?.snapshots ?? {})) provided.add(k.replace(/^\//, ""));
      for (const src of sources) {
        if (typeof src !== "object" || src === null) continue;
        for (const f of ["dependencies", "optionalDependencies"]) {
          const deps = (src as Record<string, unknown>)[f];
          if (typeof deps !== "object" || deps === null) continue;
          for (const [n, v] of Object.entries(deps)) if (typeof v === "string" && !/^(?:link:|file:|npm:)/.test(v)) want(n, v);
        }
      }
    }
  } else {
    for (const e of model.entries.values()) {
      for (const d of splitYarnSelectors(e.key) ?? []) provided.add(d);
      if (Array.isArray(e.meta)) {
        for (const line of e.meta) {
          const m = typeof line === "string" ? /^(?:dependencies|optionalDependencies):\s+("?)([^"\s]+)\1\s+("?)(.*)\3$/.exec(line) : null;
          if (m?.[2] !== undefined && m[4] !== undefined) want(m[2], m[4]);
        }
      } else if (typeof e.meta === "object" && e.meta !== null) {
        for (const f of ["dependencies", "optionalDependencies"]) {
          const deps = (e.meta as Record<string, unknown>)[f];
          if (typeof deps !== "object" || deps === null) continue;
          for (const [n, r] of Object.entries(deps)) if (typeof r === "string") want(n, r);
        }
      }
    }
    for (const root of model.roots.values()) for (const m of Object.values(root)) for (const [n, r] of m ?? []) want(n, r);
  }
  // Yarn Berry keys carry the npm: protocol that older lockfiles leave off the dependency range.
  return [...wanted].filter((ref) => {
    if (provided.has(ref)) return false;
    return model.format !== "yarn-berry" || !provided.has(ref.replace(/@(?!npm:)([^@]*)$/, "@npm:$1"));
  }).sort();
}

function bunSegments(key: string): string[] {
  const parts = key.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] ?? "";
    if (p.startsWith("@") && i + 1 < parts.length) {
      out.push(`${p}/${parts[i + 1] ?? ""}`);
      i++;
    } else out.push(p);
  }
  return out;
}

function resolutionCandidates(format: LockModel["format"], from: string, name: string): string[] {
  const out: string[] = [];
  if (format === "bun") {
    const segs = from === "" ? [] : bunSegments(from);
    for (let n = segs.length; n >= 0; n--) out.push([...segs.slice(0, n), name].join("/"));
    return out;
  }
  let base = from;
  for (;;) {
    out.push(base === "" ? `node_modules/${name}` : `${base}/node_modules/${name}`);
    if (base === "") return out;
    const cut = base.lastIndexOf("/node_modules/");
    base = cut === -1 ? "" : base.slice(0, cut);
  }
}

function resolveFrom(model: LockModel, from: string, name: string): LockEntry | null {
  for (const key of resolutionCandidates(model.format, from, name)) {
    const hit = model.entries.get(key);
    if (hit !== undefined) return hit;
  }
  return null;
}

function resolutionChanges(before: LockModel, after: LockModel, dependents: ReadonlyArray<readonly [string, string, Set<string>]>, bumps: readonly LockBump[]): string[] {
  const issues: string[] = [];
  const memo = new Map<string, boolean>();
  const equivalent = (was: LockEntry, now: LockEntry): boolean => {
    const key = `${was.key}\0${now.key}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    memo.set(key, true);
    let ok = sameArtifact(was, now, after.format) && canonicalJson(was.meta) === canonicalJson(now.meta);
    for (const name of ok ? declaredNames(now.meta) : []) {
      if (!explained(name, was.key, now.key)) {
        ok = false;
        break;
      }
    }
    memo.set(key, ok);
    return ok;
  };
  const explained = (name: string, fromKey: string, toKey: string): boolean => {
    const was = resolveFrom(before, fromKey, name);
    const now = resolveFrom(after, toKey, name);
    if (was === null || now === null) return was === now;
    if (was.key === now.key) return true;
    if (bumps.some((b) => b.key === now.key && b.name === name && b.from === was.version && b.to === now.version && b.fromIntegrity === was.integrity && b.toIntegrity === now.integrity)) {
      return true;
    }
    return equivalent(was, now);
  };
  for (const [fromKey, toKey, names] of dependents) {
    for (const name of names) {
      if (explained(name, fromKey, toKey)) continue;
      const was = resolveFrom(before, fromKey, name);
      const now = resolveFrom(after, toKey, name);
      issues.push(`${toKey || "."} ${name} now resolves to ${now?.version ?? "nothing"} at ${now?.key ?? "no entry"} instead of ${was?.version ?? "nothing"} at ${was?.key ?? "no entry"}`);
    }
  }
  return issues;
}

function stripPeerSuffix(version: string): string {
  const idx = version.indexOf("(");
  return idx === -1 ? version : version.slice(0, idx);
}

interface PeerBinding {
  readonly name: string;
  readonly bare: string;
  readonly nested: string;
}

function parsePeerBindings(suffix: string): PeerBinding[] | null {
  const out: PeerBinding[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < suffix.length; i++) {
    const ch = suffix[i]!;
    if (ch === "(") {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return null;
      if (depth === 0 && start !== -1) {
        const inner = suffix.slice(start, i);
        const bareSpec = stripPeerSuffix(inner);
        const nested = inner.slice(bareSpec.length);
        const at = bareSpec.indexOf("@", bareSpec.startsWith("@") ? 1 : 0);
        if (at <= 0) return null;
        out.push({ name: bareSpec.slice(0, at), bare: bareSpec.slice(at + 1), nested });
        start = -1;
      }
    } else if (depth === 0 && ch.trim() !== "") {
      return null;
    }
  }
  if (depth !== 0) return null;
  return out;
}

function pnpmPeerSuffixes(entry: LockEntry): string[] {
  const suffix = (k: string) => k.replace(/^\//, "").replace(/^[^(]*/, "");
  const snaps = (entry.meta as { snapshots?: Record<string, unknown> } | null)?.snapshots ?? {};
  return [suffix(entry.key), ...Object.keys(snaps).map(suffix)].sort();
}

function pnpmPeerSuffixCompatible(oldSuffix: string, unbumpedNewSuffix: string, knownPackageIds: ReadonlySet<string>): boolean {
  if (oldSuffix === unbumpedNewSuffix) return true;
  const oldBindings = parsePeerBindings(oldSuffix);
  const newBindings = parsePeerBindings(unbumpedNewSuffix);
  if (oldBindings === null || newBindings === null) return false;
  const oldByName = new Map<string, PeerBinding[]>();
  for (const b of oldBindings) oldByName.set(b.name, [...(oldByName.get(b.name) ?? []), b]);
  for (const nb of newBindings) {
    const prior = oldByName.get(nb.name);
    if (prior !== undefined) {
      const matched = prior.some((ob) => ob.bare === nb.bare && pnpmPeerSuffixCompatible(ob.nested, nb.nested, knownPackageIds));
      if (!matched) return false;
    } else {
      if (!knownPackageIds.has(`${nb.name}@${nb.bare}`)) return false;
      if (nb.nested !== "" && !pnpmPeerSuffixCompatible("", nb.nested, knownPackageIds)) return false;
    }
  }
  return true;
}

function collectPnpmSnapshotKeys(model: LockModel | null): Set<string> {
  const keys = new Set<string>();
  if (model === null || model.format !== "pnpm") return keys;
  for (const entry of model.entries.values()) {
    keys.add(entry.key.replace(/^\//, ""));
    const snaps = (entry.meta as { snapshots?: Record<string, unknown> } | null)?.snapshots ?? {};
    for (const k of Object.keys(snaps)) keys.add(k.replace(/^\//, ""));
  }
  return keys;
}

function pnpmEdgeLocatorCompatible(
  depName: string,
  oldLoc: string,
  newLoc: string,
  bumpRefs: readonly { name: string; from: string; to: string }[],
  knownPackageIds: ReadonlySet<string>,
  beforeSnapshotKeys: ReadonlySet<string>,
): boolean {
  const unbumpedNew = String(unbump(newLoc, bumpRefs, depName));
  if (oldLoc === unbumpedNew) return true;
  const bareOld = stripPeerSuffix(oldLoc);
  const bareNew = stripPeerSuffix(unbumpedNew);
  if (bareOld !== bareNew) return false;
  if (beforeSnapshotKeys.has(`${depName}@${newLoc}`)) return false;
  return pnpmPeerSuffixCompatible(oldLoc.slice(bareOld.length), unbumpedNew.slice(bareNew.length), knownPackageIds);
}

function pnpmSnapshotCompatible(
  oldSnap: unknown,
  newSnap: unknown,
  bumpRefs: readonly { name: string; from: string; to: string }[],
  knownPackageIds: ReadonlySet<string>,
  beforeSnapshotKeys: ReadonlySet<string>,
): boolean {
  if (typeof oldSnap !== "object" || oldSnap === null || Array.isArray(oldSnap)) {
    return canonicalJson(oldSnap) === canonicalJson(unbump(newSnap, bumpRefs));
  }
  if (typeof newSnap !== "object" || newSnap === null || Array.isArray(newSnap)) return false;
  const oldRec = oldSnap as Record<string, unknown>;
  const newRec = newSnap as Record<string, unknown>;
  const restOld = stripFields(oldRec, ["dependencies", "optionalDependencies"]);
  const restNew = stripFields(newRec, ["dependencies", "optionalDependencies"]);
  if (canonicalJson(restOld) !== canonicalJson(unbump(restNew, bumpRefs))) return false;

  for (const fieldName of ["dependencies", "optionalDependencies"] as const) {
    const oRaw = oldRec[fieldName];
    const nRaw = newRec[fieldName];
    if (oRaw === undefined && nRaw === undefined) continue;
    if (typeof oRaw !== "object" || oRaw === null || Array.isArray(oRaw)) return false;
    if (typeof nRaw !== "object" || nRaw === null || Array.isArray(nRaw)) return false;
    const oDeps = oRaw as Record<string, unknown>;
    const nDeps = nRaw as Record<string, unknown>;
    const oKeys = Object.keys(oDeps).sort();
    const nKeys = Object.keys(nDeps).sort();
    if (oKeys.length !== nKeys.length || oKeys.some((k, idx) => k !== nKeys[idx])) return false;
    for (const depName of oKeys) {
      const ov = oDeps[depName];
      const nv = nDeps[depName];
      if (typeof ov !== "string" || typeof nv !== "string") {
        if (canonicalJson(ov) !== canonicalJson(unbump(nv, bumpRefs, depName))) return false;
        continue;
      }
      if (!pnpmEdgeLocatorCompatible(depName, ov, nv, bumpRefs, knownPackageIds, beforeSnapshotKeys)) return false;
    }
  }
  return true;
}

function pnpmUnchangedMetaCompatible(
  old: LockEntry,
  entry: LockEntry,
  bumpRefs: readonly { name: string; from: string; to: string }[],
  knownPackageIds: ReadonlySet<string>,
  beforeSnapshotKeys: ReadonlySet<string>,
): boolean {
  const oldMeta = old.meta as { entry?: Record<string, unknown>; snapshots?: Record<string, unknown> } | null;
  const newMeta = entry.meta as { entry?: Record<string, unknown>; snapshots?: Record<string, unknown> } | null;
  if (canonicalJson(oldMeta?.entry ?? {}) !== canonicalJson(unbump(newMeta?.entry ?? {}, bumpRefs))) {
    return false;
  }
  const oldSnaps = oldMeta?.snapshots ?? {};
  const newSnaps = newMeta?.snapshots ?? {};
  const oldKeys = Object.keys(oldSnaps);
  const newKeys = Object.keys(newSnaps);
  if (oldKeys.length !== newKeys.length) return false;

  const matchedOld = new Set<string>();
  const unmatchedNew: Array<{ key: string; unbumpedKey: string; snap: unknown }> = [];
  for (const newKey of newKeys) {
    const unbumpedKey = String(unbump(newKey, bumpRefs));
    if (Object.hasOwn(oldSnaps, unbumpedKey) && !matchedOld.has(unbumpedKey)) {
      matchedOld.add(unbumpedKey);
      if (!pnpmSnapshotCompatible(oldSnaps[unbumpedKey], newSnaps[newKey], bumpRefs, knownPackageIds, beforeSnapshotKeys)) {
        return false;
      }
    } else {
      unmatchedNew.push({ key: newKey, unbumpedKey, snap: newSnaps[newKey] });
    }
  }
  const unmatchedOld = oldKeys.filter((k) => !matchedOld.has(k));
  if (unmatchedOld.length !== unmatchedNew.length) return false;
  if (unmatchedOld.length === 0) return true;
  if (unmatchedOld.length > 1) return false;

  const oldKey = unmatchedOld[0]!;
  const nextItem = unmatchedNew[0]!;
  if (beforeSnapshotKeys.has(nextItem.key.replace(/^\//, ""))) return false;
  const suffixOf = (k: string) => k.replace(/^\//, "").replace(/^[^(]*/, "");
  if (!pnpmPeerSuffixCompatible(suffixOf(oldKey), suffixOf(nextItem.unbumpedKey), knownPackageIds)) return false;
  return pnpmSnapshotCompatible(oldSnaps[oldKey], nextItem.snap, bumpRefs, knownPackageIds, beforeSnapshotKeys);
}

function isResolvedStrippedWithSameIntegrity(from: LockEntry, to: LockEntry, format: LockModel["format"]): boolean {
  return (
    from.resolved !== null &&
    to.resolved === null &&
    from.name === to.name &&
    from.version === to.version &&
    from.integrity !== null &&
    from.integrity === to.integrity &&
    isDefaultRegistryTarballUrl(from.resolved, from.name, from.version, format) &&
    hasValidStrongSri(from.integrity) &&
    from.checksum === to.checksum
  );
}

function sameArtifact(a: LockEntry, b: LockEntry, format: LockModel["format"]): boolean {
  const sameResolved =
    a.resolved === b.resolved ||
    isResolvedStrippedWithSameIntegrity(a, b, format) ||
    isResolvedStrippedWithSameIntegrity(b, a, format);
  return a.version === b.version && sameResolved && a.integrity === b.integrity && a.checksum === b.checksum && a.installScript === b.installScript;
}

export function compareLocks(before: LockModel | null, after: LockModel): LockDelta {
  const prior = before?.entries ?? new Map<string, LockEntry>();
  const bumps: LockBump[] = [];
  const added: LockAdded[] = [];
  const artifactChanged: LockIssue[] = [];
  const ambiguous: LockIssue[] = [];
  const installScripts: LockIssue[] = [];
  const touched: LockEntry[] = [];
  const unchanged: Array<[LockEntry, LockEntry]> = [];
  const bumpedPairs: Array<[LockEntry, LockEntry]> = [];
  const removedByName = new Map<string, LockEntry[]>();
  const priorByName = new Map<string, LockEntry[]>();
  for (const entry of prior.values()) priorByName.set(entry.name, [...(priorByName.get(entry.name) ?? []), entry]);
  const addedByName = new Map<string, LockEntry[]>();
  for (const [key, entry] of prior) {
    if (!after.entries.has(key)) removedByName.set(entry.name, [...(removedByName.get(entry.name) ?? []), entry]);
  }
  for (const [key, entry] of after.entries) {
    const old = prior.get(key);
    if (old === undefined) {
      addedByName.set(entry.name, [...(addedByName.get(entry.name) ?? []), entry]);
      continue;
    }
    if (old.name !== entry.name) {
      ambiguous.push({ key, line: null, detail: `entry renamed ${old.name} -> ${entry.name}` });
      touched.push(entry);
    } else if (old.version !== entry.version) {
      bumps.push({ key, name: entry.name, from: old.version, to: entry.version, fromIntegrity: old.integrity, toIntegrity: entry.integrity, line: null });
      bumpedPairs.push([old, entry]);
      touched.push(entry);
    } else if (
      (old.resolved !== entry.resolved && !isResolvedStrippedWithSameIntegrity(old, entry, after.format)) ||
      old.integrity !== entry.integrity ||
      old.checksum !== entry.checksum
    ) {
      artifactChanged.push({ key, line: null, detail: `${entry.version} tarball or integrity changed` });
      touched.push(entry);
    } else {
      unchanged.push([old, entry]);
    }
    if (entry.installScript && !old.installScript) installScripts.push({ key, line: null, detail: "now runs install scripts" });
  }
  for (const [name, adds] of addedByName) {
    const removed = removedByName.get(name) ?? [];
    if (adds.length === 1 && removed.length === 1) {
      const from = removed[0] as LockEntry;
      const to = adds[0] as LockEntry;
      if (from.version !== to.version) {
        bumps.push({ key: to.key, name, from: from.version, to: to.version, fromIntegrity: from.integrity, toIntegrity: to.integrity, line: null });
        bumpedPairs.push([from, to]);
      } else if (
        (from.resolved !== to.resolved && !isResolvedStrippedWithSameIntegrity(from, to, after.format)) ||
        from.integrity !== to.integrity ||
        from.checksum !== to.checksum
      ) {
        artifactChanged.push({ key: to.key, line: null, detail: `${to.version} tarball or integrity changed` });
      } else {
        unchanged.push([from, to]);
      }
      if (to.installScript && !from.installScript) installScripts.push({ key: to.key, line: null, detail: "now runs install scripts" });
    } else if (removed.length > 0 && [...removed, ...adds].every((e) => sameArtifact(e, adds[0] as LockEntry, after.format))) {
      for (const [i, from] of removed.entries()) unchanged.push([from, adds[Math.min(i, adds.length - 1)] as LockEntry]);
      for (const to of adds.slice(removed.length)) unchanged.push([removed[0] as LockEntry, to]);
    } else if (adds.length === 1 && removed.length > 1) {
      const to = adds[0] as LockEntry;
      for (const from of removed) {
        if (from.version !== to.version) {
          bumps.push({ key: to.key, name, from: from.version, to: to.version, fromIntegrity: from.integrity, toIntegrity: to.integrity, line: null });
          bumpedPairs.push([from, to]);
        } else if (
          (from.resolved !== to.resolved && !isResolvedStrippedWithSameIntegrity(from, to, after.format)) ||
          from.integrity !== to.integrity ||
          from.checksum !== to.checksum
        ) {
          artifactChanged.push({ key: to.key, line: null, detail: `${to.version} tarball or integrity changed` });
        } else {
          unchanged.push([from, to]);
        }
        if (to.installScript && !from.installScript) installScripts.push({ key: to.key, line: null, detail: "now runs install scripts" });
      }
    } else if (removed.length > 0) {
      ambiguous.push({ key: name, line: null, detail: `${removed.length} entries replaced by ${adds.length}, cannot pair versions` });
    } else {
      for (const a of adds) {
        const known = (priorByName.get(name) ?? []).find(
          (p) => sameArtifact(p, a, after.format) && canonicalJson(p.meta) === canonicalJson(a.meta),
        );
        if (known !== undefined) {
          unchanged.push([known, a]);
          continue;
        }
        added.push({ key: a.key, name, version: a.version, line: null });
        if (a.installScript) installScripts.push({ key: a.key, line: null, detail: "added with install scripts" });
      }
    }
    touched.push(...adds);
  }
  const bumpRefs = bumps.map((b) => ({ name: b.name, from: b.from, to: b.to }));
  const priorPackageIds = new Set([...prior.values()].map((e) => `${e.name}@${e.version}`));
  const beforeSnapshotKeys = collectPnpmSnapshotKeys(before);
  for (const [old, entry] of unchanged) {
    if (after.format === "pnpm") {
      if (!pnpmUnchangedMetaCompatible(old, entry, bumpRefs, priorPackageIds, beforeSnapshotKeys)) {
        ambiguous.push({ key: entry.key, line: null, detail: `dependency metadata changed at unchanged version ${entry.version}` });
      }
    } else if (canonicalJson(old.meta) !== canonicalJson(unbump(entry.meta, bumpRefs))) {
      ambiguous.push({ key: entry.key, line: null, detail: `dependency metadata changed at unchanged version ${entry.version}` });
    }
  }
  const issues: string[] = [];
  if (before !== null && (after.format === "package-lock" || after.format === "bun")) {
    const dependents: Array<readonly [string, string, Set<string>]> = unchanged.map(([old, entry]) => {
      const was = declaredNames(old.meta);
      return [old.key, entry.key, new Set([...declaredNames(entry.meta)].filter((n) => was.has(n)))] as const;
    });
    for (const [old, entry] of bumpedPairs) {
      const was = declaredRanges(old.meta);
      const now = declaredRanges(entry.meta);
      dependents.push([old.key, entry.key, new Set([...now].filter(([n, r]) => was.get(n) === r).map(([n]) => n))]);
    }
    const bunWorkspaceKey = (model: LockModel, dir: string): string | null => {
      if (model.format !== "bun" || dir === "") return dir;
      for (const e of model.entries.values()) if (e.version === `workspace:${dir}`) return e.key;
      return null;
    };
    for (const [dir, root] of after.roots) {
      if (!before.roots.has(dir)) continue;
      const fromKey = bunWorkspaceKey(before, dir);
      const toKey = bunWorkspaceKey(after, dir);
      if (fromKey === null || toKey === null) {
        issues.push(`workspace ${dir} has no package entry`);
        continue;
      }
      const was = rootNames(before.roots.get(dir));
      dependents.push([fromKey, toKey, new Set([...rootNames(root)].filter((n) => was.has(n)))]);
    }
    issues.push(...resolutionChanges(before, after, dependents, bumps));
  } else if (before !== null) {
    const gone = new Set([...removedByName.keys()].filter((name) => !addedByName.has(name)));
    if (after.format === "yarn-classic") {
      for (const [name, entries] of removedByName) {
        if (entries.some((entry) => splitYarnSelectors(entry.key)?.some((selector) => parseNpmAlias(splitSpec(selector).version) !== null))) {
          gone.add(name);
        }
      }
    }
    for (const gap of danglingReferences(after, gone)) issues.push(`${gap} is still a dependency but has no entry`);
  }
  if (after.format === "pnpm") {
    for (const [old, entry] of bumpedPairs) {
      const oldSuffixes = pnpmPeerSuffixes(old);
      const newSuffixes = pnpmPeerSuffixes(entry).map((s) => String(unbump(s, bumpRefs)));
      const compatible =
        oldSuffixes.length === newSuffixes.length &&
        oldSuffixes.every((os, idx) => pnpmPeerSuffixCompatible(os, newSuffixes[idx] ?? "", priorPackageIds));
      if (!compatible) {
        issues.push(`${entry.name} peer bindings changed with the bump to ${entry.version}`);
      }
    }
  }
  if (after.resolutions !== undefined) {
    const prev = before?.resolutions ?? {};
    for (const [key, value] of Object.entries(after.resolutions)) {
      const [dir, type, name] = key.split("\0");
      const old = prev[key];
      if (old === undefined) continue;
      const unbumpedValue = String(unbump(value, bumpRefs, name));
      if (old === unbumpedValue) continue;
      const bareOld = stripPeerSuffix(old);
      const bareNew = stripPeerSuffix(value);
      const isSelfBump = bumpRefs.some((b) => b.name === name && bareOld === b.from && bareNew === b.to);
      const versionExplained = bareOld === bareNew || isSelfBump;
      const switchedToExisting = !isSelfBump && beforeSnapshotKeys.has(`${name}@${value}`);
      const oldSuffix = old.slice(bareOld.length);
      const newSuffix = String(unbump(value.slice(bareNew.length), bumpRefs));
      if (!versionExplained || switchedToExisting || !pnpmPeerSuffixCompatible(oldSuffix, newSuffix, priorPackageIds)) {
        issues.push(`importer ${dir || "."} ${type} ${name} now resolves to ${value} without a matching bump`);
      }
    }
  }
  const urls: LockUrl[] = touched
    .filter((e) => e.resolved !== null && /^[a-z+]+:/.test(e.resolved) && !/^[\w@./-]+@npm:/.test(e.resolved))
    .map((e) => ({ key: e.key, name: e.name, version: e.version, url: e.resolved ?? "", line: null }));
  const changedRoots = [...new Set([...after.roots.keys(), ...(before?.roots.keys() ?? [])])].filter((dir) => !sameRoot(before?.roots.get(dir), after.roots.get(dir)));
  const priorIssues = new Set(before?.issues ?? []);
  return {
    bumps,
    added,
    artifactChanged,
    ambiguous,
    urls,
    installScripts,
    otherChanged: before !== null && before.other !== after.other,
    newIssues: [...after.issues.filter((i) => !priorIssues.has(i)), ...issues],
    changedRoots,
    droppedYarnAliases: droppedYarnAliases(before, after),
  };
}

interface SemverInterval {
  readonly min: string | null;
  readonly minInc: boolean;
  readonly max: string | null;
  readonly maxInc: boolean;
}

const WILDCARD = /^(?:\*|x|X)$/;

function parsePartialVersion(raw: string): { major: number; minor: number | null; patch: number | null; pre: string | null } | null {
  const cleaned = raw.trim().replace(/^[v=]+/, "").replace(/\+.*$/, "");
  const m = /^(\d+|\*|x|X)(?:\.(\d+|\*|x|X)(?:\.(\d+|\*|x|X)(?:-([0-9A-Za-z.-]+))?)?)?$/.exec(cleaned);
  if (!m) return null;
  if (WILDCARD.test(m[1]!)) return { major: -1, minor: null, patch: null, pre: null };
  const major = Number(m[1]);
  const minor = m[2] === undefined || WILDCARD.test(m[2]) ? null : Number(m[2]);
  const patch = m[3] === undefined || WILDCARD.test(m[3]) ? null : Number(m[3]);
  const pre = m[4] ?? null;
  if (minor === null && (patch !== null || pre !== null)) return null;
  if (patch === null && pre !== null) return null;
  return { major, minor, patch, pre };
}

function fmtVer(major: number, minor: number, patch: number, pre: string | null = null): string {
  return pre !== null ? `${major}.${minor}.${patch}-${pre}` : `${major}.${minor}.${patch}`;
}

function cmpInterval(a: SemverInterval, b: SemverInterval): SemverInterval | null {
  let min = a.min;
  let minInc = a.minInc;
  if (b.min !== null) {
    if (min === null) {
      min = b.min;
      minInc = b.minInc;
    } else {
      const ord = Bun.semver.order(b.min, min);
      if (ord > 0) {
        min = b.min;
        minInc = b.minInc;
      } else if (ord === 0) {
        minInc = minInc && b.minInc;
      }
    }
  }
  let max = a.max;
  let maxInc = a.maxInc;
  if (b.max !== null) {
    if (max === null) {
      max = b.max;
      maxInc = b.maxInc;
    } else {
      const ord = Bun.semver.order(b.max, max);
      if (ord < 0) {
        max = b.max;
        maxInc = b.maxInc;
      } else if (ord === 0) {
        maxInc = maxInc && b.maxInc;
      }
    }
  }
  if (min !== null && max !== null) {
    const ord = Bun.semver.order(min, max);
    if (ord > 0 || (ord === 0 && (!minInc || !maxInc))) return null;
  }
  return { min, minInc, max, maxInc };
}

function comparatorToInterval(raw: string): SemverInterval | null {
  const token = raw.trim();
  if (token === "" || token === "*" || token === "x" || token === "X") {
    return { min: "0.0.0-0", minInc: true, max: null, maxInc: false };
  }
  if (token.startsWith("^")) {
    const v = parsePartialVersion(token.slice(1));
    if (v === null || v.major < 0) return null;
    const min = fmtVer(v.major, v.minor ?? 0, v.patch ?? 0, v.pre);
    let max: string;
    if (v.major > 0) max = fmtVer(v.major + 1, 0, 0, "0");
    else if (v.minor === null) max = fmtVer(1, 0, 0, "0");
    else if (v.minor > 0) max = fmtVer(0, v.minor + 1, 0, "0");
    else if (v.patch === null) max = fmtVer(0, 1, 0, "0");
    else max = fmtVer(0, 0, v.patch + 1, "0");
    return { min, minInc: true, max, maxInc: false };
  }
  if (token.startsWith("~")) {
    const v = parsePartialVersion(token.slice(1));
    if (v === null || v.major < 0) return null;
    const min = fmtVer(v.major, v.minor ?? 0, v.patch ?? 0, v.pre);
    const max = v.minor === null ? fmtVer(v.major + 1, 0, 0, "0") : fmtVer(v.major, v.minor + 1, 0, "0");
    return { min, minInc: true, max, maxInc: false };
  }
  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(token);
  if (opMatch?.[1] !== undefined && opMatch[2] !== undefined) {
    const op = opMatch[1];
    const v = parsePartialVersion(opMatch[2]);
    if (v === null || v.major < 0) return null;
    if (op === ">=") return { min: fmtVer(v.major, v.minor ?? 0, v.patch ?? 0, v.pre), minInc: true, max: null, maxInc: false };
    if (op === ">") {
      if (v.minor === null) return { min: fmtVer(v.major + 1, 0, 0, "0"), minInc: true, max: null, maxInc: false };
      if (v.patch === null) return { min: fmtVer(v.major, v.minor + 1, 0, "0"), minInc: true, max: null, maxInc: false };
      return { min: fmtVer(v.major, v.minor, v.patch, v.pre), minInc: false, max: null, maxInc: false };
    }
    if (op === "<") return { min: null, minInc: false, max: fmtVer(v.major, v.minor ?? 0, v.patch ?? 0, v.pre), maxInc: false };
    if (op === "<=") {
      if (v.minor === null) return { min: null, minInc: false, max: fmtVer(v.major + 1, 0, 0, "0"), maxInc: false };
      if (v.patch === null) return { min: null, minInc: false, max: fmtVer(v.major, v.minor + 1, 0, "0"), maxInc: false };
      return { min: null, minInc: false, max: fmtVer(v.major, v.minor, v.patch, v.pre), maxInc: true };
    }
    const exact = fmtVer(v.major, v.minor ?? 0, v.patch ?? 0, v.pre);
    return { min: exact, minInc: true, max: exact, maxInc: true };
  }
  const v = parsePartialVersion(token);
  if (v === null) return null;
  if (v.major < 0) return { min: "0.0.0-0", minInc: true, max: null, maxInc: false };
  if (v.minor === null) return { min: fmtVer(v.major, 0, 0), minInc: true, max: fmtVer(v.major + 1, 0, 0, "0"), maxInc: false };
  if (v.patch === null) return { min: fmtVer(v.major, v.minor, 0), minInc: true, max: fmtVer(v.major, v.minor + 1, 0, "0"), maxInc: false };
  const exact = fmtVer(v.major, v.minor, v.patch, v.pre);
  return { min: exact, minInc: true, max: exact, maxInc: true };
}

function parseSemverRangeIntervals(range: string): SemverInterval[] | null {
  const trimmed = range.trim();
  if (trimmed === "") return null;
  const out: SemverInterval[] = [];
  for (const part of trimmed.split(/\s*\|\|\s*/)) {
    const clause = part.trim();
    if (clause === "") return null;
    const hyphen = /^(.+?)\s+-\s+(.+)$/.exec(clause);
    if (hyphen?.[1] !== undefined && hyphen[2] !== undefined) {
      const low = comparatorToInterval(`>=${hyphen[1].trim()}`);
      const high = comparatorToInterval(`<=${hyphen[2].trim()}`);
      if (low === null || high === null) return null;
      const merged = cmpInterval(low, high);
      if (merged !== null) out.push(merged);
      continue;
    }
    const tokens = clause.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/);
    let current: SemverInterval | null = { min: null, minInc: false, max: null, maxInc: false };
    for (const token of tokens) {
      const iv = comparatorToInterval(token);
      if (iv === null) return null;
      current = current === null ? null : cmpInterval(current, iv);
      if (current === null) break;
    }
    if (current !== null) out.push(current);
  }
  return out;
}

function semverRangesIntersect(manifestRange: string, selectorRange: string): boolean {
  if (manifestRange.trim() === selectorRange.trim()) return true;
  const a = parseSemverRangeIntervals(manifestRange);
  const b = parseSemverRangeIntervals(selectorRange);
  if (a === null || b === null) return false;
  for (const ia of a) {
    for (const ib of b) {
      if (cmpInterval(ia, ib) !== null) return true;
    }
  }
  return false;
}

function pnpmOverrideMatches(
  overrides: ReadonlyMap<string, string> | undefined,
  name: string,
  manifestRange: string,
  recorded: string,
): boolean {
  if (overrides === undefined || overrides.size === 0) return false;
  if (overrides.get(name) === recorded) return true;
  for (const [selector, target] of overrides) {
    if (target !== recorded) continue;
    // Parent-scoped selectors like `foo>react` do not rewrite an importer's direct dependency.
    if (selector.includes(">")) continue;
    const at = selector.indexOf("@", selector.startsWith("@") ? 1 : 0);
    if (at <= 0) continue;
    const selName = selector.slice(0, at);
    const selRange = selector.slice(at + 1);
    if (selName !== name || selRange === "") continue;
    if (semverRangesIntersect(manifestRange, selRange)) return true;
  }
  return false;
}

function hasOverrideForPackage(overrides: ReadonlyMap<string, string> | undefined, name: string): boolean {
  if (overrides === undefined || overrides.size === 0) return false;
  if (overrides.has(name)) return true;
  for (const selector of overrides.keys()) {
    if (selector.includes(">")) continue;
    const at = selector.indexOf("@", selector.startsWith("@") ? 1 : 0);
    if (at > 0 && selector.slice(0, at) === name) return true;
  }
  return false;
}

export function rootMatchesManifest(
  model: LockModel,
  dir: string,
  manifest: ManifestModel,
  priorRoot?: Readonly<Partial<Record<DependencyType, DependencyMap>>>,
  priorManifest?: ManifestModel,
): boolean {
  const root = model.roots.get(dir) ?? {};
  if (model.rootStyle === "merged") {
    const merged = new Map<string, string>();
    for (const t of DEPENDENCY_TYPES) for (const [n, r] of manifest.deps[t]) merged.set(n, r.replace(/^npm:/, ""));
    return sameRoot({ dependencies: merged }, root);
  }
  const typed: Partial<Record<DependencyType, DependencyMap>> = {};
  for (const t of DEPENDENCY_TYPES) {
    if (root[t] !== undefined || manifest.deps[t].size > 0) typed[t] = manifest.deps[t];
  }
  // pnpm importers don't record peer ranges.
  if (model.format === "pnpm") delete typed.peerDependencies;
  const recorded: Partial<Record<DependencyType, DependencyMap>> = {};
  for (const t of DEPENDENCY_TYPES) if (typed[t] !== undefined) recorded[t] = root[t] ?? new Map();
  if (model.format !== "pnpm") return sameRoot(typed, recorded);

  for (const t of DEPENDENCY_TYPES) {
    const mMap = typed[t];
    const rMap = recorded[t];
    if (mMap === undefined && rMap === undefined) continue;
    if (mMap === undefined || rMap === undefined) return false;
    const allNames = new Set([...mMap.keys(), ...rMap.keys()]);
    for (const name of allNames) {
      const mVal = mMap.get(name);
      const rVal = rMap.get(name);
      if (mVal === rVal) continue;
      if (mVal !== undefined && rVal !== undefined && pnpmOverrideMatches(model.overrides, name, mVal, rVal)) continue;
      // Pre-existing workspace override (e.g. from pnpm-workspace.yaml) that neither file modified in this PR,
      // only when pnpm-lock.yaml itself has no explicit override selector for this package.
      if (
        mVal !== undefined &&
        rVal !== undefined &&
        !hasOverrideForPackage(model.overrides, name) &&
        priorRoot !== undefined &&
        priorManifest !== undefined &&
        priorRoot[t]?.get(name) === rVal &&
        priorManifest.deps[t].get(name) === mVal
      ) {
        continue;
      }
      return false;
    }
  }
  return true;
}
