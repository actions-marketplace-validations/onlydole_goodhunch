import { RULES } from "./deterministic.ts";
import { questionKeysFor, type GateReport } from "./gate.ts";

export function markdownCode(value: string): string {
  const cleaned = value.replace(/[\r\n]+/g, " ").replace(/`/g, "'").replace(/\|/g, "\\|");
  return `\`${cleaned}\``;
}

function fixed(value: number | null | undefined, digits = 3): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "n/a" : value.toFixed(digits);
}

function usd(value: number | null | undefined): string {
  return value === null || value === undefined ? "n/a" : `$${value.toFixed(8)}`;
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

const code = markdownCode;

export function renderMarkdownSummary(report: GateReport): string {
  const out: string[] = [];
  const candidates = report.deterministic.files.filter(
    (f) => f.scope === "repo" && (f.kind === "workflow" || f.kind === "manifest" || f.kind === "lockfile"),
  );
  const whole = candidates.filter((f) => f.analysis === "whole-file").length;
  out.push(`## Supply-chain gate ${code(report.decision)}`);
  out.push("");
  const jev = report.jev;
  out.push(
    table(
      ["Field", "Value"],
      [
        ["Decision", code(report.decision)],
        ["Exit code", code(String(report.exitCode))],
        [
          "Cleared by",
          report.clearedBy === null
            ? "n/a"
            : `maintainer approval from ${code(report.clearedBy.login)} on ${code(report.clearedBy.commitId.slice(0, 12))}`,
        ],
        ["Whole-file analysis", `${whole} of ${candidates.length} workflow, manifest, and lockfile changes`],
        ["Mode", code(report.mode)],
        ["Reasons", report.reasons.map(code).join(" ") || "none"],
        ["Rubric status", code(jev.status)],
        ["Change kind", code(jev.changeKind)],
        ["Rubric model", jev.model === null ? "n/a" : code(jev.model)],
        ["Routing probability", fixed(jev.routingProbability)],
        ["Band", jev.band === null ? "n/a" : code(jev.band.band)],
        ["Thresholds", `low ${fixed(jev.thresholds.low)}, high ${fixed(jev.thresholds.high)}`],
        ["Latency ms", jev.latencyMs === null ? "n/a" : String(jev.latencyMs)],
        ["Input tokens", jev.inputTokens === null ? "n/a" : String(jev.inputTokens)],
        ["Estimated cost", usd(jev.estimatedCostUsd)],
        ["Omitted hunks", String(jev.omittedHunks.length)],
      ],
    ),
  );

  out.push("");
  out.push("### Deterministic findings");
  out.push("");
  if (report.deterministic.findings.length === 0) {
    out.push("No deterministic findings.");
  } else {
    out.push(
      table(
        ["Rule", "Severity", "File", "Line", "Evidence"],
        report.deterministic.findings.map((f) => [
          `${f.rule} ${RULES[f.rule].slug}`,
          code(f.severity),
          code(f.file),
          f.line === null ? "n/a" : String(f.line),
          code(f.evidence),
        ]),
      ),
    );
  }

  if (report.deterministic.bumps.length > 0) {
    out.push("");
    out.push("### Bumps");
    out.push("");
    out.push(
      table(
        ["Ecosystem", "Package", "From", "To", "Kind"],
        report.deterministic.bumps.map((b) => [code(b.ecosystem), code(b.name), code(b.from), code(b.to), code(b.kind)]),
      ),
    );
  }

  if (jev.answers !== null) {
    const a = jev.answers;
    out.push("");
    out.push("### Rubric answers");
    out.push("");
    out.push(
      table(
        ["Question", "Answer"],
        questionKeysFor(a.changeKind).map((k) => [code(k), `p=${fixed(a.behaviors[k])}`]),
      ),
    );
  } else if (jev.error !== null) {
    out.push("");
    out.push(`Rubric error ${code(jev.error)}`);
  }

  const xray = report.xray;
  if (xray !== null) {
    out.push("");
    out.push("### X-ray hunk attribution");
    out.push("");
    if (xray.status === "ok") {
      out.push(`Baseline p=${fixed(xray.baselineProbability)}, cost ${usd(xray.totalCostUsd)}, omitted ${xray.omittedHunks.length}`);
      out.push("");
      out.push(
        table(
          ["Rank", "Hunk", "Delta", "p without hunk"],
          xray.attributions.map((attr, i) => [
            String(i + 1),
            code(attr.chunkId),
            attr.delta === null ? `error ${code(attr.error ?? "unknown")}` : fixed(attr.delta),
            fixed(attr.ablatedProbability),
          ]),
        ),
      );
    } else if (xray.status === "error") {
      out.push(`X-ray failed open ${code(xray.error)}`);
    } else {
      out.push(`X-ray skipped ${code(xray.reason)}`);
    }
  }

  out.push("");
  return out.join("\n");
}

function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeProperty(value: string): string {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/** GitHub shows at most this many error, and this many warning, annotations from one step. */
export const STEP_ANNOTATION_LIMIT = 10;

/**
 * GitHub Actions workflow commands, one per deterministic finding plus one for the decision.
 *
 * Deny findings come first. A finding inside a published package or action has no file in this
 * repository, so it carries its path in the title and no `file` property. Findings past GitHub's
 * per-step limit collapse into one notice that points at the job summary.
 */
export function renderAnnotations(report: GateReport): string[] {
  const scope = new Map(report.deterministic.files.map((f) => [f.path, f.scope] as const));
  const decisionLevel =
    report.clearedBy !== null ? "notice" : report.decision === "block-and-escalate" ? "error" : report.decision === "human-review" ? "warning" : null;
  const budget = {
    error: STEP_ANNOTATION_LIMIT - (decisionLevel === "error" ? 1 : 0),
    warning: STEP_ANNOTATION_LIMIT - (decisionLevel === "warning" ? 1 : 0),
  };
  const ordered = [...report.deterministic.findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "deny" ? -1 : 1));
  const lines: string[] = [];
  let omitted = 0;
  for (const f of ordered) {
    const level = f.severity === "deny" ? "error" : "warning";
    if (budget[level] <= 0) {
      omitted++;
      continue;
    }
    budget[level]--;
    const title = `${f.rule} ${RULES[f.rule].slug}`;
    if (scope.get(f.file) === "dependency") {
      const where = `${f.file}${f.line !== null ? `:${f.line}` : ""}`;
      lines.push(`::${level} title=${escapeProperty(`${title} in a package`)}::${escapeData(`${RULES[f.rule].title}. ${where} ${f.evidence}`)}`);
      continue;
    }
    const props = [`file=${escapeProperty(f.file)}`];
    if (f.line !== null) props.push(`line=${f.line}`);
    props.push(`title=${escapeProperty(title)}`);
    lines.push(`::${level} ${props.join(",")}::${escapeData(`${RULES[f.rule].title}. ${f.evidence}`)}`);
  }
  if (omitted > 0) {
    lines.push(`::notice title=${escapeProperty("supply-chain")}::${escapeData(`${omitted} more findings are in the job summary and the supply-chain-report JSON.`)}`);
  }
  if (report.clearedBy !== null) {
    lines.push(
      `::notice title=${escapeProperty("supply-chain cleared")}::${escapeData(`human-review cleared by maintainer approval from ${report.clearedBy.login}`)}`,
    );
  } else if (decisionLevel !== null) {
    lines.push(
      `::${decisionLevel} title=${escapeProperty(`supply-chain ${report.decision}`)}::${escapeData(`Auto-merge paused. Reasons ${report.reasons.join(" ")}`)}`,
    );
  }
  return lines;
}
