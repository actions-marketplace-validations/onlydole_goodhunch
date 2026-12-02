import type { DiffFile, DiffLine } from "./diff.ts";

export interface LockBump {
  readonly key: string;
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly fromIntegrity: string | null;
  readonly toIntegrity: string | null;
  readonly line: number | null;
}

export interface LockAdded {
  readonly key: string;
  readonly name: string;
  readonly version: string | null;
  readonly line: number | null;
}

export interface LockIssue {
  readonly key: string;
  readonly line: number | null;
  readonly detail: string;
}

export interface LockUrl {
  readonly key: string;
  readonly name: string;
  readonly version: string | null;
  readonly url: string;
  readonly line: number | null;
}

export interface LockEntrySource {
  readonly name: string;
  readonly version: string | null;
  readonly resolved: string | null;
  readonly integrity: string | null;
  readonly resolutionType?: string | null;
}

export interface LockfileParse {
  readonly bumps: readonly LockBump[];
  readonly added: readonly LockAdded[];
  readonly artifactChanged: readonly LockIssue[];
  readonly ambiguous: readonly LockIssue[];
  readonly unattributed: readonly DiffLine[];
  readonly urls: readonly LockUrl[];
  readonly entrySources?: readonly LockEntrySource[];
  readonly unsupported: boolean;
}

export type LockfileFormat = "package-lock" | "yarn" | "bun" | "pnpm" | "bun-binary";

export function lockfileFormat(path: string): LockfileFormat | null {
  const name = path.split("/").pop() ?? path;
  if (name === "package-lock.json" || name === "npm-shrinkwrap.json") return "package-lock";
  if (name === "yarn.lock") return "yarn";
  if (name === "bun.lock") return "bun";
  if (name === "pnpm-lock.yaml") return "pnpm";
  if (name === "bun.lockb") return "bun-binary";
  return null;
}

interface Side {
  version?: string;
  resolved?: string;
  integrity?: string;
  checksum?: string;
  name?: string;
  conflict?: boolean;
}

interface Entry {
  key: string;
  name: string;
  before: Side;
  after: Side;
  keyAdded: boolean;
  keyRemoved: boolean;
  changed: boolean;
  otherChanged: boolean;
  firstLine: number | null;
}

type SideField = "version" | "resolved" | "integrity" | "checksum" | "name";

function lineNo(line: DiffLine): number | null {
  return line.newLine ?? line.oldLine;
}

function getEntry(map: Map<string, Entry>, key: string, name: string): Entry {
  let entry = map.get(key);
  if (entry === undefined) {
    entry = { key, name, before: {}, after: {}, keyAdded: false, keyRemoved: false, changed: false, otherChanged: false, firstLine: null };
    map.set(key, entry);
  }
  return entry;
}

function setField(entry: Entry, line: DiffLine, field: SideField, value: string): void {
  const targets = line.kind === "ctx" ? [entry.before, entry.after] : line.kind === "del" ? [entry.before] : [entry.after];
  for (const side of targets) {
    const previous = side[field];
    if (previous !== undefined && previous !== value) side.conflict = true;
    side[field] = value;
  }
  if (line.kind !== "ctx") {
    entry.changed = true;
    entry.firstLine ??= lineNo(line);
  }
}

function markOther(entry: Entry, line: DiffLine): void {
  if (line.kind === "ctx") return;
  entry.changed = true;
  entry.otherChanged = true;
  entry.firstLine ??= lineNo(line);
}

function markKey(entry: Entry, line: DiffLine): void {
  if (line.kind === "add") entry.keyAdded = true;
  if (line.kind === "del") entry.keyRemoved = true;
  if (line.kind !== "ctx") entry.firstLine ??= lineNo(line);
}

const STRUCTURAL = /^\s*[{}[\],]*\s*$/;

const PACKAGE_LOCK_CONTAINERS = new Set([
  "packages",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "requires",
  "engines",
  "funding",
  "bin",
  "os",
  "cpu",
  "libc",
]);
const JSON_OBJECT_KEY = /^(\s*)"((?:[^"\\]|\\.)*)"\s*:\s*\{\s*(\},?)?\s*$/;
const JSON_FIELD = /^\s*"(version|resolved|integrity|name)"\s*:\s*"((?:[^"\\]|\\.)*)"/;

export function nameFromPackageLockKey(key: string): string {
  const idx = key.lastIndexOf("node_modules/");
  return idx === -1 ? key : key.slice(idx + "node_modules/".length);
}

const DEPENDENCY_CONTAINERS = new Set(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "requires"]);
const RANGE_LINE = /^\s*"((?:[^"\\]|\\.)+)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/;

interface RangeLine {
  readonly line: DiffLine;
  readonly name: string;
  readonly range: string;
}

function satisfies(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
}

function parsePackageLock(file: DiffFile, map: Map<string, Entry>, unattributed: DiffLine[], rangeLines: RangeLine[]): void {
  for (const hunk of file.hunks) {
    const stack: Array<{ indent: number; key: string; entry: Entry | null }> = [];
    let current: Entry | null = null;
    const owner = (): Entry | null => {
      for (let i = stack.length - 1; i >= 0; i--) {
        const item = stack[i];
        if (item?.entry) return item.entry;
      }
      return null;
    };
    for (const line of hunk.lines) {
      const objectKey = JSON_OBJECT_KEY.exec(line.text);
      if (objectKey && objectKey[2] !== undefined) {
        const indent = objectKey[1]?.length ?? 0;
        while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? 0) >= indent) stack.pop();
        if (PACKAGE_LOCK_CONTAINERS.has(objectKey[2])) {
          const parent = owner();
          if (line.kind !== "ctx") {
            if (parent && parent.name !== "") markOther(parent, line);
            else unattributed.push(line);
          }
          stack.push({ indent, key: objectKey[2], entry: null });
          current = null;
          continue;
        }
        const path = [...stack.filter((s) => !PACKAGE_LOCK_CONTAINERS.has(s.key)).map((s) => s.key), objectKey[2]];
        const id = objectKey[2].startsWith("node_modules/") ? objectKey[2] : `${stack[0]?.indent ?? indent}:${path.join(" > ")}`;
        current = objectKey[2] === "" ? getEntry(map, id, "") : getEntry(map, id, nameFromPackageLockKey(objectKey[2]));
        markKey(current, line);
        const closed = objectKey[3] !== undefined;
        stack.push({ indent, key: objectKey[2], entry: closed ? null : current });
        if (closed) current = null;
        continue;
      }
      const field = JSON_FIELD.exec(line.text);
      if (field?.[1] && field[2] !== undefined && current !== null && current.name !== "") {
        setField(current, line, field[1] as SideField, field[2]);
        continue;
      }
      if (line.kind === "ctx" || STRUCTURAL.test(line.text)) continue;
      const parent = owner();
      if (parent && parent.name !== "") {
        markOther(parent, line);
        continue;
      }
      const range = RANGE_LINE.exec(line.text);
      const top = stack[stack.length - 1];
      if (range?.[1] && range[2] !== undefined && top !== undefined && DEPENDENCY_CONTAINERS.has(top.key)) {
        rangeLines.push({ line, name: range[1], range: range[2] });
        continue;
      }
      unattributed.push(line);
    }
  }
}

export const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const NPM_ALIAS = /^npm:((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)@(.+)$/;

export function parseNpmAlias(version: string): { name: string; range: string } | null {
  const match = NPM_ALIAS.exec(version);
  return match ? { name: match[1]!, range: match[2]! } : null;
}

export function splitPackageSpec(spec: string): { name: string; version: string } | null {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at === -1 ? null : { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

export function splitYarnSelectors(header: string): string[] | null {
  const selectors: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i <= header.length; i++) {
    const ch = header[i];
    if (quoted && ch === "\\") {
      i += 1;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (!quoted && (ch === "," || i === header.length)) {
      const raw = header.slice(start, i).trim();
      if (raw === "") return null;
      try {
        selectors.push(raw.startsWith('"') ? JSON.parse(raw) as string : raw.replace(/^'|'$/g, ""));
      } catch {
        return null;
      }
      start = i + 1;
    }
  }
  return quoted ? null : selectors;
}

export function yarnSelectorTargets(selectors: readonly string[]): Set<string> {
  return new Set(selectors.map((selector) => {
    const bare = selector.replace(/^\//, "");
    const spec = splitPackageSpec(bare);
    return spec === null ? bare : parseNpmAlias(spec.version)?.name ?? spec.name;
  }));
}

export function nameFromSpec(spec: string): string {
  const selectors = splitYarnSelectors(spec);
  return selectors === null ? "|" : [...yarnSelectorTargets(selectors)].sort().join("|");
}

function parseYarnLock(file: DiffFile, map: Map<string, Entry>, unattributed: DiffLine[]): void {
  for (const hunk of file.hunks) {
    let current: Entry | null = null;
    for (const line of hunk.lines) {
      const text = line.text;
      if (/^\S.*:\s*$/.test(text) && !text.startsWith("#")) {
        const header = text.replace(/:\s*$/, "");
        current = header.startsWith("__metadata") ? null : getEntry(map, header, nameFromSpec(header));
        if (current) markKey(current, line);
        continue;
      }
      const field = /^\s+(version|resolved|integrity|checksum|resolution):?\s+"?([^"\s]+)"?\s*$/.exec(text);
      if (field?.[1] && field[2] !== undefined && current !== null) {
        const name: SideField = field[1] === "resolution" ? "resolved" : (field[1] as SideField);
        setField(current, line, name, field[2]);
        continue;
      }
      if (line.kind === "ctx" || text.trim() === "" || text.startsWith("#")) continue;
      if (current === null) unattributed.push(line);
      else markOther(current, line);
    }
  }
}

const BUN_ENTRY = /^\s*"((?:[^"\\]|\\.)+)"\s*:\s*\[\s*"((?:@[^@"/]+\/)?[^@"]+)@([^"]+)"\s*,\s*"([^"]*)"(.*)$/;

function parseBunLock(file: DiffFile, map: Map<string, Entry>, unattributed: DiffLine[], rangeLines: RangeLine[]): void {
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const entry = BUN_ENTRY.exec(line.text);
      if (!entry?.[1] || !entry[2] || entry[3] === undefined) {
        if (line.kind === "ctx" || STRUCTURAL.test(line.text)) continue;
        const range = RANGE_LINE.exec(line.text);
        if (range?.[1] && range[2] !== undefined && !/"\s*:\s*\[/.test(line.text)) rangeLines.push({ line, name: range[1], range: range[2] });
        else unattributed.push(line);
        continue;
      }
      const current = getEntry(map, entry[1], entry[2]);
      setField(current, line, "version", entry[3]);
      setField(current, line, "name", entry[2]);
      if (entry[4]) setField(current, line, "resolved", entry[4]);
      const integrity = /"(sha\d+-[^"]+)"\s*\]\s*,?\s*$/.exec(entry[5] ?? "")?.[1];
      if (integrity) setField(current, line, "integrity", integrity);
    }
  }
  for (const entry of map.values()) {
    entry.keyAdded = entry.before.version === undefined && entry.after.version !== undefined;
    entry.keyRemoved = entry.after.version === undefined && entry.before.version !== undefined;
  }
}

function pairYarnSelectors(map: Map<string, Entry>): void {
  const byName = new Map<string, { removed: Entry[]; added: Entry[] }>();
  for (const entry of map.values()) {
    const group = byName.get(entry.name) ?? { removed: [], added: [] };
    if (entry.keyRemoved && !entry.keyAdded) group.removed.push(entry);
    if (entry.keyAdded && !entry.keyRemoved) group.added.push(entry);
    byName.set(entry.name, group);
  }
  for (const [name, { removed, added }] of byName) {
    if (removed.length !== 1 || added.length !== 1) continue;
    const from = removed[0] as Entry;
    const to = added[0] as Entry;
    const selector = (key: string) => {
      const selectors = splitYarnSelectors(key);
      if (selectors?.length !== 1) return null;
      const spec = splitPackageSpec(selectors[0]!);
      return spec === null ? null : { name: spec.name, range: parseNpmAlias(spec.version)?.range ?? spec.version };
    };
    const fromSelector = selector(from.key);
    const toSelector = selector(to.key);
    if (
      fromSelector === null ||
      toSelector === null ||
      fromSelector.name !== toSelector.name ||
      from.before.version === undefined ||
      to.after.version === undefined ||
      !satisfies(from.before.version, fromSelector.range) ||
      !satisfies(to.after.version, toSelector.range)
    ) {
      continue;
    }
    map.delete(from.key);
    map.delete(to.key);
    map.set(`yarn:${name}`, {
      key: `yarn:${name}`,
      name,
      before: from.before,
      after: to.after,
      keyAdded: false,
      keyRemoved: false,
      changed: true,
      otherChanged: false,
      firstLine: to.firstLine ?? from.firstLine,
    });
  }
}

const SRI_BYTES: Readonly<Record<string, number>> = { sha256: 32, sha384: 48, sha512: 64 };
const SRI_TOKEN = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})(?:\?[!-~]*)?$/;

export function hasValidStrongSri(sri: string | null | undefined): boolean {
  if (sri === null || sri === undefined) return false;
  const tokens = sri
    .trim()
    .split(/[\s,]+/)
    .filter((t) => t !== "");
  if (tokens.length === 0) return false;
  let hasStrong = false;
  for (const token of tokens) {
    const m = SRI_TOKEN.exec(token);
    if (m === null) return false;
    const alg = m[1]!;
    const b64 = m[2]!;
    if (b64.length % 4 !== 0) return false;
    const decoded = Buffer.from(b64, "base64");
    if (decoded.toString("base64") !== b64) return false;
    if (alg === "sha1") {
      if (decoded.length !== 20) return false;
      continue;
    }
    if (decoded.length !== SRI_BYTES[alg]) return false;
    hasStrong = true;
  }
  return hasStrong;
}

export function isDefaultRegistryTarballUrl(
  url: string | null | undefined,
  name: string,
  version: string | null | undefined,
  format?: string,
): boolean {
  if (url === null || url === undefined || url === "" || version === null || version === undefined || version === "" || name.includes("|")) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "" || parsed.search !== "") {
    return false;
  }
  const isYarn = format === "yarn" || format === "yarn-classic" || format === "yarn-berry";
  if (!isYarn && parsed.hash !== "") return false;
  const allowedHost = isYarn
    ? parsed.hostname === "registry.npmjs.org" || parsed.hostname === "registry.yarnpkg.com"
    : parsed.hostname === "registry.npmjs.org";
  if (!allowedHost) return false;
  if (parsed.pathname.includes("//") || parsed.pathname.split("/").includes("..")) return false;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  const base = name.split("/").pop() ?? name;
  return decodedPath === `/${name}/-/${base}-${version}.tgz`;
}

function resolveKeyedEntries(map: Map<string, Entry>, format: LockfileFormat): Omit<LockfileParse, "unattributed" | "unsupported"> {
  const bumps: LockBump[] = [];
  const added: LockAdded[] = [];
  const artifactChanged: LockIssue[] = [];
  const ambiguous: LockIssue[] = [];
  const urls: LockUrl[] = [];
  const entrySources: LockEntrySource[] = [];
  for (const entry of map.values()) {
    if (entry.name === "") continue;
    if (entry.keyAdded && entry.keyRemoved) {
      entry.keyAdded = false;
      entry.keyRemoved = false;
    }
    if (!entry.changed && !entry.keyAdded && !entry.keyRemoved) continue;
    const name = entry.after.name ?? entry.before.name ?? entry.name;
    if (format === "yarn" && name.includes("|")) {
      ambiguous.push({ key: entry.key, line: entry.firstLine, detail: "Yarn selectors do not resolve to one package" });
    }
    if (entry.before.conflict || entry.after.conflict) {
      ambiguous.push({ key: entry.key, line: entry.firstLine, detail: "conflicting values for one lockfile key" });
      continue;
    }
    if (!entry.keyRemoved) {
      entrySources.push({
        name,
        version: entry.after.version ?? null,
        resolved: entry.after.resolved ?? null,
        integrity: entry.after.integrity ?? null,
      });
    }
    if (entry.after.resolved !== undefined && !entry.keyRemoved) {
      urls.push({ key: entry.key, name, version: entry.after.version ?? null, url: entry.after.resolved, line: entry.firstLine });
    }
    if (entry.keyRemoved && !entry.keyAdded && entry.after.version === undefined) continue;
    if (entry.keyAdded) {
      added.push({ key: entry.key, name, version: entry.after.version ?? null, line: entry.firstLine });
      continue;
    }
    const { before, after } = entry;
    if (before.version !== undefined && after.version !== undefined && before.version !== after.version) {
      bumps.push({
        key: entry.key,
        name,
        from: before.version,
        to: after.version,
        fromIntegrity: before.integrity ?? null,
        toIntegrity: after.integrity ?? null,
        line: entry.firstLine,
      });
      continue;
    }
    if (before.version !== undefined && before.version === after.version) {
      const strippedResolvedOnly =
        before.resolved !== undefined &&
        after.resolved === undefined &&
        before.integrity !== undefined &&
        before.integrity === after.integrity &&
        isDefaultRegistryTarballUrl(before.resolved, name, after.version, format) &&
        hasValidStrongSri(before.integrity) &&
        before.checksum === after.checksum &&
        !entry.otherChanged;
      if (strippedResolvedOnly) continue;
      const what: string[] = [];
      if (before.resolved !== after.resolved) what.push("resolved changed");
      if (before.integrity !== after.integrity) what.push("integrity changed");
      if (before.checksum !== after.checksum) what.push("checksum changed");
      if (what.length > 0) artifactChanged.push({ key: entry.key, line: entry.firstLine, detail: what.join(", ") });
      else ambiguous.push({ key: entry.key, line: entry.firstLine, detail: "dependency metadata changed at an unchanged version" });
      continue;
    }
    ambiguous.push({ key: entry.key, line: entry.firstLine, detail: "changed entry without a visible version on both sides" });
  }
  return { bumps, added, artifactChanged, ambiguous, urls, entrySources };
}

const PNPM_KEY = /^\s+'?\/?((?:@[^@/\s']+\/)?[^@/\s'(]+)@(\d[^(:\s']*)(?:\([^:]*\))?'?:\s*$/;

function parsePnpmLock(file: DiffFile, unattributed: DiffLine[]): Omit<LockfileParse, "unattributed" | "unsupported"> {
  const removed = new Map<string, Map<string, number | null>>();
  const addedVersions = new Map<string, Map<string, number | null>>();
  const integrity = new Map<string, { before?: string; after?: string; changed: boolean; line: number | null }>();
  const urls: LockUrl[] = [];
  const pnpmSources = new Map<string, { name: string; version: string; resolved: string | null; integrity: string | null; resolutionType: string | null }>();
  const importerVersions: Array<{ line: DiffLine; version: string }> = [];
  const otherUnder = new Map<string, DiffLine>();

  for (const hunk of file.hunks) {
    let locator: { name: string; version: string } | null = null;
    for (const line of hunk.lines) {
      const key = PNPM_KEY.exec(line.text);
      if (key?.[1] && key[2]) {
        locator = { name: key[1], version: key[2] };
        if (line.kind === "del" || line.kind === "add") {
          const target = line.kind === "del" ? removed : addedVersions;
          const versions = target.get(key[1]) ?? new Map<string, number | null>();
          if (!versions.has(key[2])) versions.set(key[2], lineNo(line));
          target.set(key[1], versions);
        }
        continue;
      }
      if (line.kind !== "ctx") {
        const importer = /^\s+(specifier|version):\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line.text);
        if (importer?.[1] === "specifier") continue;
        if (importer?.[1] === "version" && importer[2] !== undefined) {
          importerVersions.push({ line, version: importer[2].replace(/\(.*$/, "") });
          continue;
        }
      }
      const sri = /\bintegrity:\s*([^,}\s]+)/.exec(line.text)?.[1];
      const tarball = /\btarball:\s*['"]?([^,}\s'"]+)['"]?/.exec(line.text)?.[1];
      const repo = /\brepo:\s*['"]?([^,}\s'"]+)['"]?/.exec(line.text)?.[1];
      const resType = /\btype:\s*['"]?([^,}\s'"]+)['"]?/.exec(line.text)?.[1];
      if (sri === undefined && tarball === undefined && repo === undefined && resType === undefined) {
        if (line.kind === "ctx" || line.text.trim() === "" || STRUCTURAL.test(line.text)) continue;
        if (locator === null) unattributed.push(line);
        else if (!otherUnder.has(`${locator.name}@${locator.version}`)) otherUnder.set(`${locator.name}@${locator.version}`, line);
        continue;
      }
      if (locator === null) {
        if (line.kind !== "ctx") unattributed.push(line);
        continue;
      }
      const id = `${locator.name}@${locator.version}`;
      const record = integrity.get(id) ?? { changed: false, line: null };
      if (sri !== undefined) {
        if (line.kind !== "add") record.before = sri;
        if (line.kind !== "del") record.after = sri;
      }
      if (line.kind !== "ctx") {
        record.changed = true;
        record.line ??= lineNo(line);
      }
      integrity.set(id, record);
      if (line.kind !== "del") {
        const prev = pnpmSources.get(id) ?? {
          name: locator.name,
          version: locator.version,
          resolved: null,
          integrity: null,
          resolutionType: null,
        };
        if (tarball !== undefined) prev.resolved = tarball;
        else if (repo !== undefined && prev.resolved === null) prev.resolved = repo;
        if (sri !== undefined) prev.integrity = sri;
        if (resType !== undefined) prev.resolutionType = resType;
        else if (repo !== undefined && prev.resolutionType === null) prev.resolutionType = "git";
        pnpmSources.set(id, prev);
      }
      if (tarball !== undefined && line.kind !== "del") {
        urls.push({ key: id, name: locator.name, version: locator.version, url: tarball, line: lineNo(line) });
      } else if (repo !== undefined && line.kind !== "del") {
        urls.push({ key: id, name: locator.name, version: locator.version, url: repo, line: lineNo(line) });
      }
    }
  }

  const bumps: LockBump[] = [];
  const added: LockAdded[] = [];
  const ambiguous: LockIssue[] = [];
  const artifactChanged: LockIssue[] = [];
  for (const name of new Set([...removed.keys(), ...addedVersions.keys()])) {
    const r = removed.get(name) ?? new Map<string, number | null>();
    const a = addedVersions.get(name) ?? new Map<string, number | null>();
    const both = [...r.keys()].filter((v) => a.has(v));
    for (const v of both) {
      r.delete(v);
      a.delete(v);
    }
    if (r.size === 0 && a.size === 0) continue;
    if (r.size === 0) {
      for (const [version, line] of a) added.push({ key: `pnpm:${name}@${version}`, name, version, line });
      continue;
    }
    if (a.size === 0) continue;
    if (r.size !== 1 || a.size !== 1) {
      ambiguous.push({ key: `pnpm:${name}`, line: [...a.values()][0] ?? null, detail: `cannot pair ${[...r.keys()].join(",")} with ${[...a.keys()].join(",")}` });
      continue;
    }
    const [from] = [...r.keys()];
    const [[to, line]] = [...a.entries()] as [[string, number | null]];
    bumps.push({
      key: `pnpm:${name}`,
      name,
      from: from as string,
      to,
      fromIntegrity: integrity.get(`${name}@${from}`)?.before ?? null,
      toIntegrity: integrity.get(`${name}@${to}`)?.after ?? null,
      line,
    });
  }
  const bumpedFrom = new Set(bumps.map((b) => b.from));
  const bumpedTo = new Set([...bumps.map((b) => b.to), ...added.map((a) => a.version ?? "")]);
  for (const { line, version } of importerVersions) {
    const explained = line.kind === "add" ? bumpedTo.has(version) : bumpedFrom.has(version) || [...removed.values()].some((v) => v.has(version));
    if (!explained) unattributed.push(line);
  }
  for (const [id, line] of otherUnder) {
    const [, version] = /@([^@]+)$/.exec(id) ?? [];
    const name = id.slice(0, id.length - (version?.length ?? 0) - 1);
    const locatorChanged = removed.get(name)?.has(version ?? "") || addedVersions.get(name)?.has(version ?? "");
    if (!locatorChanged) ambiguous.push({ key: `pnpm:${id}`, line: lineNo(line), detail: "metadata changed under an unchanged locator" });
  }
  for (const [id, record] of integrity) {
    const [, version] = /@([^@]+)$/.exec(id) ?? [];
    const name = id.slice(0, id.length - (version?.length ?? 0) - 1);
    const locatorChanged = removed.get(name)?.has(version ?? "") || addedVersions.get(name)?.has(version ?? "");
    if (record.changed && !locatorChanged && record.before !== record.after) {
      artifactChanged.push({ key: `pnpm:${id}`, line: record.line, detail: "integrity changed" });
    }
  }
  return { bumps, added, artifactChanged, ambiguous, urls, entrySources: [...pnpmSources.values()] };
}

export function parseLockfile(file: DiffFile): LockfileParse {
  const format = lockfileFormat(file.path);
  const unattributed: DiffLine[] = [];
  if (format === null || format === "bun-binary") {
    return { bumps: [], added: [], artifactChanged: [], ambiguous: [], unattributed, urls: [], unsupported: true };
  }
  if (format === "pnpm") {
    return { ...parsePnpmLock(file, unattributed), unattributed, unsupported: false };
  }
  const map = new Map<string, Entry>();
  const rangeLines: RangeLine[] = [];
  if (format === "package-lock") parsePackageLock(file, map, unattributed, rangeLines);
  else if (format === "yarn") parseYarnLock(file, map, unattributed);
  else parseBunLock(file, map, unattributed, rangeLines);
  if (format === "yarn") pairYarnSelectors(map);
  const resolved = resolveKeyedEntries(map, format);
  for (const { line, name, range } of rangeLines) {
    const newVersions = [
      ...resolved.bumps.filter((b) => b.name === name).map((b) => b.to),
      ...resolved.added.filter((a) => a.name === name).map((a) => a.version ?? ""),
    ];
    const explained = line.kind === "add" ? newVersions.some((v) => satisfies(v, range)) : newVersions.length > 0;
    if (!explained) unattributed.push(line);
  }
  return { ...resolved, unattributed, unsupported: false };
}

const REGISTRY_TARBALL_HOSTS = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);

export function registryUrlMismatch(url: string, name: string, version: string | null | undefined): string | null {
  if (name.includes("|")) return "Yarn selectors do not resolve to one package";
  let parsed: URL;
  try {
    parsed = new URL(url.replace(/#.*$/, ""));
  } catch {
    return null;
  }
  if (!REGISTRY_TARBALL_HOSTS.has(parsed.host)) return null;
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return `registry URL path ${parsed.pathname} is not decodable`;
  }
  const base = name.split("/").pop() ?? name;
  const prefix = `/${name}/-/${base}-`;
  if (version !== null && version !== undefined) {
    const expected = `${prefix}${version}.tgz`;
    return path === expected ? null : `URL path ${path} does not match expected ${expected}`;
  }
  return path.startsWith(prefix) && path.endsWith(".tgz") ? null : `URL path ${path} is not a tarball for ${name}`;
}
