import {
  FIXED_TEMPLATE_NOTE,
  GITHUB_MARKDOWN_LIMIT,
  alert,
  blobUrl,
  code,
  count,
  details,
  fitMarkdown,
  footer,
  link,
  marker,
  p2,
  plural,
  repoUrl,
  runUrl,
  table,
  tcode,
  text,
  usd,
  type AlertKind,
  type RunContext,
} from "@goodhunch/core";
import pkg from "../package.json" with { type: "json" };
import type { DeterministicFacts } from "./deterministic.ts";
import { factChecklist } from "./templates.ts";
import type { CitationAnswers, Lane, ReasonCode, TriageResult } from "./triage.ts";

/**
 * The maintainer summary for the sec-triage job summary and the run artifact. It is one fixed
 * template filled with the lane, reason codes and their fixed sentences, plain-code checks, and
 * Jev scores. No model-written text reaches it, and sec-triage never posts it to the issue.
 */

export interface SummaryContext extends RunContext {
  /** The workflow file to re-run from, such as `sec-triage.yml`. Omit it to drop the link. */
  readonly workflowFile?: string;
}

const HEADLINE: Readonly<Record<Lane, string>> = {
  "fast-track-maintainer": "sec-triage routed this report to a maintainer for fast track",
  "request-repro-template": "sec-triage routed this report back to the reporter for a reproduction",
  "escalate-deep-review": "sec-triage sent this report to deep review",
};

const LANE_SENTENCE: Readonly<Record<Lane, string>> = {
  "fast-track-maintainer": "The cited code backs the report, so a maintainer should pick it up first.",
  "request-repro-template": "The report needs more from the reporter before a maintainer spends time on it.",
  "escalate-deep-review": "A person needs to read this report. sec-triage didn't find enough to route it either way.",
};

const VERDICT_ORDER = ["supports", "contradicts", "unclear", "not-shown"] as const;
const WORKFLOW_FILE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const MAX_CITATION_ROWS = 20;

function alertKind(result: TriageResult): AlertKind {
  if (result.decidedBy === "fail-closed") return "CAUTION";
  if (result.lane === "fast-track-maintainer") return "IMPORTANT";
  if (result.lane === "escalate-deep-review") return "WARNING";
  return "NOTE";
}

/** The reason that explains the lane best, as its fixed sentence. */
function leadReason(result: TriageResult): string | null {
  const order: readonly ReasonCode[] = [
    "jev-failure",
    "jev-malformed-response",
    "deterministic-oversized-report",
    "fast-track-observed-reproduction",
    "fast-track-strong-code-evidence",
    "reporter-out-of-scope",
    "reporter-cited-code-absent",
  ];
  for (const code of order) {
    const hit = result.reasons.find((r) => r.code === code);
    if (hit !== undefined) return hit.text;
  }
  return result.reasons.find((r) => !r.code.startsWith("band-"))?.text ?? null;
}

function bandCell(result: TriageResult): string {
  if (result.band === null) return result.decidedBy === "fail-closed" ? "none, Jev failed" : "none";
  const { low, high } = result.thresholds;
  const where = result.band === "flag" ? `at or above high ${p2(high)}` : result.band === "clear" ? `below low ${p2(low)}` : `between ${p2(low)} and ${p2(high)}`;
  const support = result.jev?.support;
  return `${tcode(result.band)} (${support !== null && support !== undefined ? `support ${p2(support)}, ` : ""}${where})`;
}

function windowsCell(result: TriageResult): string {
  const windows = result.context?.windows.length ?? 0;
  const citations = result.jev?.citations ?? [];
  if (windows === 0) return "none";
  const by = (v: (typeof VERDICT_ORDER)[number]) => citations.filter((c) => c.verdict === v).length;
  const parts = [`${windows} read`];
  if (citations.length > 0) {
    parts.push(`${by("supports")} support`, `${by("contradicts")} contradict`);
    if (by("unclear") > 0) parts.push(`${by("unclear")} unclear`);
    parts.push(`${by("not-shown")} showed no claimed code`);
  }
  return parts.join(" · ");
}

function linesOf(lines: string): { start: number; end: number } | null {
  const m = /^(\d+)(?:-(\d+))?$/.exec(lines);
  if (m === null) return null;
  const start = Number(m[1]);
  const end = m[2] === undefined ? start : Number(m[2]);
  return start >= 1 && end >= start ? { start, end } : null;
}

function windowCell(ctx: SummaryContext, c: CitationAnswers): string {
  const range = linesOf(c.lines);
  const leaf = c.file.split("/").at(-1) ?? c.file;
  const label = tcode(`${leaf}${range === null ? "" : range.start === range.end ? `#L${range.start}` : `#L${range.start}-L${range.end}`}`);
  return link(label, blobUrl(ctx, c.file, range?.start ?? null, range?.end ?? null));
}

function citationSection(result: TriageResult, ctx: SummaryContext): string[] {
  const citations = result.jev?.citations ?? [];
  if (citations.length === 0) return [];
  const rows = citations.slice(0, MAX_CITATION_ROWS).map((c) => [
    tcode(c.citation, 120),
    windowCell(ctx, c),
    tcode(c.kind),
    c.defines === null ? "" : p2(c.defines),
    p2(c.shown),
    p2(c.matches),
    p2(c.reaches),
    c.verdict === "supports" ? "**supports**" : c.verdict === "contradicts" ? "**contradicts**" : tcode(c.verdict),
  ]);
  const out = [
    "### Cited code",
    "",
    table(
      ["Citation", "Window", "Kind", "Defines symbol", "Shows claimed code", "Behaves as claimed", "Outside input reaches it", "Verdict"],
      rows,
      ["left", "left", "left", "right", "right", "right", "right", "left"],
    ),
  ];
  if (citations.length > MAX_CITATION_ROWS) out.push("", `${citations.length - MAX_CITATION_ROWS} more windows are in the JSON result.`);
  const harms = harmScores(result);
  if (harms.length > 0) {
    out.push("", table(["Harm the report states", "Shown by a supporting window"], harms.map((p, i) => [`Harm ${i + 1}`, p === null ? "not shown" : p2(p)]), ["left", "right"]));
  }
  return [...out, ""];
}

/** For each stated harm, the best score any evidence unit's supporting window gave it. */
export function harmScores(result: TriageResult): (number | null)[] {
  const units = result.jev?.evidence ?? [];
  const n = Math.max(0, ...units.map((u) => u.impacts.length));
  const out: (number | null)[] = [];
  for (let i = 0; i < n; i++) {
    let best: number | null = null;
    for (const u of units) {
      const p = u.impacts[i];
      if (typeof p === "number" && (best === null || p > best)) best = p;
    }
    out.push(best);
  }
  return out;
}

function nextSteps(result: TriageResult, ctx: SummaryContext): string[] {
  const advisory = repoUrl(ctx, "security/advisories/new");
  const steps: string[] = [];
  if (result.decidedBy === "fail-closed") {
    steps.push(
      "Jev was unavailable, so sec-triage did not route this report automatically.",
      "Read the report and the cited files.",
      "Re-run sec-triage once the API is reachable, or triage by hand.",
    );
  } else if (result.lane === "fast-track-maintainer") {
    const observed = result.reasons.some((r) => r.code === "fast-track-observed-reproduction");
    steps.push(
      observed ? "Reproduce the issue with the steps in the report." : "Reproduce the issue from the cited code. The report shows no run, so write the reproduction yourself.",
      `${link("Open a private security advisory", advisory)} and invite the reporter.`,
      "Prepare a fix on a private fork before you disclose.",
    );
  } else if (result.lane === "request-repro-template") {
    steps.push(
      "Check the deterministic checks below before you trust the lane.",
      "The fixed-template reply to the reporter is `reply.md` in the run artifact. It is posted only when the repository variable `SEC_TRIAGE_POST_COMMENT` is `true`.",
      "If the report is real after all, move it to `sec-triage:fast-track-maintainer` by hand.",
    );
  } else {
    steps.push(
      "Read the report and the cited files listed below.",
      "Decide whether to reproduce it, ask the reporter for detail, or close it with a reference to the security policy.",
    );
  }
  return ["### Next steps", "", ...steps.map((s, i) => `${i + 1}. ${s}`), ""];
}

function reasonsSection(result: TriageResult): string[] {
  if (result.reasons.length === 0) return [];
  return [details(`Routing reasons (${result.reasons.length})`, result.reasons.map((r) => `- ${code(r.code)} ${r.text}`)), ""];
}

function checksSection(facts: DeterministicFacts): string[] {
  const lines = factChecklist(facts);
  const out: string[] = [];
  if (lines.length > 0) out.push(details("Deterministic checks", lines), "");
  if (facts.threatModel.outOfScopeMatches.length > 0) {
    out.push(
      details("Possible SECURITY.md out-of-scope matches", [
        "Word overlap only. Confirm before you close anything.",
        "",
        ...facts.threatModel.outOfScopeMatches.slice(0, 10).map((m) => `- ${text(m.item, 200)}`),
      ]),
      "",
    );
  }
  return out;
}

function gapsSection(result: TriageResult): string[] {
  const uncovered = result.context?.uncoveredCitations ?? [];
  const ambiguous = result.context?.ambiguousSymbols ?? [];
  if (uncovered.length === 0 && ambiguous.length === 0) return [];
  const body: string[] = [];
  if (uncovered.length > 0) body.push("Citations Jev couldn't see", "", ...uncovered.slice(0, 20).map((c) => `- ${code(c, 160)}`), "");
  if (ambiguous.length > 0) body.push("Symbols more than one product file defines", "", ...ambiguous.slice(0, 20).map((s) => `- ${code(s, 160)}`));
  return [details("What a person still has to check", body), ""];
}

function xraySection(result: TriageResult): string[] {
  const x = result.xray;
  if (x === null) return [];
  if (!x.ok || x.result === null) return [details("Report section ablation", [`Xray failed open and did not affect routing (${code(x.error ?? "unknown error", 160)}).`]), ""];
  const rows = x.result.attributions.map((a) => [tcode(a.chunkId, 80), p2(a.ablatedProbability), a.delta === null ? `error ${tcode(a.error ?? "", 80)}` : p2(a.delta)]);
  return [
    details(`Report section ablation (baseline p ${p2(x.result.baselineProbability)})`, [
      "How much each report section moves Jev's reading of the reproduction steps.",
      "",
      table(["Section", "p without it", "Drop in p"], rows, ["left", "right", "right"]),
    ]),
    "",
  ];
}

function sentSection(result: TriageResult, facts: DeterministicFacts): string[] {
  if (result.cost.calls === 0) return [];
  const windows = result.context?.windows.length ?? 0;
  const policy = facts.threatModel.present ? ", any out-of-scope items from `SECURITY.md`," : "";
  return [
    details("What sec-triage sent to Jev", [
      `The report's title, summary, reproduction, and observed output${policy} and the ${plural(windows, "code window")} above. No other code left the runner.`,
    ]),
    "",
  ];
}

function outcomeSection(result: TriageResult, ctx: SummaryContext): string[] {
  const workflow = ctx.workflowFile !== undefined && WORKFLOW_FILE.test(ctx.workflowFile) ? repoUrl(ctx, `actions/workflows/${ctx.workflowFile}`) : null;
  const artifacts = runUrl(ctx, "#artifacts");
  const lines = ["- Wrong lane? Swap the `sec-triage:*` label by hand. A re-run sets the lane label again and removes the other lane labels."];
  const issue = ctx.number !== undefined ? ` with \`issue_number\` set to \`${ctx.number}\`` : "";
  lines.push(`- Re-run triage on this issue from ${workflow === null ? "the sec-triage workflow" : link("the sec-triage workflow", workflow)}${issue}.`);
  if (artifacts !== null && ctx.runId !== undefined) {
    lines.push(`- The structured result is the \`sec-triage-${ctx.runId}\` artifact of ${link("this run", artifacts)}.`);
  }
  if (result.failure !== null) lines.push(`- Jev failure ${code(result.failure.error, 200)}${result.failure.status !== null ? ` with HTTP status ${result.failure.status}` : ""}.`);
  return [details("Change the outcome", lines), ""];
}

/** The maintainer summary. Deterministic for a given result and context, and always within GitHub's size limit. */
export function renderMaintainerSummary(result: TriageResult, facts: DeterministicFacts, ctx: SummaryContext = {}): string {
  const out: string[] = [];
  out.push(
    marker("sec-triage", {
      issue: ctx.repo !== undefined && ctx.number !== undefined ? `${ctx.repo}#${ctx.number}` : undefined,
      report: /^[A-Za-z0-9._:-]{1,100}$/.test(result.reportId) ? result.reportId : undefined,
      lane: result.lane,
    }),
    "",
  );
  const failed = result.decidedBy === "fail-closed";
  out.push(`## ${failed ? "sec-triage failed closed and sent this report to deep review" : HEADLINE[result.lane]}`, "");
  const lead = leadReason(result);
  out.push(alert(alertKind(result), [`**Lane ${code(result.lane)}.** ${failed ? "Jev failed, so nothing was decided automatically." : LANE_SENTENCE[result.lane]}`, ...(lead !== null ? ["", lead] : [])]), "");

  const tree = ctx.headSha !== undefined ? repoUrl(ctx, `tree/${ctx.headSha}`) : null;
  const rows: string[][] = [
    ["Report", tcode(result.reportId, 120)],
    ["Reported title", facts.title === "" ? "none" : tcode(facts.title, 200)],
    ["Label applied", tcode(`sec-triage:${result.lane}`)],
    ["Decided by", tcode(result.decidedBy)],
    ["Band", bandCell(result)],
  ];
  if (tree !== null && ctx.repo !== undefined && ctx.headSha !== undefined && /^[0-9a-f]{7,64}$/.test(ctx.headSha)) {
    rows.push(["Checked against", link(tcode(`${ctx.repo}@${ctx.headSha.slice(0, 10)}`), tree)]);
  }
  rows.push(
    ["Citations", `${facts.summary.citations} cited · ${facts.summary.verified} verified · ${facts.summary.absent} absent from this repository`],
    ["Code windows", windowsCell(result)],
    ["Failure mode", "Fail closed. A Jev error or timeout sends the report to `escalate-deep-review`."],
  );
  out.push(table(["Field", "Value"], rows), "");
  out.push(...nextSteps(result, ctx));
  out.push(...citationSection(result, ctx));
  out.push(...reasonsSection(result));
  out.push(...checksSection(facts));
  out.push(...gapsSection(result));
  out.push(...xraySection(result));
  out.push(...sentSection(result, facts));
  out.push(...outcomeSection(result, ctx));

  const c = result.cost;
  const tokens =
    c.inputTokens === null ? "" : `${count(c.inputTokens)} input and ${count(c.outputTokens ?? 0)} output tokens${c.tokenSource === "stub-estimate" ? " (estimated)" : ""}`;
  out.push(
    footer([
      `sec-triage \`v${pkg.version}\``,
      `mode ${code(result.mode)}`,
      c.model === null ? "Jev not called" : `model ${code(c.model)}`,
      plural(c.calls, "Jev call"),
      tokens,
      c.estimatedCostUsd === null ? "" : usd(c.estimatedCostUsd),
      c.latencyMs === null ? "" : `${c.latencyMs} ms`,
      `thresholds low ${p2(result.thresholds.low)}, high ${p2(result.thresholds.high)}`,
      FIXED_TEMPLATE_NOTE,
    ]),
  );
  const artifacts = runUrl(ctx, "#artifacts");
  return fitMarkdown(`${out.join("\n")}\n`, GITHUB_MARKDOWN_LIMIT, artifacts === null ? "Summary truncated. See the JSON result." : `Summary truncated. See the ${link("JSON result", artifacts)}.`);
}
