import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isRecord, type GhExec } from "@goodhunch/core";
import { MANIFEST_FILE, type ImageManifest, type ImageManifestEntry } from "./artifacts.ts";
import type { ScreenshotImages } from "./summary.ts";

/**
 * Hosts a run's screenshot images on a hidden ref so a public pull request can show them.
 *
 * The Actions GITHUB_TOKEN can't upload user attachments, but with `contents: write` it can make
 * a commit through the git data API. The commit has no parent and holds only the PNGs, and the
 * ref `refs/goodhunch/runs/<run_id>` keeps it alive. Refs outside `refs/heads` and `refs/tags`
 * don't show as branches or tags, and they never trigger a push workflow. On a public repository,
 * `raw.githubusercontent.com/<owner>/<repo>/<commit>/<file>` serves the files to anyone. A
 * scheduled prune deletes old run refs.
 */

export const RUN_REF_PREFIX = "refs/goodhunch/runs/";
/** Most screenshots hosted for one run. The summary shows at most this many in detail. */
export const MAX_HOSTED_SCREENSHOTS = 10;
export const MAX_HOSTED_FILE_BYTES = 5 * 2 ** 20;
export const MAX_HOSTED_TOTAL_BYTES = 40 * 2 ** 20;

const FILE_NAME = /^[A-Za-z0-9._-]{1,120}\.png$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const BANDS = new Set(["flag", "uncertain", "clear"]);
const STATUSES = new Set(["unchanged", "scored", "failed", "invalid-image"]);

export class ImageHostingError extends Error {}

function nameOrNull(value: unknown): string | null {
  return typeof value === "string" && FILE_NAME.test(value) ? value : null;
}

/** Reads `manifest.json` from an overlays directory. Any entry with an unexpected shape is dropped. */
export function readImageManifest(dir: string): ImageManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8"));
  } catch {
    return { schemaVersion: 1, entries: [], sheet: null };
  }
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.entries)) return { schemaVersion: 1, entries: [], sheet: null };
  const entries: ImageManifestEntry[] = [];
  for (const e of raw.entries) {
    if (!isRecord(e) || typeof e.imagePath !== "string" || typeof e.doc !== "string" || typeof e.line !== "number") continue;
    if (typeof e.band !== "string" || !BANDS.has(e.band) || typeof e.status !== "string" || !STATUSES.has(e.status)) continue;
    entries.push({
      imagePath: e.imagePath,
      doc: e.doc,
      line: e.line,
      band: e.band as ImageManifestEntry["band"],
      status: e.status as ImageManifestEntry["status"],
      before: nameOrNull(e.before),
      after: nameOrNull(e.after),
      focus: nameOrNull(e.focus),
    });
  }
  return { schemaVersion: 1, entries, sheet: nameOrNull(raw.sheet) };
}

/** The screenshots worth hosting, flagged first, then for review, in manifest order, capped. */
export function hostedEntries(manifest: ImageManifest): ImageManifestEntry[] {
  const rank = { flag: 0, uncertain: 1, clear: 2 } as const;
  return manifest.entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.band !== "clear" || e.status === "failed")
    .sort((a, b) => rank[a.e.band] - rank[b.e.band] || a.i - b.i)
    .slice(0, MAX_HOSTED_SCREENSHOTS)
    .map(({ e }) => e);
}

async function api(gh: GhExec, method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
  const out = await gh(["api", "--method", method, path, "--input", "-"], { input: JSON.stringify(body) });
  if (out.code !== 0) throw new ImageHostingError(`gh api ${method} ${path} exited ${out.code}: ${out.stderr.trim().slice(0, 300)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.stdout);
  } catch {
    throw new ImageHostingError(`gh api ${method} ${path} returned something that isn't JSON`);
  }
  if (!isRecord(parsed)) throw new ImageHostingError(`gh api ${method} ${path} returned something that isn't an object`);
  return parsed;
}

function sha(record: Record<string, unknown>, what: string): string {
  if (typeof record.sha !== "string" || !/^[0-9a-f]{40,64}$/.test(record.sha)) throw new ImageHostingError(`${what} came back without a SHA`);
  return record.sha;
}

export interface PublishedImages {
  readonly ref: string;
  readonly commit: string;
  readonly images: Record<string, ScreenshotImages>;
  readonly files: number;
  readonly bytes: number;
}

/**
 * Commits the hosted screenshots' PNGs to `refs/goodhunch/runs/<runId>` and returns their raw URLs
 * by screenshot path. Returns null when there is nothing to host. A rerun of the same run moves
 * the ref to its new commit.
 */
export async function publishRunImages(options: {
  readonly gh: GhExec;
  readonly repo: string;
  readonly runId: string;
  readonly dir: string;
  readonly manifest?: ImageManifest;
  readonly readFile?: (path: string) => Uint8Array;
}): Promise<PublishedImages | null> {
  const { gh, repo, runId, dir } = options;
  if (!REPO.test(repo)) throw new ImageHostingError(`repo must be owner/name, got ${JSON.stringify(repo)}`);
  if (!RUN_ID.test(runId)) throw new ImageHostingError(`run ID must be digits, got ${JSON.stringify(runId)}`);
  const read = options.readFile ?? ((p: string) => readFileSync(p));
  const entries = hostedEntries(options.manifest ?? readImageManifest(dir));

  const files = new Map<string, Uint8Array>();
  let bytes = 0;
  for (const e of entries) {
    for (const name of [e.before, e.after, e.focus]) {
      if (name === null || files.has(name)) continue;
      const path = join(dir, name);
      const size = options.readFile === undefined ? statSync(path).size : read(path).length;
      if (size > MAX_HOSTED_FILE_BYTES || bytes + size > MAX_HOSTED_TOTAL_BYTES) continue;
      files.set(name, read(path));
      bytes += size;
    }
  }
  if (files.size === 0) return null;

  const sortedFiles = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const tree: ({ path: string; mode: "100644"; type: "blob"; sha: string } | undefined)[] = new Array(sortedFiles.length);
  const concurrency = Math.min(6, sortedFiles.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= sortedFiles.length) return;
        const [name, data] = sortedFiles[index]!;
        const blob = await api(gh, "POST", `repos/${repo}/git/blobs`, { content: Buffer.from(data).toString("base64"), encoding: "base64" });
        tree[index] = { path: name, mode: "100644", type: "blob", sha: sha(blob, `blob ${name}`) };
      }
    }),
  );
  const treeSha = sha(await api(gh, "POST", `repos/${repo}/git/trees`, { tree }), "tree");
  const commit = sha(
    await api(gh, "POST", `repos/${repo}/git/commits`, {
      message: `docs-drift screenshots for run ${runId}\n\nHeld by ${RUN_REF_PREFIX}${runId} for the check run's images. A scheduled job deletes the ref.`,
      tree: treeSha,
      parents: [],
    }),
    "commit",
  );
  const ref = `${RUN_REF_PREFIX}${runId}`;
  try {
    await api(gh, "POST", `repos/${repo}/git/refs`, { ref, sha: commit });
  } catch {
    // A rerun of the same run already made the ref, so move it.
    await api(gh, "PATCH", `repos/${repo}/git/${ref}`, { sha: commit, force: true });
  }

  const url = (name: string | null) => (name !== null && files.has(name) ? `https://raw.githubusercontent.com/${repo}/${commit}/${name}` : undefined);
  const images: Record<string, ScreenshotImages> = {};
  for (const e of entries) {
    const before = url(e.before);
    const after = url(e.after);
    const focus = url(e.focus);
    images[e.imagePath] = { ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}), ...(focus !== undefined ? { focus } : {}) };
  }
  return { ref, commit, images, files: files.size, bytes };
}

/** Focus card file names by screenshot path, for attach mode, where `gh` uploads the local files. */
export function attachImages(manifest: ImageManifest): Record<string, ScreenshotImages> {
  const images: Record<string, ScreenshotImages> = {};
  for (const e of hostedEntries(manifest)) {
    if (e.focus !== null) images[e.imagePath] = { focus: e.focus };
  }
  return images;
}

/** Reads an images JSON file written by `publish-images`, keeping only https URLs. */
export function readImagesFile(path: string): Record<string, ScreenshotImages> {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const out: Record<string, ScreenshotImages> = {};
  if (!isRecord(raw) || !isRecord(raw.images)) return out;
  for (const [imagePath, value] of Object.entries(raw.images)) {
    if (!isRecord(value)) continue;
    const pick = (k: "before" | "after" | "focus") => (typeof value[k] === "string" && (value[k] as string).startsWith("https://") ? (value[k] as string) : undefined);
    const before = pick("before");
    const after = pick("after");
    const focus = pick("focus");
    out[imagePath] = { ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}), ...(focus !== undefined ? { focus } : {}) };
  }
  return out;
}
