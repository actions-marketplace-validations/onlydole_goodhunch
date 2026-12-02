import { isCountedSymbol, type DeterministicFacts, type SecurityPolicy } from "./deterministic.ts";
import type { TriageResult } from "./triage.ts";

export type TemplateId =
  | "reporter-request-repro-citations"
  | "reporter-request-repro-threat-model"
  | "reporter-request-repro"
  | "maintainer-fast-track"
  | "maintainer-escalate";

export interface RenderedTemplate {
  readonly id: TemplateId;
  readonly audience: "reporter" | "maintainer";
  readonly markdown: string;
}

export interface TemplateOptions {
  readonly projectName?: string;
}

export const TEMPLATE_FOOTER =
  "_This reply uses a fixed template and automated file checks. It contains no AI-generated text._";

function code(value: string): string {
  const cleaned = value.replace(/[`\r\n]/g, "").slice(0, 200);
  return `\`${cleaned}\``;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function factChecklist(facts: DeterministicFacts): string[] {
  const lines: string[] = [];
  const groups = new Map<string, (typeof facts.paths)[number][]>();
  for (const p of facts.paths) {
    const key = p.resolvedPath ?? p.path;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  for (const [shown, checks] of groups) {
    const first = checks[0];
    if (first === undefined) continue;
    if (first.status === "missing" && checks.every((c) => c.weak === true)) {
      lines.push(`- ${code(shown)} has no line number or function name next to it, so it reads as a product name or a path on a running system. The repository has no such file, and it doesn't count for or against the report.`);
      continue;
    }
    if (first.status === "missing") {
      lines.push(`- [ ] ${code(shown)} was not found in this repository.`);
      continue;
    }
    if (first.status === "out-of-bounds") {
      lines.push(`- [ ] ${code(shown)} points outside the repository.`);
      continue;
    }
    if (first.status === "unindexed") {
      lines.push(`- [ ] ${code(shown)} is outside the files sec-triage indexed, such as a submodule, so it couldn't be checked.`);
      continue;
    }
    if (first.status === "ambiguous") {
      lines.push(`- [ ] ${code(shown)} matches ${plural(first.candidates ?? 0, "tracked file")}, so it couldn't be tied to one.`);
      continue;
    }
    if (first.status === "unresolved") {
      lines.push(`- [ ] ${code(shown)} is linked at another repository or a revision we couldn't match to this checkout, so it couldn't be checked.`);
      continue;
    }
    if (first.status === "reporter-file") {
      lines.push(`- ${code(shown)} reads as a file the report supplies, so sec-triage didn't look for it in the repository.`);
      continue;
    }
    if (first.status === "runtime-path") {
      lines.push(`- ${code(shown)} names a place on a running system, such as a temporary or config directory, so it doesn't count for or against the report.`);
      continue;
    }
    const label = (c: (typeof checks)[number]): string =>
      c.lineEnd !== null && c.lineEnd !== c.line ? `${c.line}-${c.lineEnd}` : String(c.line);
    const inRange = [...new Set(checks.filter((c) => c.line !== null && c.lineInRange === true).map(label))];
    const outOfRange = [...new Set(checks.filter((c) => c.line !== null && c.lineInRange === false).map(label))];
    const unchecked = [...new Set(checks.filter((c) => c.line !== null && c.lineInRange === null).map(label))];
    if (inRange.length > 0) {
      lines.push(`- [x] ${code(shown)} exists and cited ${inRange.length === 1 ? "line" : "lines"} ${inRange.join(", ")} ${inRange.length === 1 ? "is" : "are"} within the file.`);
    } else if (outOfRange.length === 0 && unchecked.length === 0) {
      lines.push(`- [x] ${code(shown)} exists.`);
    }
    for (const range of outOfRange) {
      lines.push(`- [ ] ${code(shown)} exists, but line ${range} is past the end of the file (${plural(first.lineCount ?? 0, "line")}).`);
    }
    for (const range of unchecked) {
      lines.push(`- [ ] ${code(shown)} exists, but line ${range} couldn't be checked.`);
    }
  }
  for (const s of facts.symbols) {
    if (!isCountedSymbol(s)) continue;
    if (s.status === "missing") {
      lines.push(`- [ ] ${code(s.name)} was not found in any source file.`);
    } else if (s.status === "unindexed") {
      lines.push(`- [ ] ${code(s.name)} wasn't found, but some tracked source couldn't be searched, so it couldn't be ruled out.`);
    } else if (s.definedIn.length > 0) {
      lines.push(`- [x] ${code(s.name)} is defined in ${s.definedIn.slice(0, 3).map(code).join(", ")}.`);
    } else {
      lines.push(`- [x] ${code(s.name)} appears in ${s.foundIn.slice(0, 3).map(code).join(", ")}.`);
    }
  }
  if (facts.repro.concrete) {
    lines.push("- [x] The report includes a runnable reproduction.");
  } else {
    lines.push("- [ ] We couldn't find a runnable reproduction, such as an exact HTTP request, shell command, or script.");
  }
  const placeholders = facts.signals.find((s) => s.code === "placeholder-repro");
  if (placeholders) {
    const tokens = placeholders.detail.split(", ").filter((t) => t.length > 0).slice(0, 5).map(code).join(", ");
    lines.push(`- [ ] The reproduction uses placeholders (${tokens}) instead of real values.`);
  }
  return lines;
}

function reporterTemplateId(result: TriageResult, facts: DeterministicFacts): TemplateId {
  if (result.reasons.some((r) => r.code === "reporter-cited-code-absent")) return "reporter-request-repro-citations";
  if (result.reasons.some((r) => r.code === "reporter-out-of-scope") || facts.threatModel.outOfScopeMatches.length > 0) {
    return "reporter-request-repro-threat-model";
  }
  if (facts.summary.citations > 0 && facts.summary.missing > 0) return "reporter-request-repro-citations";
  return "reporter-request-repro";
}

function renderReporter(result: TriageResult, facts: DeterministicFacts, policy: SecurityPolicy | null, options: TemplateOptions): RenderedTemplate {
  const id = reporterTemplateId(result, facts);
  const project = options.projectName ?? "this project";
  const policyRef = policy !== null ? code(policy.path) : "our security policy";
  const out: string[] = ["### Security report follow-up", ""];
  out.push(
    `Thanks for reaching out about ${project}. Before a maintainer can dig in, we need a few more details. Automated checks compared your report with the code in this repository.`,
    "",
    "#### What we checked",
    "",
    ...factChecklist(facts),
    "",
  );

  if (id === "reporter-request-repro-threat-model") {
    const named = new Set(result.jev?.report.outOfScope.filter((o) => o.probability >= result.thresholds.high).map((o) => o.index) ?? []);
    const matches = facts.threatModel.outOfScopeMatches.filter((m) => named.has(m.index));
    out.push("#### Threat model", "");
    if (matches.length > 0) {
      out.push(`The security policy in ${policyRef} lists the following as out of scope.`, "");
      for (const m of matches) out.push(`> ${m.item}`, "");
    } else {
      out.push(`This report may fall outside the threat model in ${policyRef}.`, "");
    }
    out.push(
      "If you think this issue crosses a trust boundary the policy covers, please reply with the following.",
      "",
      "1. Who the attacker is and what they control, such as an unauthenticated network client.",
      "2. A minimal reproduction that works from that position, with the exact request, command, or script.",
      "3. What you observed and what you expected instead.",
      "",
    );
  } else if (id === "reporter-request-repro-citations") {
    out.push(
      "#### What would help",
      "",
      "Some of the files or functions in the report don't exist in the current code. Please reply with the following.",
      "",
      "1. The exact version, tag, or commit you tested.",
      "2. The file paths and function names as they appear in that version.",
      "3. A minimal reproduction, such as an HTTP request, a shell command, or a short script, along with the output you observed.",
      "",
    );
  } else {
    out.push(
      "#### What would help",
      "",
      "1. The exact version, tag, or commit you tested.",
      "2. A minimal reproduction, such as an HTTP request, a shell command, or a short script.",
      "3. What you observed and what you expected instead.",
      "",
    );
  }
  out.push(`Please keep details private and follow the reporting steps in ${policyRef}.`, "", TEMPLATE_FOOTER, "");
  return { id, audience: "reporter", markdown: out.join("\n") };
}

function fmt(n: number | null | undefined, digits = 3): string {
  return n === null || n === undefined ? "n/a" : n.toFixed(digits);
}

function usd(n: number | null): string {
  if (n === null) return "n/a";
  return n < 0.01 ? `$${n.toFixed(6)}` : `$${n.toFixed(4)}`;
}

function renderMaintainer(result: TriageResult, facts: DeterministicFacts): RenderedTemplate {
  const fastTrack = result.lane === "fast-track-maintainer";
  const id: TemplateId = fastTrack ? "maintainer-fast-track" : "maintainer-escalate";
  const out: string[] = [`### sec-triage ${code(result.lane)} for ${code(result.reportId)}`, ""];
  out.push("| Field | Value |", "| --- | --- |");
  out.push(`| Lane | ${code(result.lane)} |`);
  out.push(`| Decided by | ${code(result.decidedBy)} |`);
  out.push(`| Mode | ${code(result.mode)} |`);
  if (result.jev !== null) {
    out.push(`| Support | ${result.jev.support === null ? "n/a (no window showed the claimed code)" : `p=${fmt(result.jev.support)}`} |`);
    out.push(`| Band | ${code(result.band ?? "n/a")} with low=${fmt(result.thresholds.low, 2)} and high=${fmt(result.thresholds.high, 2)} |`);
  }
  if (result.failure !== null) {
    out.push(`| Jev failure | ${code(result.failure.error)} |`);
  }
  out.push(`| Model | ${code(result.cost.model ?? "none")} |`);
  if (result.context !== null) {
    out.push(`| Jev requests | ${result.context.requests} (about ${result.context.estimatedRequestTokens.toLocaleString("en-US")} tokens estimated, long context ${result.context.longContext ? "on" : "off"}) |`);
  }
  out.push(`| Input tokens | ${result.cost.inputTokens?.toLocaleString("en-US") ?? "n/a"} (${result.cost.tokenSource}) |`);
  out.push(`| Estimated cost | ${usd(result.cost.estimatedCostUsd)} |`);
  out.push("");

  if (result.jev !== null) {
    const r = result.jev.report;
    out.push("#### Jev answers about the report", "", "| Question | Probability |", "| --- | --- |");
    out.push(`| Gives steps that reproduce the problem | ${fmt(r.reproSteps)} |`);
    out.push(`| Shows output from running the steps | ${fmt(r.reproOutput)} |`);
    for (const o of r.outOfScope) out.push(`| Matches out-of-scope item ${code(o.item.slice(0, 80))} | ${fmt(o.probability)} |`);
    out.push("");
    if (result.jev.citations.length > 0) {
      out.push(
        "#### Jev answers per cited window",
        "",
        "| Citation | Window | Defines symbol | Shows claimed code | Behaves as claimed | Outside input reaches it | Verdict |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      );
      for (const c of result.jev.citations) {
        out.push(
          `| ${code(c.citation)} | ${code(`${c.file}:${c.lines}`)} | ${c.defines === null ? "n/a" : fmt(c.defines)} | ${fmt(c.shown)} | ${fmt(c.matches)} | ${fmt(c.reaches)} | ${code(c.verdict)}${c.role === "supplementary" ? " (supplementary)" : ""} |`,
        );
      }
      out.push("");
    }
  }

  out.push("#### Routing reasons", "");
  for (const r of result.reasons) out.push(`- ${code(r.code)} ${r.text}`);
  out.push("", "#### Deterministic checks", "", ...factChecklist(facts), "");
  if (facts.threatModel.outOfScopeMatches.length > 0) {
    out.push("#### Possible SECURITY.md out-of-scope matches", "", "Word overlap only. Confirm before you close anything.", "");
    for (const m of facts.threatModel.outOfScopeMatches) out.push(`> ${m.item}`, "");
  }
  if (result.context !== null && result.context.uncoveredCitations.length > 0) {
    out.push("#### Citations Jev couldn't see", "", ...result.context.uncoveredCitations.map((c) => `- ${code(c)}`), "");
  }

  if (result.xray?.result) {
    out.push("#### Xray chunk ablation", "", `How much each report section moves Jev's reading of the reproduction steps. Baseline p=${fmt(result.xray.result.baselineProbability)}.`, "", "| Chunk | Ablated p | Delta |", "| --- | --- | --- |");
    for (const a of result.xray.result.attributions) {
      out.push(`| ${code(a.chunkId)} | ${fmt(a.ablatedProbability)} | ${a.delta === null ? `error ${code(a.error ?? "")}` : fmt(a.delta)} |`);
    }
    out.push("");
  } else if (result.xray && !result.xray.ok) {
    out.push("#### Xray chunk ablation", "", `Xray failed open and did not affect routing (${code(result.xray.error ?? "unknown error")}).`, "");
  }

  out.push("#### Next steps", "");
  if (fastTrack) {
    const observed = result.reasons.some((r) => r.code === "fast-track-observed-reproduction");
    out.push(
      observed
        ? "1. Reproduce the issue with the steps in the report."
        : "1. Reproduce the issue from the cited code. The report shows no run, so write the reproduction yourself.",
      "2. Open a private security advisory and invite the reporter.",
      "3. Prepare a fix on a private fork before you disclose.",
    );
  } else if (result.decidedBy === "fail-closed") {
    out.push(
      "1. Jev was unavailable, so sec-triage did not route this report automatically.",
      "2. Read the report and the cited files.",
      "3. Re-run sec-triage once the API is reachable, or triage by hand.",
    );
  } else {
    out.push(
      "1. Read the report and the cited files listed above.",
      "2. Decide whether to reproduce it, ask the reporter for detail, or close it with a reference to the security policy.",
    );
  }
  out.push("");
  return { id, audience: "maintainer", markdown: out.join("\n") };
}

export function renderTemplate(
  result: TriageResult,
  facts: DeterministicFacts,
  policy: SecurityPolicy | null,
  options: TemplateOptions = {},
): RenderedTemplate {
  if (result.lane === "request-repro-template") return renderReporter(result, facts, policy, options);
  return renderMaintainer(result, facts);
}
