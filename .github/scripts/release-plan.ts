// Plans a GoodHunch release for .github/workflows/release.yml.
//
// The plan reads the published release, its tag, and the major tag from the GitHub API, then
// decides whether the major tag (such as v1) moves to the release commit. It never writes. The
// workflow's tag job does the one write, and only when the plan says so and dry run is off.
//
// The rules follow immutable releases. A published immutable release locks its own tag, so the
// version tag (v1.2.3) carries the release and the major tag stays a bare tag with no release,
// which keeps it movable. The major tag only moves forward, to the newest stable release of
// its line.
//
// Usage
//   bun .github/scripts/release-plan.ts plan      Plan from the event and write step outputs
//   bun .github/scripts/release-plan.ts actions   Check that no action needs a build step

import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ReleaseFacts {
  /** The published release for the version tag, or null when there is none. */
  readonly release: { readonly draft: boolean; readonly prerelease: boolean; readonly immutable: boolean } | null;
  /** The commit the version tag points at, or null when the tag is missing. */
  readonly versionSha: string | null;
  /** True when the version commit is on the default branch. */
  readonly onDefaultBranch: boolean;
  /** The commit the major tag points at now, or null when the major tag is missing. */
  readonly majorSha: string | null;
  /** True when a release exists for the major tag itself, which would lock it. */
  readonly majorHasRelease: boolean;
  /** Tag names of every published, stable release in the repository. */
  readonly stableReleases: readonly string[];
}

export interface PlanInput {
  readonly event: string;
  /** The version from the release event or the workflow_dispatch input. */
  readonly version: string;
  /** The workflow_dispatch dry_run input as a string. Empty on release events. */
  readonly dryRunInput: string;
}

export interface ReleasePlan {
  readonly version: string;
  readonly major: string;
  readonly sha: string;
  readonly dryRun: boolean;
  /** create and update move the major tag. none leaves it alone. */
  readonly action: "create" | "update" | "none";
  /** The commit the major tag pointed at when the plan ran, for a compare-and-swap update. */
  readonly majorFrom: string;
  readonly notes: readonly string[];
  readonly errors: readonly string[];
}

const SEMVER = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const SHA = /^[0-9a-f]{40}$/;

export function parseVersion(version: string): { major: number; minor: number; patch: number; pre: string | null } | null {
  const m = SEMVER.exec(version);
  if (m === null) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

/** Compares two stable versions. Negative when a is older than b. */
export function compareStable(a: string, b: string): number {
  const pa = parseVersion(a)!;
  const pb = parseVersion(b)!;
  return pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
}

/** Release events always dry run. Only an explicit workflow_dispatch with dry_run false writes. */
export function isDryRun(input: PlanInput): boolean {
  return !(input.event === "workflow_dispatch" && input.dryRunInput === "false");
}

/** Validates an input version before any API call, so a bad value never reaches a URL. */
export function versionError(version: string): string | null {
  if (parseVersion(version) === null) return `The version ${JSON.stringify(version)} isn't a tag like v1.2.3.`;
  return null;
}

export function planRelease(input: PlanInput, facts: ReleaseFacts): ReleasePlan {
  const dryRun = isDryRun(input);
  const parsed = parseVersion(input.version);
  const notes: string[] = [];
  const errors: string[] = [];
  const base = { version: input.version, dryRun, majorFrom: facts.majorSha ?? "" };
  if (parsed === null) {
    return { ...base, major: "", sha: "", action: "none", notes, errors: [versionError(input.version)!] };
  }
  const major = `v${parsed.major}`;
  const sha = facts.versionSha ?? "";

  if (facts.release === null) errors.push(`No published release has the tag ${input.version}. Publish the release first.`);
  else if (facts.release.draft) errors.push(`The release ${input.version} is still a draft. Publish it first.`);
  if (facts.versionSha === null || !SHA.test(facts.versionSha)) errors.push(`The tag ${input.version} doesn't resolve to a commit.`);
  else if (!facts.onDefaultBranch) errors.push(`The tag ${input.version} points at ${sha}, which isn't on the default branch.`);
  if (facts.majorHasRelease) {
    errors.push(`A release exists for ${major}. ${major} has to stay a bare tag with no release, or immutability locks it. Delete that release by hand.`);
  }
  if (facts.release !== null && !facts.release.immutable) {
    const message = `The release ${input.version} isn't immutable. Turn on release immutability in the repository settings, then publish a new patch release.`;
    if (dryRun) notes.push(message);
    else errors.push(message);
  }

  let action: ReleasePlan["action"] = "none";
  if (errors.length > 0) return { ...base, major, sha, action, notes, errors };
  if (parsed.pre !== null || facts.release?.prerelease === true) {
    notes.push(`${input.version} is a prerelease, so ${major} doesn't move.`);
  } else {
    const line = facts.stableReleases.filter((t) => {
      const p = parseVersion(t);
      return p !== null && p.pre === null && p.major === parsed.major;
    });
    const newest = [...line, input.version].sort(compareStable).at(-1)!;
    if (compareStable(input.version, newest) < 0) {
      notes.push(`${major} stays on the newer release ${newest}.`);
    } else if (facts.majorSha === sha) {
      notes.push(`${major} already points at ${sha}.`);
    } else {
      action = facts.majorSha === null ? "create" : "update";
      notes.push(
        facts.majorSha === null ? `${major} will be created at ${sha}.` : `${major} will move from ${facts.majorSha} to ${sha}.`,
      );
    }
  }
  return { ...base, major, sha, action, notes, errors };
}

/** Markdown for the job summary. Fixed templates only. */
export function renderPlan(plan: ReleasePlan, repository: string): string {
  // A version that failed validation never goes into the Markdown, where a newline could add lines.
  const lines = [plan.major ? `## Release plan for ${plan.version}` : "## Release plan", ""];
  lines.push(`- Mode: ${plan.dryRun ? "dry run, nothing is written" : "live, the tag job moves the major tag"}`);
  if (plan.sha) lines.push(`- Commit: \`${plan.sha}\``);
  if (plan.major) lines.push(`- Major tag: \`${plan.major}\`, action \`${plan.action}\``);
  for (const note of plan.notes) lines.push(`- ${note}`);
  for (const error of plan.errors) lines.push(`- Error: ${error}`);
  if (plan.action !== "none") {
    lines.push("", "To move the major tag by hand instead, run this from a clone with push access.", "", "```sh");
    lines.push(`git fetch origin tag ${plan.version}`);
    lines.push(`git tag -f ${plan.major} ${plan.sha}`);
    lines.push(`git push -f https://github.com/${repository}.git refs/tags/${plan.major}`);
    lines.push("```");
  }
  return `${lines.join("\n")}\n`;
}

type Api = (path: string) => Promise<{ status: number; body: unknown }>;

/** Resolves a tag to its commit, peeling annotated tags. */
async function tagCommit(api: Api, repo: string, tag: string): Promise<string | null> {
  const ref = await api(`/repos/${repo}/git/ref/tags/${tag}`);
  if (ref.status === 404) return null;
  if (ref.status !== 200) throw new Error(`GET git/ref/tags/${tag} returned ${ref.status}`);
  let object = (ref.body as { object: { type: string; sha: string } }).object;
  for (let depth = 0; object.type === "tag" && depth < 5; depth++) {
    const tagObject = await api(`/repos/${repo}/git/tags/${object.sha}`);
    if (tagObject.status !== 200) throw new Error(`GET git/tags/${object.sha} returned ${tagObject.status}`);
    object = (tagObject.body as { object: { type: string; sha: string } }).object;
  }
  return object.type === "commit" ? object.sha : null;
}

export async function gatherFacts(api: Api, repo: string, version: string): Promise<ReleaseFacts> {
  const parsed = parseVersion(version);
  if (parsed === null) throw new Error(versionError(version)!);
  const major = `v${parsed.major}`;
  const release = await api(`/repos/${repo}/releases/tags/${version}`);
  if (release.status !== 200 && release.status !== 404) throw new Error(`GET releases/tags/${version} returned ${release.status}`);
  const versionSha = await tagCommit(api, repo, version);
  let onDefaultBranch = false;
  if (versionSha !== null) {
    const meta = await api(`/repos/${repo}`);
    if (meta.status !== 200) throw new Error(`GET repo returned ${meta.status}`);
    const branch = (meta.body as { default_branch: string }).default_branch;
    const compare = await api(`/repos/${repo}/compare/${encodeURIComponent(branch)}...${versionSha}`);
    if (compare.status !== 200) throw new Error(`GET compare returned ${compare.status}`);
    const status = (compare.body as { status: string }).status;
    onDefaultBranch = status === "identical" || status === "behind";
  }
  const majorSha = await tagCommit(api, repo, major);
  const majorRelease = await api(`/repos/${repo}/releases/tags/${major}`);
  if (majorRelease.status !== 200 && majorRelease.status !== 404) throw new Error(`GET releases/tags/${major} returned ${majorRelease.status}`);
  const list = await api(`/repos/${repo}/releases?per_page=100`);
  if (list.status !== 200) throw new Error(`GET releases returned ${list.status}`);
  const stableReleases = (list.body as { tag_name: string; draft: boolean; prerelease: boolean }[])
    .filter((r) => !r.draft && !r.prerelease)
    .map((r) => r.tag_name);
  const body = release.body as { draft?: boolean; prerelease?: boolean; immutable?: boolean };
  return {
    release: release.status === 200 ? { draft: body.draft === true, prerelease: body.prerelease === true, immutable: body.immutable === true } : null,
    versionSha,
    onDefaultBranch,
    majorSha,
    majorHasRelease: majorRelease.status === 200,
    stableReleases,
  };
}

/**
 * Every action in this repository is composite and runs TypeScript with Bun from the pinned
 * checkout, so a release builds no dist. A JavaScript action would need a committed build and the
 * node24 runtime, so this check fails until the release workflow learns to build one.
 */
export function actionsNeedingBuild(root: string): string[] {
  const files = ["action.yml"];
  for (const d of readdirSync(join(root, "actions"), { withFileTypes: true })) {
    if (d.isDirectory()) files.push(join("actions", d.name, "action.yml"));
  }
  return files.filter((file) => {
    const meta = Bun.YAML.parse(readFileSync(join(root, file), "utf8")) as { runs?: { using?: string } };
    return meta.runs?.using !== "composite";
  });
}

function githubApi(token: string, baseUrl: string): Api {
  return async (path) => {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  };
}

async function main(argv: string[]): Promise<number> {
  const env = process.env;
  if (argv[0] === "actions") {
    const bad = actionsNeedingBuild(join(import.meta.dir, "..", ".."));
    for (const file of bad) console.log(`::error file=${file}::${file} isn't a composite action, so it needs a build step this workflow doesn't have.`);
    if (bad.length === 0) console.log("Every action is composite. No dist to build.");
    return bad.length === 0 ? 0 : 1;
  }
  if (argv[0] !== "plan") {
    console.error("usage: release-plan.ts plan|actions");
    return 64;
  }
  const event = env.EVENT_NAME ?? "";
  const version = (event === "release" ? env.RELEASE_TAG : env.INPUT_VERSION) ?? "";
  const repository = env.GITHUB_REPOSITORY ?? "";
  const input: PlanInput = { event, version, dryRunInput: env.INPUT_DRY_RUN ?? "" };
  const early = versionError(version);
  const plan = early
    ? planRelease(input, { release: null, versionSha: null, onDefaultBranch: false, majorSha: null, majorHasRelease: false, stableReleases: [] })
    : planRelease(input, await gatherFacts(githubApi(env.GH_TOKEN ?? "", env.GITHUB_API_URL ?? "https://api.github.com"), repository, version));
  const summary = renderPlan(plan, repository);
  process.stdout.write(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  // Outputs only go out for a clean plan, so a bad input never reaches a later job.
  if (env.GITHUB_OUTPUT && plan.errors.length === 0) {
    const out = [`version=${plan.version}`, `sha=${plan.sha}`, `major=${plan.major}`, `major_from=${plan.majorFrom}`, `action=${plan.action}`, `dry_run=${plan.dryRun}`];
    appendFileSync(env.GITHUB_OUTPUT, `${out.join("\n")}\n`);
  }
  for (const error of plan.errors) console.log(`::error title=release::${error}`);
  return plan.errors.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
