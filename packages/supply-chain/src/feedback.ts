import {
  COMMIT_STATUS_DESCRIPTION_LIMIT,
  FIXED_TEMPLATE_NOTE,
  GITHUB_MARKDOWN_LIMIT,
  MAX_CHECK_RUN_TOTAL_ANNOTATIONS,
  code,
  fitMarkdown,
  inlineFingerprint,
  p2,
  plural,
  type CheckRunAnnotation,
  type CommitStatusState,
  type InlineCommentInput,
  type RunContext,
} from "@goodhunch/core";
import { RULES, type RuleId, type StaticFinding } from "./deterministic.ts";
import { parseUnifiedDiff, type DiffFile } from "./diff.ts";
import type { GateReport } from "./gate.ts";
import { BEHAVIOR_LABELS, packagePath } from "./summary.ts";
import { questionKeysFor } from "./gate.ts";

/**
 * Commit status descriptors, GitHub Checks API payloads, and diff-anchored inline pull request
 * review comments for supply-chain. Every surface uses fixed templates filled with deterministic
 * rules, paths, and Jev probabilities. No model-written prose enters any GitHub thread.
 */

export interface SupplyChainStatusPayload {
  readonly state: CommitStatusState;
  readonly description: string;
}

export interface SupplyChainCheckRunPayload {
  readonly conclusion: "success" | "failure";
  readonly output: {
    readonly title: string;
    readonly summary: string;
    readonly annotations: readonly CheckRunAnnotation[];
  };
}

export interface SupplyChainInlinePayload {
  readonly reviewBody: string;
  readonly comments: readonly InlineCommentInput[];
  readonly unanchored: number;
  readonly resolveOutdated: boolean;
}

const CHECK_RUN_MAX_MESSAGE = 4_000;

function clipStatus(text: string): string {
  const chars = [...text];
  return chars.length <= COMMIT_STATUS_DESCRIPTION_LIMIT ? text : `${chars.slice(0, COMMIT_STATUS_DESCRIPTION_LIMIT - 1).join("")}…`;
}

function uniqueRuleIds(findings: readonly StaticFinding[], severity?: StaticFinding["severity"]): RuleId[] {
  return [...new Set(findings.filter((f) => severity === undefined || f.severity === severity).map((f) => f.rule))].sort();
}

function topJevSignal(report: GateReport): string | null {
  const a = report.jev.answers;
  if (a === null) return null;
  let best: { key: keyof typeof BEHAVIOR_LABELS; p: number } | null = null;
  for (const key of questionKeysFor(a.changeKind)) {
    const p = a.behaviors[key];
    if (typeof p === "number" && Number.isFinite(p) && (best === null || p > best.p)) best = { key, p };
  }
  return best === null ? null : `${BEHAVIOR_LABELS[best.key]} (${p2(best.p)})`;
}

/** Builds the GitHub Commit Status state and <=140-character description for a gate report. */
export function buildSupplyChainStatus(report: GateReport): SupplyChainStatusPayload {
  if (report.decision === "auto-merge-safe") {
    const detail =
      report.jev.status === "ok" && report.jev.routingProbability !== null
        ? `0 findings, Jev p ${p2(report.jev.routingProbability)}`
        : "deterministic clear";
    return { state: "success", description: clipStatus(`Safe to merge · ${detail}`) };
  }
  if (report.decision === "human-review" && report.clearedBy !== null) {
    return {
      state: "success",
      description: clipStatus(`Approved by ${report.clearedBy.login} on ${report.clearedBy.commitId.slice(0, 12)}`),
    };
  }
  if (report.decision === "block-and-escalate") {
    const deny = uniqueRuleIds(report.deterministic.findings, "deny");
    const reason =
      deny.length > 0
        ? deny.slice(0, 3).map((id) => `${id} ${RULES[id].slug}`).join(", ")
        : topJevSignal(report) ?? `Jev p ${p2(report.jev.routingProbability)}`;
    return { state: "failure", description: clipStatus(`Blocked · ${reason} · do not merge`) };
  }
  const review = uniqueRuleIds(report.deterministic.findings, "review");
  const reason =
    report.jev.status === "failed-closed"
      ? "Jev unavailable (fail closed)"
      : review.length > 0
        ? review.slice(0, 3).map((id) => `${id} ${RULES[id].slug}`).join(", ")
        : topJevSignal(report) ?? "manual review required";
  return { state: "failure", description: clipStatus(`Needs review · ${reason} · approve head to clear`) };
}

/** Builds a Checks API check run payload with structured annotations for up to 150 findings. */
export function buildSupplyChainCheckRun(
  report: GateReport,
  summaryMarkdown: string,
  reportUrl: string | null = null,
): SupplyChainCheckRunPayload {
  const scope = new Map(report.deterministic.files.map((f) => [f.path, f.scope] as const));
  const bumpFileByPkg = new Map<string, string>();
  for (const b of report.deterministic.bumps) {
    const key = b.ecosystem === "github-actions" ? `actions/${b.name}` : `node_modules/${b.name}`;
    if (!bumpFileByPkg.has(key)) bumpFileByPkg.set(key, b.file);
  }
  const fallbackRepoFile = report.deterministic.files.find((f) => f.scope === "repo")?.path ?? null;

  const ordered = [...report.deterministic.findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "deny" ? -1 : 1));
  const annotations: CheckRunAnnotation[] = [];
  for (const f of ordered) {
    if (annotations.length >= MAX_CHECK_RUN_TOTAL_ANNOTATIONS) break;
    const isDep = scope.get(f.file) === "dependency" || (scope.get(f.file) === undefined && packagePath(f.file) !== null);
    const title = `${f.rule} ${RULES[f.rule].slug}`;
    const level: CheckRunAnnotation["annotation_level"] = f.severity === "deny" ? "failure" : "warning";
    if (!isDep) {
      const line = f.line !== null && f.line >= 1 ? f.line : 1;
      const msg = `${RULES[f.rule].title}. ${f.evidence}`;
      annotations.push({
        path: f.file,
        start_line: line,
        end_line: line,
        annotation_level: level,
        title,
        message: msg.length > CHECK_RUN_MAX_MESSAGE ? `${msg.slice(0, CHECK_RUN_MAX_MESSAGE - 1)}…` : msg,
      });
      continue;
    }
    const pkg = packagePath(f.file);
    const repoPath = (pkg !== null ? bumpFileByPkg.get(pkg.root) : undefined) ?? fallbackRepoFile;
    if (repoPath === null) continue;
    const where = `${f.file}${f.line !== null ? `:${f.line}` : ""}`;
    const msg = `${RULES[f.rule].title} in ${where}. ${f.evidence}`;
    annotations.push({
      path: repoPath,
      start_line: 1,
      end_line: 1,
      annotation_level: level,
      title: `${title} in package`,
      message: msg.length > CHECK_RUN_MAX_MESSAGE ? `${msg.slice(0, CHECK_RUN_MAX_MESSAGE - 1)}…` : msg,
    });
  }

  const status = buildSupplyChainStatus(report);
  const reportLink = reportUrl === null ? "the JSON report" : `the [JSON report](${reportUrl})`;
  const summary = fitMarkdown(summaryMarkdown, GITHUB_MARKDOWN_LIMIT, `Summary truncated. See ${reportLink}.`);
  return {
    conclusion: report.exitCode === 0 ? "success" : "failure",
    output: {
      title: status.description,
      summary,
      annotations,
    },
  };
}

interface RepoDiffLines {
  readonly right: Map<number, string>;
  readonly rightAdded: Map<number, string>;
  readonly firstRight: number | null;
}

function indexRepoDiff(diff: string | readonly DiffFile[]): Map<string, RepoDiffLines> {
  const files = typeof diff === "string" ? parseUnifiedDiff(diff) : diff;
  const out = new Map<string, RepoDiffLines>();
  for (const file of files) {
    if (file.binary || file.source !== "pr") continue;
    const right = new Map<number, string>();
    const rightAdded = new Map<number, string>();
    let firstRight: number | null = null;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.newLine !== null) {
          right.set(line.newLine, line.text);
          if (line.kind === "add") {
            rightAdded.set(line.newLine, line.text);
            if (firstRight === null) firstRight = line.newLine;
          }
        }
      }
    }
    if (firstRight === null) {
      const first = right.keys().next().value;
      if (typeof first === "number") firstRight = first;
    }
    out.set(file.path, { right, rightAdded, firstRight });
  }
  return out;
}

function findBumpLine(diff: RepoDiffLines, packageName: string): number | null {
  for (const [lineNo, text] of diff.rightAdded) {
    if (text.includes(packageName)) return lineNo;
  }
  for (const [lineNo, text] of diff.right) {
    if (text.includes(packageName)) return lineNo;
  }
  return diff.firstRight;
}

function findMatchingLine(
  map: Map<number, string>,
  pred: (text: string) => boolean,
  claimed?: ReadonlySet<number>,
): number | null {
  for (const [lineNo, text] of map) {
    if (claimed?.has(lineNo) === true) continue;
    if (pred(text)) return lineNo;
  }
  return null;
}

interface JobBlock {
  readonly jobLine: number | null;
  readonly lines: readonly { readonly lineNo: number; readonly text: string; readonly added: boolean }[];
}

function extractJobBlock(diff: RepoDiffLines, jobId: string): JobBlock {
  const escaped = jobId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const jobPattern = new RegExp(`^\\s+${escaped}\\s*:`);
  let seenJobsKey = false;
  for (const text of diff.right.values()) {
    if (/^jobs\s*:/.test(text)) {
      seenJobsKey = true;
      break;
    }
  }
  let inJobs = !seenJobsKey;
  let inJob = false;
  let jobLine: number | null = null;
  let jobIndent = 0;
  const lines: { readonly lineNo: number; readonly text: string; readonly added: boolean }[] = [];
  for (const [lineNo, text] of diff.right) {
    const trimmed = text.trim();
    const indent = trimmed === "" ? -1 : text.search(/\S/);
    if (!inJob) {
      if (!inJobs) {
        if (/^jobs\s*:/.test(text)) inJobs = true;
        continue;
      }
      if (seenJobsKey && trimmed !== "" && !trimmed.startsWith("#") && indent === 0) {
        inJobs = false;
        continue;
      }
      if (!/^\s*-/.test(text) && jobPattern.test(text)) {
        inJob = true;
        jobLine = lineNo;
        jobIndent = indent;
      }
      continue;
    }
    if (trimmed !== "" && !trimmed.startsWith("#") && indent <= jobIndent) break;
    lines.push({ lineNo, text, added: diff.rightAdded.has(lineNo) });
  }
  return { jobLine, lines };
}

function findJobStepUsesLine(
  block: JobBlock,
  stepNum: number | null,
  ref: string,
  claimed?: ReadonlySet<number>,
): number | null {
  const matches = block.lines.filter((l) => /\buses\s*:/.test(l.text) && l.text.includes(ref));
  if (matches.length === 0) return null;

  if (stepNum !== null) {
    let inSteps = false;
    let stepsIndent = -1;
    let itemIndent = -1;
    let currentStep = 0;
    let lastLineNo = -1;
    for (const l of block.lines) {
      if (inSteps && lastLineNo !== -1 && l.lineNo !== lastLineNo + 1) break;
      lastLineNo = l.lineNo;
      const trimmed = l.text.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const indent = l.text.search(/\S/);
      if (!inSteps) {
        if (/^\s*steps\s*:/.test(l.text)) {
          inSteps = true;
          stepsIndent = indent;
        }
        continue;
      }
      if (indent <= stepsIndent) break;
      if (/^\s*-\s+/.test(l.text)) {
        if (itemIndent === -1) itemIndent = indent;
        if (indent === itemIndent) currentStep++;
      }
      if (currentStep === stepNum && /\buses\s*:/.test(l.text) && l.text.includes(ref) && claimed?.has(l.lineNo) !== true) {
        return l.lineNo;
      }
    }
  }

  const unclaimedAdded = matches.find((l) => l.added && claimed?.has(l.lineNo) !== true);
  if (unclaimedAdded !== undefined) return unclaimedAdded.lineNo;
  const unclaimed = matches.find((l) => claimed?.has(l.lineNo) !== true);
  if (unclaimed !== undefined) return unclaimed.lineNo;
  const addedMatch = matches.find((l) => l.added);
  return addedMatch?.lineNo ?? matches[0]!.lineNo;
}

function findRepoFindingLine(diff: RepoDiffLines, f: StaticFinding, claimed?: ReadonlySet<number>): number | null {
  if (f.line !== null && diff.right.has(f.line)) return f.line;

  if (f.rule === "SC003") {
    const jobStep = /^job\s+(\S+)(?:\s+step\s+(\d+))?\s+uses:\s*(\S+)/.exec(f.evidence);
    if (jobStep !== null) {
      const jobId = jobStep[1]!;
      const stepNum = jobStep[2] !== undefined ? Number(jobStep[2]) : null;
      const ref = jobStep[3]!.replace(/^['"]|['"]$/g, "");
      const block = extractJobBlock(diff, jobId);
      const scoped = findJobStepUsesLine(block, stepNum, ref, claimed);
      if (scoped !== null) return scoped;
    }
    const usesMatch = /\buses:\s*(\S+)/.exec(f.evidence);
    const ref = usesMatch?.[1]?.replace(/^['"]|['"]$/g, "") ?? "";
    if (ref !== "") {
      const addedExact = findMatchingLine(diff.rightAdded, (text) => /\buses\s*:/.test(text) && text.includes(ref), claimed);
      if (addedExact !== null) return addedExact;
      const addedLoose = findMatchingLine(diff.rightAdded, (text) => text.includes(ref), claimed);
      if (addedLoose !== null) return addedLoose;
      const exactUnclaimed = findMatchingLine(diff.right, (text) => /\buses\s*:/.test(text) && text.includes(ref), claimed);
      if (exactUnclaimed !== null) return exactUnclaimed;
      const exactAny = findMatchingLine(diff.rightAdded, (text) => /\buses\s*:/.test(text) && text.includes(ref));
      if (exactAny !== null) return exactAny;
      const loose = findMatchingLine(diff.right, (text) => text.includes(ref));
      if (loose !== null) return loose;
    }
  }

  if (f.rule === "SC004") {
    const secretsMatch = /^job\s+(\S+)\s+now inherits all secrets(?=\s|$)/.exec(f.evidence);
    if (secretsMatch !== null) {
      const block = extractJobBlock(diff, secretsMatch[1]!);
      const hit =
        block.lines.find((l) => l.added && /\bsecrets\s*:\s*inherit\b/.test(l.text)) ??
        block.lines.find((l) => /\bsecrets\s*:\s*inherit\b/.test(l.text));
      if (hit !== undefined) return hit.lineNo;
      if (block.jobLine !== null) return block.jobLine;
    }
    const jobMatch = /^job\s+(\S+)\s+permissions(?=\s|$)/.exec(f.evidence);
    if (jobMatch !== null) {
      const block = extractJobBlock(diff, jobMatch[1]!);
      const jobPerm = block.lines.find((l) => /^\s*permissions\s*:/.test(l.text));
      if (jobPerm !== undefined) return jobPerm.lineNo;
      const topPerm = findMatchingLine(diff.right, (text) => /^permissions\s*:/.test(text));
      if (topPerm !== null) return topPerm;
      if (block.jobLine !== null) return block.jobLine;
    }
    const topPerm = findMatchingLine(diff.right, (text) => /^permissions\s*:/.test(text));
    if (topPerm !== null) return topPerm;
    const permLine = findMatchingLine(diff.right, (text) => /^\s*permissions\s*:/.test(text));
    if (permLine !== null) return permLine;
  }

  if (f.rule === "SC005") {
    const trig = /\b(pull_request_target|workflow_run)\b/.exec(f.evidence)?.[1];
    if (trig !== undefined) {
      const addedHit = findMatchingLine(diff.rightAdded, (text) => text.includes(trig), claimed);
      if (addedHit !== null) return addedHit;
      const hit = findMatchingLine(diff.right, (text) => text.includes(trig), claimed);
      if (hit !== null) return hit;
    }
  }

  if (f.rule === "SC012" || f.rule === "SC015") {
    const pkg = /^(@[^\s@/]+\/[^\s@]+|[^\s@]+)/.exec(f.evidence)?.[1];
    if (pkg !== undefined) {
      const addedHit = findMatchingLine(diff.rightAdded, (text) => text.includes(pkg));
      if (addedHit !== null) return addedHit;
      const hit = findMatchingLine(diff.right, (text) => text.includes(pkg));
      if (hit !== null) return hit;
    }
  }

  return diff.firstRight;
}

function findingScopeTag(
  f: StaticFinding,
  fileDiff: RepoDiffLines,
  line: number,
  sc003Counts: Map<string, number>,
): string {
  if (f.rule === "SC003") {
    const m = /^job\s+(\S+)(?:\s+step\s+\d+)?\s+uses:\s*(\S+)/.exec(f.evidence);
    if (m !== null) {
      const jobId = m[1]!;
      const ref = m[2]!.replace(/^['"]|['"]$/g, "");
      const block = extractJobBlock(fileDiff, jobId);
      const visibleMatches = block.lines.filter(
        (l) => l.lineNo <= line && /\buses\s*:/.test(l.text) && l.text.includes(ref),
      );
      if (visibleMatches.length > 0 && visibleMatches.some((l) => l.lineNo === line)) {
        return `job ${jobId} uses:${ref}#${visibleMatches.length}`;
      }
      const base = `${f.file}\0job ${jobId} uses:${ref}`;
      const occ = (sc003Counts.get(base) ?? 0) + 1;
      sc003Counts.set(base, occ);
      return `job ${jobId} uses:${ref}#${occ}`;
    }
  }
  if (f.rule === "SC004") {
    const secrets = /^job\s+(\S+)\s+now inherits all secrets(?=\s|$)/.exec(f.evidence);
    if (secrets !== null) return `job ${secrets[1]!} secrets-inherit`;
    const jobPerm = /^job\s+(\S+)\s+permissions(?=\s|$)/.exec(f.evidence);
    if (jobPerm !== null) return `job ${jobPerm[1]!} permissions`;
    if (/^workflow\s+permissions(?=\s|$)/.test(f.evidence)) return "workflow permissions";
  }
  if (f.rule === "SC012" || f.rule === "SC015") {
    const m = /^(@[^\s@/]+\/[^\s@]+|[^\s@]+)/.exec(f.evidence);
    if (m !== null) return m[1]!;
  }
  return "";
}

/**
 * Produces diff-anchored inline pull request review comments for supply-chain findings:
 * - Repo-scoped findings (`package.json`, lockfiles, `.github/workflows/*.yml`) anchor directly on
 *   their diff line.
 * - Dependency-internal `deny` findings group into one concise comment per bumped package anchored
 *   on that package's bump line in the PR diff.
 */
export function buildSupplyChainInlineFindings(
  report: GateReport,
  diff: string | readonly DiffFile[],
  _ctx: RunContext = {},
): SupplyChainInlinePayload {
  const diffIndex = indexRepoDiff(diff);
  const scope = new Map(report.deterministic.files.map((f) => [f.path, f.scope] as const));
  const comments: InlineCommentInput[] = [];
  let unanchored = 0;

  const depDenyByRoot = new Map<string, StaticFinding[]>();
  const claimedLinesByKey = new Map<string, Set<number>>();
  const sc003Counts = new Map<string, number>();
  const ordered = [...report.deterministic.findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "deny" ? -1 : 1));

  for (const f of ordered) {
    const isDep = scope.get(f.file) === "dependency" || (scope.get(f.file) === undefined && packagePath(f.file) !== null);
    if (isDep) {
      if (f.severity === "deny") {
        const root = packagePath(f.file)?.root;
        if (root !== undefined) {
          const list = depDenyByRoot.get(root) ?? [];
          list.push(f);
          depDenyByRoot.set(root, list);
        } else {
          unanchored++;
        }
      }
      continue;
    }

    const fileDiff = diffIndex.get(f.file);
    const claimKey = `${f.file}\0${f.rule}`;
    const claimed = claimedLinesByKey.get(claimKey) ?? new Set<number>();
    const line = fileDiff !== undefined ? findRepoFindingLine(fileDiff, f, claimed) : null;
    if (line === null) {
      unanchored++;
      continue;
    }
    if (f.rule === "SC003" || f.rule === "SC005") {
      claimed.add(line);
      claimedLinesByKey.set(claimKey, claimed);
    }

    const severityLabel = f.severity === "deny" ? "**Deny**" : "Review";
    const body = [
      `**GoodHunch · supply-chain** · ${severityLabel} ${code(`${f.rule} ${RULES[f.rule].slug}`)}: ${RULES[f.rule].title}.`,
      "",
      `Evidence ${code(f.evidence, 200)}`,
      "",
      `<sub>Deterministic rule · ${FIXED_TEMPLATE_NOTE}</sub>`,
    ].join("\n");
    const scopeTag = findingScopeTag(f, fileDiff!, line, sc003Counts);
    comments.push({
      key: inlineFingerprint(
        scopeTag !== "" ? ["sc-repo", f.rule, f.file, scopeTag] : ["sc-repo", f.rule, f.file, String(line)],
      ),
      path: f.file,
      line,
      side: "RIGHT",
      body,
    });
  }

  for (const [root, list] of depDenyByRoot) {
    const pkgName = root.replace(/^(?:node_modules|actions)\//, "");
    const bump =
      report.deterministic.bumps.find((b) => b.name === pkgName && diffIndex.has(b.file)) ??
      report.deterministic.bumps.find((b) => diffIndex.has(b.file));
    if (bump === undefined) {
      unanchored += list.length;
      continue;
    }
    const fileDiff = diffIndex.get(bump.file)!;
    const line = findBumpLine(fileDiff, pkgName);
    if (line === null) {
      unanchored += list.length;
      continue;
    }
    const ruleList = [...new Set(list.map((f) => `${code(`${f.rule} ${RULES[f.rule].slug}`)}`))].sort();
    const samples = list
      .slice(0, 3)
      .map((f) => `- ${code(packagePath(f.file)?.inner ?? f.file)}${f.line !== null ? `:${f.line}` : ""} · ${code(f.evidence, 140)}`);
    const more = list.length > 3 ? [`- and ${list.length - 3} more findings in the job summary`] : [];
    const body = [
      `**GoodHunch · supply-chain** · **Deny** findings inside ${code(pkgName)} (${ruleList.join(", ")}).`,
      "",
      ...samples,
      ...more,
      "",
      `<sub>Verified package diff · ${FIXED_TEMPLATE_NOTE}</sub>`,
    ].join("\n");
    comments.push({
      key: inlineFingerprint(["sc-dep", pkgName, bump.file]),
      path: bump.file,
      line,
      side: "RIGHT",
      body,
    });
  }

  const status = buildSupplyChainStatus(report);
  const reviewBody = `**GoodHunch · supply-chain** · ${status.description}${
    unanchored > 0 ? `\n\n${plural(unanchored, "additional finding")} outside this diff ${unanchored === 1 ? "is" : "are"} listed in the check run summary.` : ""
  }`;
  const resolveOutdated = !report.reasons.some((r) => r.startsWith("input:")) && report.jev.status !== "failed-closed";
  return { reviewBody, comments, unanchored, resolveOutdated };
}
