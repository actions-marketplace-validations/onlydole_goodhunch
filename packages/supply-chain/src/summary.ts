import {
  FIXED_TEMPLATE_NOTE,
  GITHUB_MARKDOWN_LIMIT,
  alert,
  code,
  details,
  fileRef,
  fitMarkdown,
  footer,
  link,
  marker,
  p2,
  plural,
  runUrl,
  series,
  table,
  tcode,
  usd,
  type AlertKind,
  type RunContext,
} from "@goodhunch/core";
import pkg from "../package.json" with { type: "json" };
import { RULES, type ClassifiedFile, type DependencyBump, type RuleId, type StaticFinding } from "./deterministic.ts";
import { questionKeysFor, type BehaviorKey, type GateReport } from "./gate.ts";

/**
 * The rich supply-chain summary for the job summary and the opt-in sticky comment. It is one fixed
 * template filled with rule IDs, file paths, versions, evidence lines, and Jev scores. No
 * model-written text reaches it.
 */

export type SummaryContext = RunContext;

const MAX_FINDING_ROWS = 50;
const MAX_FILE_ROWS = 40;

/** Fixed labels for the rubric questions, so the summary never quotes model output. */
export const BEHAVIOR_LABELS: Readonly<Record<BehaviorKey, string>> = {
  network_egress: "New outbound network call",
  credential_access: "Reads credentials",
  install_script: "Install-time hook",
  obfuscated_code: "Obfuscated code",
  process_execution: "Spawns a process",
  destructive_filesystem: "Destructive file writes",
  untrusted_source: "Insecure or mismatched tarball source",
  workflow_permissions_broadened: "Broader token permissions",
  workflow_unpinned_ref: "Unpinned action reference",
  workflow_privileged_trigger: "Privileged workflow trigger",
  workflow_untrusted_checkout: "Untrusted checkout under a privileged trigger",
  workflow_command_exfil_or_rce: "Secret exfiltration or remote code",
};

const HEADLINE = {
  "block-and-escalate": "supply-chain blocked this bump",
  "human-review": "supply-chain needs a maintainer to review this bump",
  "auto-merge-safe": "supply-chain found nothing risky in this bump",
} as const;

const DECISION_LABEL = {
  "block-and-escalate": "Blocked",
  "human-review": "Needs review",
  "auto-merge-safe": "Safe to merge",
} as const;

const PACKAGE_ROOT = /^(node_modules\/(?:@[^/]+\/)?[^/]+|actions\/[^/]+\/[^/]+)\/(.+)$/;
const NPM_NAME = /^(@[A-Za-z0-9._~-]{1,100}\/)?[A-Za-z0-9._~-]{1,100}$/;
const ACTION_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.\/-]{1,200})?$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
/** Deny rules about the repository's own workflow files rather than a package's contents. */
const WORKFLOW_RULES: ReadonlySet<RuleId> = new Set(["SC003", "SC004", "SC005"]);

/** Splits a tarball or action path into its package root and the path inside it. */
export function packagePath(path: string): { readonly root: string; readonly inner: string } | null {
  const m = PACKAGE_ROOT.exec(path);
  return m === null ? null : { root: m[1]!, inner: m[2]! };
}

function scopeOf(report: GateReport): (path: string) => ClassifiedFile["scope"] {
  const byPath = new Map(report.deterministic.files.map((f) => [f.path, f.scope] as const));
  return (path) => byPath.get(path) ?? (packagePath(path) !== null && !byPath.has(path) ? "dependency" : "repo");
}

function versionLabel(version: string, label: string | undefined): string {
  if (label !== undefined && label !== "") return label;
  return FULL_SHA.test(version) ? version.slice(0, 12) : version;
}

/** The bumps worth naming in the headline, one per package, preferring the lockfile or workflow record. */
export function headlineBumps(bumps: readonly DependencyBump[]): DependencyBump[] {
  const out = new Map<string, DependencyBump>();
  for (const b of bumps) {
    const key = `${b.ecosystem}\u0000${b.name}`;
    const seen = out.get(key);
    if (seen === undefined || (seen.source === "manifest" && b.source !== "manifest")) out.set(key, b);
  }
  return [...out.values()];
}

function bumpPhrase(b: DependencyBump): string {
  return `${code(b.name)} ${code(versionLabel(b.from, b.fromLabel))} → ${code(versionLabel(b.to, b.toLabel))} (${b.kind})`;
}

function rulesCell(findings: readonly StaticFinding[], severity: StaticFinding["severity"]): string {
  const ids = [...new Set(findings.filter((f) => f.severity === severity).map((f) => f.rule))].sort();
  if (ids.length === 0) return "0";
  return `${ids.length} · ${ids.map((id) => tcode(`${id} ${RULES[id].slug}`)).join(", ")}`;
}

function incompleteInputs(report: GateReport): string[] {
  return report.reasons.filter((r) => r.startsWith("input:incomplete:")).map((r) => r.slice("input:incomplete:".length));
}

function rubricCell(report: GateReport): string {
  const jev = report.jev;
  if (jev.status === "skipped-hard-deny") return "Not called. A deny rule already decided.";
  if (jev.status === "failed-closed") return `Failed closed with ${tcode(jev.error ?? "unknown error", 120)}. A person decides.`;
  const band = jev.band?.band ?? "uncertain";
  const p = p2(jev.routingProbability);
  const where =
    band === "clear"
      ? `below ${p2(jev.thresholds.low)}`
      : band === "flag"
        ? `at or above ${p2(jev.thresholds.high)}`
        : `between ${p2(jev.thresholds.low)} and ${p2(jev.thresholds.high)}`;
  const top = topAnswer(report);
  const signal = band !== "clear" && top !== null ? ` · top signal ${BEHAVIOR_LABELS[top.key]} ${p2(top.p)}` : "";
  return `p ${p} · **${band === "clear" ? "clear" : band === "flag" ? "flag" : "review"}** ${where}${signal}`;
}

function topAnswer(report: GateReport): { key: BehaviorKey; p: number } | null {
  const answers = report.jev.answers;
  if (answers === null) return null;
  let best: { key: BehaviorKey; p: number } | null = null;
  for (const key of questionKeysFor(answers.changeKind)) {
    const p = answers.behaviors[key];
    if (typeof p === "number" && Number.isFinite(p) && (best === null || p > best.p)) best = { key, p };
  }
  return best;
}

function alertKind(report: GateReport): AlertKind {
  if (report.decision === "block-and-escalate") return "CAUTION";
  if (report.decision === "human-review") return report.clearedBy !== null ? "NOTE" : "WARNING";
  return "TIP";
}

function alertBody(report: GateReport): string[] {
  const bumps = headlineBumps(report.deterministic.bumps);
  const what = bumps.length === 0 ? "No version bumps were parsed." : `${series(bumps.slice(0, 3).map(bumpPhrase))}${bumps.length > 3 ? `, and ${bumps.length - 3} more` : ""}.`;
  const deny = [...new Set(report.deterministic.findings.filter((f) => f.severity === "deny").map((f) => f.rule))].sort();
  const lead = `**${code(report.decision)}** · ${what}`;
  if (report.decision === "block-and-escalate") {
    const why =
      deny.length > 0
        ? `Deny ${deny.length === 1 ? "rule" : "rules"} ${series(deny.map((id) => `${code(id)} ${RULES[id].slug}`))} fired.`
        : `Jev scored behavioral risk at or above ${p2(report.jev.thresholds.high)}.`;
    return [lead, "", `${why} A maintainer approval can't clear this decision.`];
  }
  if (report.decision === "human-review") {
    if (report.clearedBy !== null) {
      return [lead, "", `A maintainer approval from ${code(report.clearedBy.login)} on ${code(report.clearedBy.commitId.slice(0, 12))} cleared this review, so the check passes.`];
    }
    return [lead, "", "A maintainer has to approve this exact head commit before the check passes."];
  }
  return [lead, "", "No deterministic rule fired and Jev scored the change below the clear threshold."];
}

function signalTable(report: GateReport): string {
  const findings = report.deterministic.findings;
  const candidates = report.deterministic.files.filter((f) => f.scope === "repo" && (f.kind === "workflow" || f.kind === "manifest" || f.kind === "lockfile"));
  const whole = candidates.filter((f) => f.analysis === "whole-file").length;
  const dependencyFiles = report.deterministic.files.filter((f) => f.scope === "dependency");
  const roots = new Set(dependencyFiles.map((f) => packagePath(f.path)?.root).filter((r): r is string => r !== undefined));
  const actions = [...roots].filter((r) => r.startsWith("actions/")).length;
  const sources = [
    ...(roots.size - actions > 0 ? [plural(roots.size - actions, "package")] : []),
    ...(actions > 0 ? [plural(actions, "action")] : []),
  ];
  const gaps = incompleteInputs(report);
  const rows: string[][] = [
    ["Decision", `**${DECISION_LABEL[report.decision]}** (exit ${tcode(String(report.exitCode))})`],
    ["Hard deny rules", rulesCell(findings, "deny")],
    ["Review rules", rulesCell(findings, "review")],
    ["Jev rubric", rubricCell(report)],
    ["Whole-file analysis", candidates.length === 0 ? "No workflow, manifest, or lockfile changes" : `${whole} of ${candidates.length} workflow, manifest, and lockfile changes`],
    [
      "Package contents",
      dependencyFiles.length === 0
        ? "No verified package or action diff"
        : `${plural(dependencyFiles.length, "file")} from the verified diff of ${sources.length > 0 ? series(sources) : "the dependency"}`,
    ],
  ];
  if (gaps.length > 0) rows.push(["Inputs not collected", gaps.slice(0, 10).map((g) => tcode(g, 80)).join(", ")]);
  if (report.jev.omittedHunks.length > 0) rows.push(["Hunks Jev didn't see", `${report.jev.omittedHunks.length}, so a person reviews`]);
  if (report.clearedBy !== null) rows.push(["Cleared by", `${tcode(report.clearedBy.login)} on ${tcode(report.clearedBy.commitId.slice(0, 12))}`]);
  return table(["Signal", "Result"], rows);
}

function whereCell(ctx: SummaryContext, f: StaticFinding, scope: ClassifiedFile["scope"]): string {
  if (scope === "repo") return fileRef(ctx, f.file, f.line, { table: true });
  const inside = packagePath(f.file);
  const label = inside === null ? f.file : `${inside.root.replace(/^node_modules\//, "")}/${inside.inner}`;
  return tcode(`${label}${f.line !== null ? `:${f.line}` : ""}`);
}

function findingsSection(report: GateReport, ctx: SummaryContext): string[] {
  const findings = [...report.deterministic.findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "deny" ? -1 : 1));
  if (findings.length === 0) return [];
  const scope = scopeOf(report);
  const rows = findings.slice(0, MAX_FINDING_ROWS).map((f) => [
    `${tcode(f.rule)} ${RULES[f.rule].slug}`,
    f.severity === "deny" ? "**deny**" : "review",
    whereCell(ctx, f, scope(f.file)),
    tcode(f.evidence, 160),
  ]);
  const out = ["### Findings", "", table(["Rule", "Severity", "Where", "Evidence"], rows, ["left", "center", "left", "left"])];
  if (findings.length > MAX_FINDING_ROWS) out.push("", `${findings.length - MAX_FINDING_ROWS} more findings are in the JSON report.`);
  if (findings.some((f) => scope(f.file) === "dependency")) {
    out.push("", "Paths without a link are inside a published package or action, not in this repository, so they appear here and not as inline annotations.");
  }
  return [...out, ""];
}

function packageSection(report: GateReport): string[] {
  const files = report.deterministic.files.filter((f) => f.scope === "dependency");
  if (files.length === 0) return [];
  const scope = scopeOf(report);
  const byFile = new Map<string, Set<RuleId>>();
  for (const f of report.deterministic.findings) {
    if (scope(f.file) !== "dependency") continue;
    const set = byFile.get(f.file) ?? new Set<RuleId>();
    set.add(f.rule);
    byFile.set(f.file, set);
  }
  const ordered = [...files].sort((a, b) => (byFile.has(b.path) ? 1 : 0) - (byFile.has(a.path) ? 1 : 0));
  const rows = ordered.slice(0, MAX_FILE_ROWS).map((f) => {
    const inside = packagePath(f.path);
    const rules = [...(byFile.get(f.path) ?? [])].sort();
    return [
      tcode(inside === null ? f.path : inside.root.replace(/^node_modules\//, "")),
      tcode(inside === null ? f.path : inside.inner),
      f.binary ? `${f.status}, binary` : f.status,
      `+${f.addedLineCount} −${f.removedLineCount}`,
      rules.length === 0 ? "" : rules.map((r) => tcode(r)).join(" "),
    ];
  });
  const out = ["### What changed in the package", "", table(["Package", "File", "Change", "Lines", "Rules"], rows, ["left", "left", "left", "right", "left"])];
  if (files.length > MAX_FILE_ROWS) out.push("", `${files.length - MAX_FILE_ROWS} more files are in the JSON report.`);
  return [...out, ""];
}

function ignoreSnippet(report: GateReport): string[] {
  const bumps = headlineBumps(report.deterministic.bumps).filter(
    (b) => (b.ecosystem === "npm" ? NPM_NAME.test(b.name) : ACTION_NAME.test(b.name)) && VERSION.test(versionLabel(b.to, b.toLabel)) && !b.name.includes(".."),
  );
  if (bumps.length === 0) return [];
  if (report.pullRequest.author === "renovate[bot]") {
    const rules = bumps.map((b, i) => {
      const version = versionLabel(b.to, b.toLabel).replace(/[.+]/g, (c) => `\\\\${c}`);
      return `     { "matchPackageNames": ["${b.name}"], "allowedVersions": "!/^${version}$/" }${i < bumps.length - 1 ? "," : ""}`;
    });
    return ["   ```json", '   "packageRules": [', ...rules, "   ]", "   ```"];
  }
  const entries = bumps.flatMap((b) => [`     - dependency-name: "${b.name}"`, `       versions: ["${versionLabel(b.to, b.toLabel)}"]`]);
  return ["   ```yaml", "   ignore:", ...entries, "   ```"];
}

function fixSteps(report: GateReport, ctx: SummaryContext): string[] {
  const steps: string[][] = [];
  const rules = new Set(report.deterministic.findings.map((f) => f.rule));
  const gaps = incompleteInputs(report);
  const bumps = headlineBumps(report.deterministic.bumps);
  const newest = bumps.length === 1 ? code(versionLabel(bumps[0]!.to, bumps[0]!.toLabel)) : "the new versions";
  const deny = new Set(report.deterministic.findings.filter((f) => f.severity === "deny").map((f) => f.rule));
  const workflowOnly = deny.size > 0 && [...deny].every((r) => WORKFLOW_RULES.has(r));
  if (report.decision === "block-and-escalate" && workflowOnly) {
    steps.push(["Don't merge this pull request as it is."]);
    if (deny.has("SC003")) steps.push(["Pin each changed `uses:` reference to a full 40-character commit SHA, with the version in a comment after it."]);
    if (deny.has("SC004")) steps.push(["Keep the workflow's token permissions as narrow as they were before this change."]);
    if (deny.has("SC005")) steps.push(["Remove the added `pull_request_target` or `workflow_run` trigger."]);
    steps.push(["Close this pull request and make the update in one of your own."]);
  } else if (report.decision === "block-and-escalate") {
    steps.push(["Don't merge this pull request. Close it."]);
    const snippet = ignoreSnippet(report);
    const config = report.pullRequest.author === "renovate[bot]" ? "your Renovate config" : code(".github/dependabot.yml");
    if (bumps.length > 0) {
      steps.push([`Keep the bot from reopening it by ignoring ${newest} in ${config}.`, ...(snippet.length > 0 ? ["", ...snippet] : [])]);
    }
    if ((rules.has("SC001") || rules.has("SC002")) && rules.has("SC013")) {
      steps.push([`If any machine installed ${newest} with install scripts on, rotate the credentials its install script could read.`]);
    } else if (rules.has("SC001") || rules.has("SC002")) {
      steps.push([`Check whether any machine installed ${newest} with install scripts on.`]);
    }
    if (bumps.length > 0 && [...rules].some((r) => r === "SC001" || r === "SC006" || r === "SC007" || r === "SC013")) {
      steps.push(["Report the version to the registry and to the package maintainers."]);
    }
  } else if (report.decision === "human-review" && report.clearedBy === null) {
    if (gaps.length > 0) steps.push([`Rerun the workflow. The gate couldn't collect ${series(gaps.slice(0, 5).map((g) => code(g, 80)))}${gaps.length > 5 ? " and more" : ""}, and a rerun often fixes that.`]);
    steps.push([report.deterministic.findings.length > 0 ? "Read the findings above and the package files they cite." : "Read the rubric scores below and the package diff in the run log."]);
    const head = ctx.headSha !== undefined && /^[0-9a-f]{40}$/.test(ctx.headSha) ? ` ${code(ctx.headSha.slice(0, 12))}` : "";
    steps.push([`To accept the bump, approve the exact head commit${head} in a pull request review. The repository owner, a listed maintainer, or anyone with write access counts. A later push needs a new approval.`]);
    steps.push(["If anything looks wrong, close the pull request instead."]);
  } else {
    return [];
  }
  const out = ["### What to do", ""];
  steps.forEach((s, i) => {
    out.push(`${i + 1}. ${s[0]}`, ...s.slice(1), "");
  });
  return out;
}

function rubricSection(report: GateReport): string[] {
  const a = report.jev.answers;
  if (a === null) return [];
  const rows = questionKeysFor(a.changeKind).map((k) => {
    const p = a.behaviors[k];
    const band = typeof p !== "number" ? "n/a" : p >= report.jev.thresholds.high ? "**flag**" : p >= report.jev.thresholds.low ? "review" : "clear";
    return [BEHAVIOR_LABELS[k], tcode(k), p2(p), band];
  });
  return [details(`Jev rubric scores (${rows.length} questions)`, [table(["Question", "Key", "p", "Band"], rows, ["left", "left", "right", "left"])]), ""];
}

function xraySection(report: GateReport): string[] {
  const x = report.xray;
  if (x === null || x.status !== "ok" || x.attributions.length === 0) return [];
  const rows = x.attributions.map((attr, i) => [
    String(i + 1),
    tcode(attr.chunkId, 120),
    attr.delta === null ? `error ${tcode(attr.error ?? "unknown", 80)}` : p2(attr.delta),
    p2(attr.ablatedProbability),
  ]);
  return [
    details(`Which hunks drove the score (baseline p ${p2(x.baselineProbability)})`, [
      table(["Rank", "Hunk", "Drop in p", "p without it"], rows, ["right", "left", "right", "right"]),
      "",
      `Leave-one-out ablation cost ${usd(x.totalCostUsd)}.`,
    ]),
    "",
  ];
}

function workflowSection(report: GateReport, ctx: SummaryContext): string[] {
  const rows = report.deterministic.workflowDetails
    .filter((w) => w.addedTriggers.length > 0 || w.permissionChanges.length > 0 || w.addedUsesRefs.some((r) => !r.isPinned))
    .map((w) => [
      fileRef(ctx, w.file, null, { table: true }),
      w.addedTriggers.map((t) => tcode(t)).join(" ") || "none",
      w.permissionChanges.slice(0, 5).map((p) => tcode(p, 80)).join(" ") || "none",
      w.addedUsesRefs.filter((r) => !r.isPinned).slice(0, 5).map((r) => tcode(r.ref, 120)).join(" ") || "none",
    ]);
  if (rows.length === 0) return [];
  return ["### Workflow changes", "", table(["Workflow", "Added triggers", "Permission changes", "Unpinned refs added"], rows), ""];
}

function bumpsSection(report: GateReport): string[] {
  const bumps = report.deterministic.bumps;
  if (bumps.length === 0) return [];
  const rows = bumps
    .slice(0, 50)
    .map((b) => [tcode(b.ecosystem), tcode(b.name), tcode(versionLabel(b.from, b.fromLabel)), tcode(versionLabel(b.to, b.toLabel)), tcode(b.kind), tcode(b.file)]);
  return [
    details(`Bumps parsed from this pull request (${bumps.length})`, [
      table(["Ecosystem", "Package", "From", "To", "Kind", "File"], rows),
      ...(bumps.length > 50 ? ["", `${bumps.length - 50} more bumps are in the JSON report.`] : []),
    ]),
    "",
  ];
}

function howDecided(report: GateReport): string {
  const { low, high } = report.jev.thresholds;
  return details("How the gate decides", [
    "1. Plain code parses the manifest, the lockfile, workflow files, and the verified package diff, then runs rules `SC001` to `SC021`.",
    "2. A `deny` finding blocks at once and skips Jev.",
    `3. Otherwise Jev answers fixed yes-or-no questions about the diff. Scores below ${p2(low)} clear, scores at or above ${p2(high)} block, and the rest wait for a maintainer to approve this exact head commit.`,
    "4. A Jev error, a timeout, or an input the workflow couldn't collect sends the bump to a person. Nothing fails open.",
  ]);
}

/** The rich summary. Deterministic for a given report and context, and always within GitHub's size limit. */
export function renderRichSummary(report: GateReport, ctx: SummaryContext = {}): string {
  const out: string[] = [];
  out.push(
    marker("supply-chain", {
      pr: ctx.repo !== undefined && ctx.number !== undefined ? `${ctx.repo}#${ctx.number}` : undefined,
      head: ctx.headSha,
      decision: report.decision,
    }),
    "",
  );
  const cleared = report.clearedBy !== null;
  out.push(`## ${cleared ? "supply-chain cleared this bump after a maintainer approval" : HEADLINE[report.decision]}`, "");
  out.push(alert(alertKind(report), alertBody(report)), "");
  out.push(signalTable(report), "");
  out.push(...packageSection(report));
  out.push(...findingsSection(report, ctx));
  out.push(...workflowSection(report, ctx));
  out.push(...fixSteps(report, ctx));
  out.push(...rubricSection(report));
  out.push(...xraySection(report));
  out.push(...bumpsSection(report));
  out.push(howDecided(report), "");

  const run = runUrl(ctx);
  const artifacts = runUrl(ctx, "#artifacts");
  const jev = report.jev;
  out.push(
    footer([
      `supply-chain \`v${pkg.version}\``,
      `mode ${code(report.mode)}`,
      jev.status === "skipped-hard-deny" ? "decided by deterministic rules" : jev.status === "ok" ? "decided by rules and Jev" : "Jev failed closed",
      jev.model === null ? "Jev not called" : `model ${code(jev.model)}`,
      `Jev cost ${usd(jev.estimatedCostUsd ?? 0)}`,
      `thresholds low ${p2(jev.thresholds.low)}, high ${p2(jev.thresholds.high)}`,
      run === null ? "" : link("run", run),
      artifacts === null ? "" : link("`supply-chain-report` JSON", artifacts),
      FIXED_TEMPLATE_NOTE,
    ]),
  );
  const markdown = `${out.join("\n")}\n`;
  return fitMarkdown(markdown, GITHUB_MARKDOWN_LIMIT, artifacts === null ? "Summary truncated. See the JSON report." : `Summary truncated. See the ${link("JSON report", artifacts)}.`);
}

