import { escapeLogData, fitMarkdown, neutralizeLog } from "@goodhunch/core";
import type { DeterministicFinding } from "./deterministic.ts";
import type { DocsDriftReport } from "./pipeline.ts";
import { SURFACE_CHANGE_LABELS, type TextDriftResult } from "./text-drift.ts";
import { VISUAL_CHECK_LABELS, type VisualDriftResult } from "./visual-drift.ts";

const BAND_LABEL = { flag: "FLAG", uncertain: "REVIEW", clear: "CLEAR" } as const;

/** The label a reader sees. A failed check keeps the `clear` band so it never blocks, but Jev never cleared it. */
export function resultLabel(r: TextDriftResult | VisualDriftResult): "FLAG" | "REVIEW" | "CLEAR" | "FAILED OPEN" {
  return r.status === "failed" ? "FAILED OPEN" : BAND_LABEL[r.decision.band];
}

function code(value: string): string {
  const flat = value.replace(/[\r\n]+/g, " ");
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return longest === 0 ? `${fence}${flat}${fence}` : `${fence} ${flat} ${fence}`;
}

function text(value: string): string {
  return code(value);
}

function p2(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function usd(value: number): string {
  return `$${value.toFixed(6)}`;
}

function location(doc: string | null, line: number | null): string {
  if (doc === null) return "";
  return code(line === null ? doc : `${doc}:${line}`);
}

export function describeFinding(f: DeterministicFinding): string {
  const kind = f.context.identifierKind ?? "identifier";
  switch (f.kind) {
    case "removed-identifier-documented":
      return `documents removed ${kind} ${code(f.subject)}`;
    case "missing-image":
    case "missing-link-target": {
      const what = f.kind === "missing-image" ? "image" : "link target";
      const moved =
        f.context.movedTo !== undefined
          ? ` (renamed to ${code(f.context.movedTo)} in this PR)`
          : f.context.removedByPr === "deleted"
            ? " (deleted in this PR)"
            : "";
      return `${what} ${code(f.subject)} not found${moved}`;
    }
    case "new-identifier-undocumented":
      return `new ${kind} ${code(f.subject)}${f.context.file !== undefined ? ` from ${code(f.context.file)}` : ""} is not mentioned in any doc`;
    case "stale-copied-asset": {
      const src = f.context.source !== undefined ? code(f.context.source) : "source asset";
      if (f.context.reason === "source-missing") return `declared parity source ${src} for ${code(f.subject)} is missing`;
      if (f.context.reason === "target-missing") return `copied asset ${code(f.subject)} is missing (declared copy of ${src})`;
      if (f.context.reason === "invalid-rule") return `asset parity rule for ${code(f.subject)} has a path that isn't repo-relative, so it wasn't checked`;
      return `copied asset ${code(f.subject)} differs from ${src} (sha256 mismatch)`;
    }
  }
}

function textLine(r: TextDriftResult): string {
  const head = `${code(r.doc)} ${resultLabel(r)}`;
  if (r.status === "skipped") return `${head} · Jev not run`;
  if (r.status === "failed") return `${head} · ${text(r.error ?? "unknown error")}`;
  const top =
    r.topFactCheck === null
      ? ""
      : ` · top check ${SURFACE_CHANGE_LABELS[r.topFactCheck.kind]} ${code(r.topFactCheck.subject)} in ${code(r.topFactCheck.section)} ${p2(r.topFactCheck.probability)}`;
  return `${head} p ${p2(r.probability)}${top}`;
}

function textDetails(r: TextDriftResult): string[] {
  const out: string[] = [];
  if (r.factChecks !== null && r.factChecks.length > 0) {
    out.push(
      `  - checks: ${r.factChecks.map((fc) => `${SURFACE_CHANGE_LABELS[fc.kind]} ${code(fc.subject)} ${p2(fc.probability)}`).join(" · ")}`,
    );
  }
  if (r.truncated.diff || r.truncated.doc) {
    out.push(`  - truncated input: ${[r.truncated.diff ? "diff" : "", r.truncated.doc ? "doc" : ""].filter(Boolean).join(", ")}`);
  }
  if (r.xray?.ok === true) {
    const top = r.xray.sections.filter((s) => s.delta !== null).slice(0, 3);
    const failed = r.xray.sections.filter((s) => s.error !== undefined).length;
    out.push(
      `  - xray (${SURFACE_CHANGE_LABELS[r.xray.check]}, baseline ${p2(r.xray.baselineProbability)}): ${
        top.length === 0
          ? "no section moved the probability"
          : top.map((s) => `${code(s.section)} Δ ${s.delta! >= 0 ? "+" : ""}${s.delta!.toFixed(2)}`).join(" · ")
      }${failed > 0 ? ` · ${failed} of ${r.xray.sections.length} ablations failed open` : ""}`,
    );
  } else if (r.xray?.ok === false) {
    out.push(`  - xray failed open · ${text(r.xray.error)}`);
  }
  return out;
}

function visualLine(r: VisualDriftResult): string {
  const head = `${code(r.imagePath)} in ${code(`${r.doc}:${r.line}`)} ${resultLabel(r)}`;
  if (r.status === "unchanged") return `${head} · ${text(r.decision.reason)}`;
  if (r.status === "invalid-image") return `${head} · ${r.status} · ${text(r.error ?? "")}`;
  if (r.status === "failed") return `${head} · ${text(r.error ?? "unknown error")}`;
  return `${head} p ${p2(r.probability)}`;
}

function visualDetails(r: VisualDriftResult): string[] {
  const out: string[] = [];
  const diff = r.deterministic.pixelDiff;
  if (diff !== null) {
    out.push(
      `  - pixel diff: ${(diff.changedRatio * 100).toFixed(2)}% changed · ${diff.regions.length} region(s)${diff.sameDimensions ? "" : " · size changed"}`,
    );
  }
  for (const c of r.checks ?? []) {
    const located =
      c.box === null
        ? c.boxError !== null
          ? ` · box failed open (${text(c.boxError)})`
          : ""
        : ` · box [top ${c.box.top.toFixed(3)}, left ${c.box.left.toFixed(3)}, bottom ${c.box.bottom.toFixed(3)}, right ${c.box.right.toFixed(3)}]${c.boxConfidence === null ? "" : ` confidence ${c.boxConfidence.toFixed(2)}`}`;
    out.push(`  - ${VISUAL_CHECK_LABELS[c.key]} ${p2(c.probability)} ${BAND_LABEL[c.decision.band]}${located}`);
  }
  return out;
}

export interface MarkdownOptions {
  /** Relative links to overlay files, keyed by image path. */
  readonly overlays?: Readonly<Record<string, string>>;
}

export function renderMarkdown(report: DocsDriftReport, options: MarkdownOptions = {}): string {
  const s = report.summary;
  const lines: string[] = [
    "## docs-drift",
    "",
    `Mode ${code(report.mode)} · models ${report.models.length === 0 ? "none" : report.models.map(code).join(", ")} · thresholds low ${report.thresholds.low.toFixed(2)} high ${report.thresholds.high.toFixed(2)}`,
    "",
    "| Result | Count |",
    "| --- | ---: |",
    `| Deterministic errors | ${s.deterministicErrors} |`,
    `| Deterministic notices | ${s.deterministicNotices} |`,
    `| Flagged | ${s.flagged} |`,
    `| Needs review | ${s.uncertain} |`,
    `| Clear | ${s.clear} |`,
    `| Failed open | ${s.failedOpen} |`,
    `| Candidate docs | ${s.candidates} of ${s.docsScanned} scanned |`,
    `| Screenshot pairs | ${s.screenshotPairs} |`,
    "",
  ];

  const findings = report.deterministic.findings;
  if (findings.length > 0) {
    lines.push("### Deterministic findings", "");
    for (const f of findings) {
      const where = location(f.doc, f.line);
      lines.push(`- [ ] ${f.severity === "error" ? "ERROR" : "NOTICE"} ${where}${where === "" ? "" : " "}${describeFinding(f)}`);
    }
    lines.push("");
  }

  const skipped = report.deterministic.skippedDocs ?? [];
  if (skipped.length > 0) {
    const reasons: Record<string, string> = {
      generated: "generated by a site generator",
      minified: "minified",
      "too-large": "over 1 MB",
      cap: "past the HTML doc cap",
      "unterminated-raw-text": "a style, script, or text-only element with no end tag",
      unreadable: "over 2 MB or not text",
      symlink: "a symbolic link, which docs-drift doesn't follow",
      "invalid-symlink-entry": "a --symlinks entry that is absolute or has a .. segment",
    };
    lines.push("### Skipped docs", "");
    lines.push(
      `${skipped.length} ${skipped.length === 1 ? "doc wasn't" : "docs weren't"} scanned, so this check is incomplete. Raise \`--max-html-docs\`, or use \`--exclude\` for generated output.`,
      "",
    );
    for (const skip of skipped.slice(0, 20)) lines.push(`- ${code(skip.path)} · ${reasons[skip.reason] ?? skip.reason}`);
    if (skipped.length > 20) lines.push(`- and ${skipped.length - 20} more`);
    lines.push("");
  }

  if (report.assetParity?.status === "skipped") {
    const why =
      report.assetParity.reason === "missing-from-base"
        ? "its manifest isn't in the trusted base commit"
        : "no trusted base commit was found to read its manifest from";
    lines.push("### Asset parity not checked", "", `Asset parity is configured, but ${why}. No copied assets were checked.`, "");
  }

  const actionable = report.text.filter((r) => r.decision.band !== "clear");
  const failed = report.text.filter((r) => r.status === "failed");
  const clear = report.text.filter((r) => r.decision.band === "clear" && r.status !== "failed");
  if (report.text.length > 0 || report.textSkipped.length > 0) {
    lines.push("### Text drift", "");
    for (const r of actionable) lines.push(`- [ ] ${textLine(r)}`, ...textDetails(r));
    for (const r of failed) lines.push(`- ${textLine(r)}`, ...textDetails(r));
    for (const skip of report.textSkipped) {
      lines.push(`- ${code(skip.doc)} Jev skipped · ${skip.reason === "deterministic-error" ? "deterministic error already reported" : "Jev not run"}`);
    }
    if (clear.length > 0) {
      lines.push("", `<details><summary>Clear (${clear.length})</summary>`, "");
      for (const r of clear) lines.push(`- ${textLine(r)}`);
      lines.push("", "</details>");
    }
    lines.push("");
  }

  if (report.visual.length > 0 || report.visualSkipped.length > 0) {
    lines.push("### Screenshot drift", "");
    for (const r of report.visual) {
      const box = r.decision.band === "clear" ? "-" : "- [ ]";
      const overlay = options.overlays?.[r.imagePath];
      lines.push(`${box} ${visualLine(r)}${overlay !== undefined ? ` · [overlay](${overlay.split("/").map((part) => encodeURIComponent(part).replace(/[()]/g, (ch) => (ch === "(" ? "%28" : "%29"))).join("/")})` : ""}`, ...visualDetails(r));
    }
    for (const skip of report.visualSkipped) {
      const ratio = skip.changedRatio === null ? "" : ` · pixel diff ${(skip.changedRatio * 100).toFixed(2)}%`;
      lines.push(`- [ ] ${code(skip.imagePath)} in ${code(`${skip.doc}:${skip.line}`)} not scored · ${skip.reason}${ratio}`);
    }
    lines.push("");
  }

  const failures = report.log.filter((l) => l.includes("failed open"));
  if (failures.length > 0) {
    lines.push("### Failed open", "");
    for (const f of failures) lines.push(`- ${text(f)}`);
    lines.push("");
  }

  const c = report.cost;
  lines.push(
    "### Cost",
    "",
    `- Jev calls ${c.calls} · with reported usage ${c.callsWithUsage} · reported input tokens ${c.reportedInputTokens} · reported cost ${usd(c.reportedCostUsd)}`,
    ...(c.xrayCalls > 0 ? [`- xray calls ${c.xrayCalls} · xray reported cost ${usd(c.xrayCostUsd)}`] : []),
    `- projected text input ${c.projectedTextInputTokens} tokens (chars/4) · projected text cost ${usd(c.projectedTextCostUsd)} at ${usd(c.usdPerMillionInputTokens)} per 1M input tokens`,
    "",
  );
  return `${lines.join("\n")}\n`;
}

/** Percent-escapes `%`, CR, and LF, so a value can't end a workflow command line or start a new one. */
export const escapeData = escapeLogData;

/**
 * The runner reads a legacy `##[command]` anywhere on a line. Writing the first `#` of each `##[` as
 * `%23` breaks the marker, and no new `#` comes in that could rebuild it.
 */
function breakLegacyCommands(text: string): string {
  return text.replace(/#(?=#\[)/g, "%23");
}

/** Breaks every legacy `##[` and every `::` in text bound for stdout or stderr. See `neutralizeLog` in core. */
export const neutralizeWorkflowCommands = neutralizeLog;

function escapeProperty(value: string): string {
  return breakLegacyCommands(escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C"));
}

interface Annotation {
  readonly level: "error" | "warning" | "notice";
  readonly file: string;
  readonly line: number | null;
  readonly message: string;
}

function firstSignalLine(report: DocsDriftReport, doc: string): number | null {
  const candidate = report.deterministic.candidates.find((c) => c.path === doc);
  for (const reason of candidate?.reasons ?? []) {
    if ("lines" in reason && reason.lines.length > 0) return reason.lines[0]!;
  }
  return null;
}

function collectAnnotations(report: DocsDriftReport): Annotation[] {
  const out: Annotation[] = [];
  for (const f of report.deterministic.findings) {
    if (f.doc === null) {
      if (f.context.file !== undefined) out.push({ level: "notice", file: f.context.file, line: null, message: describeFinding(f) });
      continue;
    }
    out.push({ level: f.severity === "error" ? "error" : "notice", file: f.doc, line: f.line, message: describeFinding(f) });
  }
  for (const r of report.text) {
    if (r.decision.band === "clear" || r.status === "skipped") continue;
    out.push({ level: r.decision.band === "flag" ? "warning" : "notice", file: r.doc, line: firstSignalLine(report, r.doc), message: textLine(r) });
  }
  for (const r of report.visual) {
    if (r.decision.band === "clear") continue;
    out.push({ level: r.decision.band === "flag" ? "warning" : "notice", file: r.doc, line: r.line, message: visualLine(r) });
  }
  return out;
}

export function renderAnnotations(report: DocsDriftReport): string[] {
  return collectAnnotations(report).map((a) => {
    const props = [`file=${escapeProperty(a.file)}`, ...(a.line !== null ? [`line=${a.line}`] : []), "title=docs-drift"];
    // The message is the data of this command, after its own `::`, so a `::` inside it stays as written.
    return `::${a.level} ${props.join(",")}::${breakLegacyCommands(escapeData(a.message.replace(/`/g, "")))}`;
  });
}

/** The Checks API caps one request at 50 annotations and the summary at 65,535 characters. */
export const CHECK_RUN_MAX_ANNOTATIONS = 50;
const CHECK_RUN_MAX_SUMMARY = 65_535;
const CHECK_RUN_MAX_MESSAGE = 4_000;

export interface CheckRunOutput {
  readonly conclusion: "success" | "neutral";
  readonly output: {
    readonly title: string;
    readonly summary: string;
    readonly annotations: readonly {
      readonly path: string;
      readonly start_line: number;
      readonly end_line: number;
      readonly annotation_level: "failure" | "warning" | "notice";
      readonly title: string;
      readonly message: string;
    }[];
  };
}

/**
 * The `conclusion` and `output` fields of a Checks API check run. docs-drift is advisory, so
 * the conclusion is `neutral` when anything needs a look or the scan was incomplete, and
 * `success` otherwise. It is never a failure.
 */
export function renderCheckRun(
  report: DocsDriftReport,
  markdown = renderMarkdown(report),
  reportUrl: string | null = null,
  maxAnnotations = CHECK_RUN_MAX_ANNOTATIONS,
): CheckRunOutput {
  const s = report.summary;
  const all = collectAnnotations(report);
  const limit = Math.max(1, Math.min(Math.floor(maxAnnotations), 150));
  const kept = all.slice(0, limit);
  const overflow = all.length - kept.length;
  const note = overflow > 0 ? `\n${overflow} more annotations are in the JSON report artifact.\n` : "";
  const report_ = reportUrl === null ? "the JSON report" : `the [JSON report](${reportUrl})`;
  const summary = fitMarkdown(`${markdown}${note}`, CHECK_RUN_MAX_SUMMARY, `Summary truncated. See ${report_}.${note === "" ? "" : ` ${overflow} more annotations are there too.`}`);
  // A scan that left docs out, or skipped configured parity checks, is incomplete, so it never reads as a pass.
  const skippedDocs = s.skippedDocs ?? 0;
  const incomplete = skippedDocs > 0 || report.assetParity?.status === "skipped";
  const attention = s.deterministicErrors + s.deterministicNotices + s.flagged + s.uncertain + s.failedOpen;
  const gaps = [
    ...(skippedDocs > 0 ? [`docs skipped ${skippedDocs}`] : []),
    ...(report.assetParity?.status === "skipped" ? ["parity not checked"] : []),
  ];
  return {
    conclusion: attention > 0 || incomplete ? "neutral" : "success",
    output: {
      title: [`Errors ${s.deterministicErrors}`, `flagged ${s.flagged}`, `for review ${s.uncertain}`, `failed open ${s.failedOpen}`, ...gaps].join(" · "),
      summary,
      annotations: kept.map((a) => ({
        path: a.file,
        start_line: a.line ?? 1,
        end_line: a.line ?? 1,
        annotation_level: a.level === "error" ? "failure" : a.level,
        title: "docs-drift",
        message: a.message.length > CHECK_RUN_MAX_MESSAGE ? `${a.message.slice(0, CHECK_RUN_MAX_MESSAGE - 1)}…` : a.message,
      })),
    },
  };
}
