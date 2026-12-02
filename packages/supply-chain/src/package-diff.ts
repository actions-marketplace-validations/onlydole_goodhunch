import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { isPureTypeDeclaration, isValidSourceMap } from "./deterministic.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { gitBlobHash } from "./structure.ts";

export class IntegrityError extends Error {}
export class ArchiveLayoutError extends Error {}

export const ARCHIVE_LIMITS = {
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxEntries: 20_000,
} as const;

const STRENGTH: Readonly<Record<string, number>> = { sha1: 1, sha256: 2, sha384: 3, sha512: 4 };

export function verifyIntegrity(bytes: Uint8Array, sri: string): boolean {
  const entries = sri
    .trim()
    .split(/[\s,]+/)
    .map((token) => /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)(?:\?.*)?$/.exec(token))
    .filter((m): m is RegExpExecArray => m !== null);
  if (entries.length === 0) return false;
  const best = Math.max(...entries.map((m) => STRENGTH[m[1] ?? ""] ?? 0));
  const candidates = entries.filter((m) => STRENGTH[m[1] ?? ""] === best);
  const algorithm = candidates[0]?.[1] ?? "sha512";
  const actual = createHash(algorithm).update(bytes).digest("base64");
  return candidates.some((m) => m[2] === actual);
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const OLD_DIR = "__jev_old__";
const NEW_DIR = "__jev_new__";

export function assertTarMemberTypes(tar: Uint8Array): void {
  const allowed = new Set(["0", "\0", "5", "x", "g", "L"]);
  let offset = 0;
  let members = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return;
    const type = String.fromCharCode(header[156] ?? 0);
    if (!allowed.has(type)) {
      const name = Buffer.from(header.subarray(0, 100)).toString("utf8").replace(/\0.*$/s, "");
      throw new ArchiveLayoutError(`archive member ${name} has unsupported type ${JSON.stringify(type)}`);
    }
    const sizeField = Buffer.from(header.subarray(124, 136)).toString("latin1").replace(/[\0 ]+$/g, "").trim();
    if (!/^[0-7]*$/.test(sizeField)) throw new ArchiveLayoutError("archive member has an unreadable size");
    const size = sizeField === "" ? 0 : parseInt(sizeField, 8);
    if (type === "x" || type === "g") {
      // A pax `size` or `linkpath` record changes how tar reads the next member. This walker uses
      // header sizes only, so any such override means it and tar could disagree.
      const records = Buffer.from(tar.subarray(offset + 512, offset + 512 + size)).toString("utf8");
      for (const record of records.split("\n")) {
        const key = /^\d+ ([^=]+)=/.exec(record)?.[1];
        if (key === "size" || key === "linkpath" || key?.startsWith("GNU.sparse")) {
          throw new ArchiveLayoutError(`archive has a pax ${key} override`);
        }
      }
    }
    members += 1;
    if (members > ARCHIVE_LIMITS.maxEntries * 2) throw new ArchiveLayoutError("archive has too many members");
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new ArchiveLayoutError("archive ends without a terminating block");
}

function run(command: string, args: readonly string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new ArchiveLayoutError(`${command} ${args[0] ?? ""} failed: ${(result.stderr ?? "").trim()}`);
  return result.stdout;
}

function extract(tarballBytes: Uint8Array, dest: string): string {
  let tar: Buffer;
  try {
    tar = gunzipSync(tarballBytes, { maxOutputLength: ARCHIVE_LIMITS.maxDecompressedBytes });
  } catch (err) {
    throw new ArchiveLayoutError(`tarball does not decompress within limits: ${err instanceof Error ? err.message : String(err)}`);
  }
  assertTarMemberTypes(tar);
  mkdirSync(dest, { recursive: true });
  const tarPath = `${dest}.tar`;
  writeFileSync(tarPath, tar);

  const names = run("tar", ["-tf", tarPath]).split("\n").filter((n) => n.length > 0);
  if (names.length === 0 || names.length > ARCHIVE_LIMITS.maxEntries) {
    throw new ArchiveLayoutError(`archive has ${names.length} entries`);
  }
  const roots = new Set<string>();
  for (const name of names) {
    const parts = name.replace(/^\.\//, "").split("/").filter((p) => p.length > 0);
    if (name.startsWith("/") || parts.includes("..") || parts.length === 0) {
      throw new ArchiveLayoutError(`unsafe archive entry ${name}`);
    }
    roots.add(parts[0] ?? "");
  }
  if (roots.size !== 1) throw new ArchiveLayoutError(`archive has ${roots.size} top-level entries, expected one`);

  run("tar", ["-xf", tarPath, "-C", dest, "--no-same-owner"]);
  const root = join(dest, [...roots][0] ?? "");
  if (!lstatSync(root).isDirectory()) throw new ArchiveLayoutError("archive root is not a directory");

  let count = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stat = lstatSync(full);
      count += 1;
      if (count > ARCHIVE_LIMITS.maxEntries) throw new ArchiveLayoutError("archive has too many entries");
      if (stat.isDirectory()) walk(full);
      else if (!stat.isFile()) throw new ArchiveLayoutError(`archive entry ${full.slice(root.length + 1)} is not a regular file`);
      else if (stat.nlink !== 1) throw new ArchiveLayoutError(`archive entry ${full.slice(root.length + 1)} is a hard link`);
    }
  };
  walk(root);
  return root;
}

export interface PackageDiffParams {
  readonly name: string;
  readonly fromTarball: string;
  readonly toTarball: string;
  readonly fromIntegrity: string;
  readonly toIntegrity: string;
  readonly fromVersion: string;
  readonly toVersion: string;
}

function assertManifestIdentity(root: string, name: string, version: string, label: string): void {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    throw new ArchiveLayoutError(`${label} archive has no readable package.json`);
  }
  const record = (typeof manifest === "object" && manifest !== null ? manifest : {}) as Record<string, unknown>;
  if (record.name !== name || record.version !== version) {
    throw new ArchiveLayoutError(`${label} archive is ${String(record.name)}@${String(record.version)}, expected ${name}@${version}`);
  }
}

export interface PackageDiffResult {
  readonly diff: string;
  readonly manifestBlob: string;
  readonly verifiedDataBlobs: Readonly<Record<string, string>>;
}

const FULL_SHA1 = /^[0-9a-f]{40}$/;

function verifyInertPackageFiles(diff: string, newRoot: string, prefix: string): Record<string, string> {
  const verified: Record<string, string> = {};
  for (const file of parseUnifiedDiff(diff, "package")) {
    if (file.incomplete || file.binary || file.status === "deleted") continue;
    if (file.newBlob === null || !FULL_SHA1.test(file.newBlob)) continue;
    const isMap = /\.map$/i.test(file.path);
    const isDts = /\.d\.[cm]?ts$/i.test(file.path);
    if (!isMap && !isDts) continue;
    if (!file.path.startsWith(prefix)) continue;
    const rel = file.path.slice(prefix.length);
    if (rel === "" || rel.startsWith("/") || rel.split("/").includes("..")) continue;
    const fullPath = join(newRoot, rel);
    if (!existsSync(fullPath)) continue;
    let bytes: Uint8Array;
    try {
      const stat = lstatSync(fullPath);
      if (!stat.isFile()) continue;
      bytes = new Uint8Array(readFileSync(fullPath));
    } catch {
      continue;
    }
    if (gitBlobHash(bytes) !== file.newBlob) continue;
    if (bytes.includes(0)) continue;
    let text: string;
    try {
      text = STRICT_UTF8.decode(bytes);
    } catch {
      continue;
    }
    if (isMap ? isValidSourceMap(text) : isPureTypeDeclaration(text)) {
      verified[file.path] = file.newBlob;
    }
  }
  return verified;
}

export function buildPackageDiffDetailed(params: PackageDiffParams): PackageDiffResult {
  if (!PACKAGE_NAME.test(params.name)) throw new Error(`invalid package name ${params.name}`);
  const archives: Uint8Array[] = [];
  for (const [label, file, sri] of [
    ["from", params.fromTarball, params.fromIntegrity],
    ["to", params.toTarball, params.toIntegrity],
  ] as const) {
    const content = readFileSync(file);
    if (!verifyIntegrity(content, sri)) {
      throw new IntegrityError(`${label} tarball ${file} does not match lockfile integrity`);
    }
    archives.push(content);
  }

  const work = mkdtempSync(join(tmpdir(), "jev-pkgdiff-"));
  try {
    const oldRoot = extract(archives[0] ?? new Uint8Array(), join(work, "old"));
    const newRoot = extract(archives[1] ?? new Uint8Array(), join(work, "new"));
    assertManifestIdentity(oldRoot, params.name, params.fromVersion, "from");
    assertManifestIdentity(newRoot, params.name, params.toVersion, "to");
    const stage = join(work, "stage");
    mkdirSync(stage);
    renameSync(oldRoot, join(stage, OLD_DIR));
    renameSync(newRoot, join(stage, NEW_DIR));
    const prefix = `node_modules/${params.name}/`;
    const result = spawnSync(
      "git",
      [
        "-c",
        "core.quotepath=off",
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--full-index",
        `--src-prefix=a/${prefix}`,
        `--dst-prefix=b/${prefix}`,
        OLD_DIR,
        NEW_DIR,
      ],
      { cwd: stage, maxBuffer: 512 * 1024 * 1024 },
    );
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(`git diff failed: ${result.stderr.toString("utf8").trim()}`);
    }
    const diff = rewriteStagedPaths(decodeSections(result.stdout), prefix);
    const manifestBlob = gitBlobHash(new Uint8Array(readFileSync(join(stage, NEW_DIR, "package.json"))));
    const verifiedDataBlobs = verifyInertPackageFiles(diff, join(stage, NEW_DIR), prefix);
    return { diff, manifestBlob, verifiedDataBlobs };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function buildPackageDiff(params: PackageDiffParams): string {
  return buildPackageDiffDetailed(params).diff;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });
const SECTION_MARKER = Buffer.from("\ndiff --git ");

export function decodeSections(raw: Uint8Array): string {
  const buf = Buffer.from(raw);
  if (buf.length === 0) return "";
  const starts = [0];
  let at = buf.indexOf(SECTION_MARKER);
  while (at !== -1) {
    starts.push(at + 1);
    at = buf.indexOf(SECTION_MARKER, at + 1);
  }
  return starts
    .map((start, i) => buf.subarray(start, starts[i + 1] ?? buf.length))
    .map((section) => {
      if (!section.includes(0)) {
        try {
          return STRICT_UTF8.decode(section);
        } catch {
        }
      }
      const lines = section.toString("latin1").split("\n");
      const header = lines[0] ?? "";
      const paths = /^diff --git (a\/\S+) (b\/\S+)$/.exec(header);
      const meta = lines.slice(1).filter((l) => /^(?:new|deleted) file mode |^(?:old|new) mode /.test(l));
      return [header, ...meta, `Binary files ${paths?.[1] ?? "a/unknown"} and ${paths?.[2] ?? "b/unknown"} differ`, ""].join("\n");
    })
    .join("");
}

export function rewriteStagedPaths(diff: string, prefix: string): string {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // git prints `a/<prefix><token>/path` on diff and ---/+++ lines and bare `<token>/path` on rename lines.
  const tokens = new RegExp(`(?:${escaped})?(?:${OLD_DIR}|${NEW_DIR})/`, "g");
  let inHunk = false;
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) inHunk = false;
      else if (line.startsWith("@@")) inHunk = true;
      return inHunk ? line : line.replace(tokens, prefix);
    })
    .join("\n");
}
