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
  readonly firstRight: number | null;
}

function indexRepoDiff(diff: string | readonly DiffFile[]): Map<string, RepoDiffLines> {
  const files = typeof diff === "string" ? parseUnifiedDiff(diff) : diff;
  const out = new Map<string, RepoDiffLines>();
  for (const file of files) {
    if (file.binary || file.source !== "pr") continue;
    const right = new Map<number, string>();
    let firstRight: number | null = null;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.newLine !== null) {
          right.set(line.newLine, line.text);
          if (line.kind === "add" && firstRight === null) firstRight = line.newLine;
        }
      }
    }
    if (firstRight === null) {
      const first = right.keys().next().value;
      if (typeof first === "number") firstRight = first;
    }
    out.set(file.path, { right, firstRight });
  }
  return out;
}

function findBumpLine(diff: RepoDiffLines, packageName: string): number | null {
  for (const [lineNo, text] of diff.right) {
    if (text.includes(packageName)) return lineNo;
  }
  return diff.firstRight;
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
    const line =
      f.line !== null && fileDiff?.right.has(f.line) === true
        ? f.line
        : fileDiff?.firstRight ?? null;
    if (line === null) {
      unanchored++;
      continue;
    }

    const severityLabel = f.severity === "deny" ? "**Deny**" : "Review";
    const body = [
      `**GoodHunch · supply-chain** · ${severityLabel} ${code(`${f.rule} ${RULES[f.rule].slug}`)}: ${RULES[f.rule].title}.`,
      "",
      `Evidence ${code(f.evidence, 200)}`,
      "",
      `<sub>Deterministic rule · ${FIXED_TEMPLATE_NOTE}</sub>`,
    ].join("\n");
    comments.push({
      key: inlineFingerprint(["sc-repo", f.rule, f.file, String(line)]),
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
