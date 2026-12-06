import { posix } from "node:path";
import {
  COMMIT_STATUS_DESCRIPTION_LIMIT,
  FIXED_TEMPLATE_NOTE,
  code,
  fileRef,
  inlineFingerprint,
  link,
  p2,
  plural,
  type CommitStatusState,
  type InlineCommentInput,
  type RunContext,
} from "@goodhunch/core";
import type { DeterministicFinding } from "./deterministic.ts";
import { parseUnifiedDiff, type FileDiff } from "./diff.ts";
import type { DocsDriftReport } from "./pipeline.ts";
import { describeFinding } from "./report.ts";
import type { ScreenshotImages } from "./summary.ts";
import { SURFACE_CHANGE_LABELS, type TextDriftResult } from "./text-drift.ts";
import { VISUAL_CHECK_LABELS, type VisualDriftResult } from "./visual-drift.ts";

/**
 * Commit status descriptors and diff-anchored inline pull request review comments for docs-drift.
 * Every string is a fixed template filled with deterministic findings and Jev probabilities.
 * No model-written prose enters any comment or status.
 */

export interface DocsDriftStatusPayload {
  readonly state: CommitStatusState;
  readonly description: string;
}

export interface DocsDriftInlinePayload {
  readonly reviewBody: string;
  readonly comments: readonly InlineCommentInput[];
  readonly unanchored: number;
  readonly resolveOutdated: boolean;
  readonly resolveKeyPrefixes: readonly string[];
}

export interface DocsDriftInlineContext extends RunContext {
  readonly images?: Readonly<Record<string, ScreenshotImages>>;
}

interface DiffFileIndex {
  readonly path: string;
  readonly right: Map<number, string>;
  readonly rightAdded: Map<number, string>;
  readonly leftRemoved: Map<number, string>;
  readonly firstChanged: { readonly line: number; readonly side: "RIGHT" | "LEFT" } | null;
}

function indexDiff(diff: string | readonly FileDiff[]): Map<string, DiffFileIndex> {
  const files = typeof diff === "string" ? parseUnifiedDiff(diff) : diff;
  const out = new Map<string, DiffFileIndex>();
  for (const file of files) {
    if (file.binary) continue;
    const right = new Map<number, string>();
    const rightAdded = new Map<number, string>();
    const leftRemoved = new Map<number, string>();
    let firstChanged: { readonly line: number; readonly side: "RIGHT" | "LEFT" } | null = null;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.newLine !== null) {
          right.set(line.newLine, line.text);
          if (line.kind === "add") {
            rightAdded.set(line.newLine, line.text);
            if (firstChanged === null) firstChanged = { line: line.newLine, side: "RIGHT" };
          }
        }
        if (line.kind === "remove" && line.oldLine !== null) {
          leftRemoved.set(line.oldLine, line.text);
          if (firstChanged === null) firstChanged = { line: line.oldLine, side: "LEFT" };
        }
      }
    }
    out.set(file.path, { path: file.path, right, rightAdded, leftRemoved, firstChanged });
  }
  return out;
}

function clipStatus(text: string): string {
  const chars = [...text];
  return chars.length <= COMMIT_STATUS_DESCRIPTION_LIMIT ? text : `${chars.slice(0, COMMIT_STATUS_DESCRIPTION_LIMIT - 1).join("")}…`;
}

/**
 * Builds the GitHub Commit Status state and 140-character description for a docs-drift run.
 * Advisory runs (`failOn === "never"`) stay `success` so they never block merges while still
 * surfacing counts directly in the pull request merge box.
 */
export function buildDocsDriftStatus(report: DocsDriftReport, failOn: "never" | "error" | "flag" = "never"): DocsDriftStatusPayload {
  const s = report.summary;
  const incomplete = (s.skippedDocs ?? 0) > 0 || report.assetParity?.status === "skipped";
  const failing =
    (failOn === "error" && s.deterministicErrors > 0) ||
    (failOn === "flag" && (s.deterministicErrors > 0 || s.flagged > 0));
  const counts = [
    ...(s.deterministicErrors > 0 ? [plural(s.deterministicErrors, "error")] : []),
    ...(s.flagged > 0 ? [`${s.flagged} flagged`] : []),
    ...(s.uncertain > 0 ? [`${s.uncertain} for review`] : []),
    ...(s.failedOpen > 0 ? [`${s.failedOpen} failed open`] : []),
  ];
  if (counts.length === 0) {
    if (incomplete) {
      const skipped = s.skippedDocs ?? 0;
      const detail = skipped > 0 ? `${plural(skipped, "doc")} skipped` : "asset parity not checked";
      return { state: "success", description: clipStatus(`Incomplete scan · ${detail} · see details`) };
    }
    const checked =
      s.screenshotPairs > 0
        ? `${plural(s.docsScanned, "doc")}, ${plural(s.screenshotPairs, "screenshot")} checked`
        : `${plural(s.docsScanned, "doc")} checked`;
    return { state: "success", description: clipStatus(`Clean · ${checked}, 0 findings`) };
  }
  if (failing) {
    return { state: "failure", description: clipStatus(`${counts.join(", ")} · failing (fail-on ${failOn})`) };
  }
  return { state: "success", description: clipStatus(`Advisory · ${counts.join(", ")} · see details`) };
}

function encodeMarkdownPath(relPath: string): string {
  return relPath
    .split("/")
    .map((seg) =>
      seg === "" || seg === "." || seg === ".."
        ? seg
        : encodeURIComponent(seg).replace(/[()<>]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("/");
}

function relativeReplacement(docPath: string, originalSubject: string, movedTo: string): string | null {
  if (originalSubject.startsWith("/")) return null;
  if (/[\u0000-\u001f\u007f`\\]/.test(movedTo)) return null;
  const suffixMatch = /([?#].*)$/.exec(originalSubject);
  const suffix = suffixMatch?.[1] ?? "";
  if (/[\u0000-\u001f\u007f\s`<>()\\]/.test(suffix)) return null;
  const docDir = posix.dirname(docPath);
  let rel = docDir === "." ? movedTo : posix.relative(docDir, movedTo);
  if (originalSubject.startsWith("./") && !rel.startsWith("./") && !rel.startsWith("../")) {
    rel = `./${rel}`;
  }
  const encoded = encodeMarkdownPath(rel);
  const candidate = `${encoded}${suffix}`;
  if (candidate === originalSubject || /[\r\n`\s]/.test(candidate)) return null;
  return candidate;
}

const TOKEN_BOUNDARY_CHAR = /[A-Za-z0-9_-]/;

function matchesToken(text: string, needle: string): boolean {
  if (needle === "") return false;
  if (/\s/.test(needle)) return text.includes(needle);
  let idx = text.indexOf(needle);
  while (idx !== -1) {
    const before = idx > 0 ? text[idx - 1]! : "";
    const after = idx + needle.length < text.length ? text[idx + needle.length]! : "";
    const okBefore = before === "" || !TOKEN_BOUNDARY_CHAR.test(before);
    const okAfter = after === "" || !TOKEN_BOUNDARY_CHAR.test(after);
    if (okBefore && okAfter) return true;
    idx = text.indexOf(needle, idx + 1);
  }
  return false;
}

function deterministicSuggestion(diffLine: string, finding: DeterministicFinding): string | null {
  if ((finding.kind !== "missing-link-target" && finding.kind !== "missing-image") || finding.doc === null) return null;
  const movedTo = finding.context.movedTo;
  if (movedTo === undefined || movedTo === "") return null;
  if (diffLine.includes("```") || /[\r\n]/.test(diffLine)) return null;
  const parts = diffLine.split(finding.subject);
  if (parts.length !== 2) return null;
  const replacement = relativeReplacement(finding.doc, finding.subject, movedTo);
  if (replacement === null) return null;
  const updated = `${parts[0]}${replacement}${parts[1]}`;
  if (updated.includes("```") || updated === diffLine) return null;
  return ["```suggestion", updated, "```"].join("\n");
}

function findLineInDiff(
  diffIndex: Map<string, DiffFileIndex>,
  preferredFile: string | undefined,
  needle: string,
  preferSide: "LEFT" | "RIGHT",
  allowedFiles?: ReadonlySet<string>,
  excludedFile?: string,
): { readonly path: string; readonly line: number; readonly side: "LEFT" | "RIGHT" } | null {
  const isAllowed = (path: string) => {
    if (excludedFile !== undefined && path === excludedFile) return false;
    return allowedFiles === undefined || allowedFiles.has(path);
  };
  const ordered: DiffFileIndex[] = [];
  if (preferredFile !== undefined && isAllowed(preferredFile)) {
    const direct = diffIndex.get(preferredFile);
    if (direct !== undefined) ordered.push(direct);
  }
  for (const entry of diffIndex.values()) {
    if (entry.path !== preferredFile && isAllowed(entry.path)) ordered.push(entry);
  }
  const sides: readonly ("LEFT" | "RIGHT")[] = preferSide === "LEFT" ? ["LEFT", "RIGHT"] : ["RIGHT", "LEFT"];
  for (const entry of ordered) {
    for (const side of sides) {
      const map = side === "LEFT" ? entry.leftRemoved : entry.rightAdded;
      for (const [lineNo, text] of map) {
        if (matchesToken(text, needle)) return { path: entry.path, line: lineNo, side };
      }
    }
  }
  if (preferredFile !== undefined && isAllowed(preferredFile)) {
    const direct = diffIndex.get(preferredFile);
    if (direct?.firstChanged !== null && direct?.firstChanged !== undefined) {
      return { path: direct.path, line: direct.firstChanged.line, side: direct.firstChanged.side };
    }
  }
  for (const entry of ordered) {
    for (const side of sides) {
      const map = side === "LEFT" ? entry.leftRemoved : entry.rightAdded;
      for (const [lineNo, text] of map) {
        if (needle !== "" && text.includes(needle)) return { path: entry.path, line: lineNo, side };
      }
    }
  }
  return null;
}

function sourceFileForRemoved(report: DocsDriftReport, f: DeterministicFinding): string | undefined {
  if (f.context.file !== undefined && f.context.file !== "") return f.context.file;
  for (const sc of report.deterministic.surfaceChanges) {
    if (
      ("old_flag" in sc && sc.old_flag === f.subject) ||
      ("old_env" in sc && sc.old_env === f.subject) ||
      ("name" in sc && sc.name === f.subject) ||
      ("removed_line" in sc && typeof sc.removed_line === "string" && matchesToken(sc.removed_line, f.subject))
    ) {
      return sc.file;
    }
  }
  return undefined;
}

function anchorDeterministicFinding(
  report: DocsDriftReport,
  f: DeterministicFinding,
  diffIndex: Map<string, DiffFileIndex>,
  ctx: DocsDriftInlineContext,
): InlineCommentInput | null {
  if (f.severity !== "error") return null;

  // Case 1: the doc line itself is in the PR diff.
  if (f.doc !== null && f.line !== null) {
    const docDiff = diffIndex.get(f.doc);
    const diffLine = docDiff?.right.get(f.line);
    if (diffLine !== undefined) {
      const suggestion = deterministicSuggestion(diffLine, f);
      const body = [
        `**GoodHunch · docs-drift** · Error: ${describeFinding(f)}.`,
        ...(suggestion !== null ? ["", suggestion] : []),
        "",
        `<sub>Deterministic check · ${FIXED_TEMPLATE_NOTE}</sub>`,
      ].join("\n");
      return {
        key: `det:${inlineFingerprint(["det", f.kind, f.doc, String(f.line), f.subject])}`,
        path: f.doc,
        line: f.line,
        side: "RIGHT",
        body,
      };
    }
  }

  // Case 2: doc wasn't modified in the PR, so anchor on the code line that removed the identifier.
  if (f.kind === "removed-identifier-documented" && f.doc !== null) {
    const preferred = sourceFileForRemoved(report, f);
    const codeSet = new Set<string>(report.deterministic.codeFiles);
    if (preferred !== undefined) codeSet.add(preferred);
    const anchor = findLineInDiff(
      diffIndex,
      preferred,
      f.subject,
      "LEFT",
      codeSet.size > 0 ? codeSet : undefined,
      f.doc,
    );
    if (anchor !== null) {
      const kind = f.context.identifierKind ?? "identifier";
      const docLink = fileRef(ctx, f.doc, f.line);
      const body = [
        `**GoodHunch · docs-drift** · Removed ${kind} ${code(f.subject)} is still documented in ${docLink}.`,
        "",
        `<sub>Deterministic check · ${FIXED_TEMPLATE_NOTE}</sub>`,
      ].join("\n");
      return {
        key: `det:${inlineFingerprint(["det-code", f.kind, f.doc, String(f.line ?? 0), f.subject])}`,
        path: anchor.path,
        line: anchor.line,
        side: anchor.side,
        body,
      };
    }
  }

  // Case 3: copied asset out of sync, so anchor on the source asset if it's a non-binary diff file.
  if (f.kind === "stale-copied-asset" && f.context.source !== undefined) {
    const srcDiff = diffIndex.get(f.context.source);
    if (srcDiff?.firstChanged !== null && srcDiff?.firstChanged !== undefined) {
      const targetLink = fileRef(ctx, f.subject, null);
      const body = [
        `**GoodHunch · docs-drift** · ${describeFinding(f)} (${targetLink}).`,
        "",
        `<sub>Deterministic check · ${FIXED_TEMPLATE_NOTE}</sub>`,
      ].join("\n");
      return {
        key: `det:${inlineFingerprint(["det-parity", f.subject, f.context.source])}`,
        path: srcDiff.path,
        line: srcDiff.firstChanged.line,
        side: srcDiff.firstChanged.side,
        body,
      };
    }
  }

  return null;
}

function surfaceFileForText(report: DocsDriftReport, r: TextDriftResult): { readonly file: string; readonly needle: string } | null {
  const fc = r.topFactCheck;
  if (fc === null) return null;
  for (const sc of report.deterministic.surfaceChanges) {
    if (sc.kind !== fc.kind) continue;
    const removed = "removed_line" in sc && typeof sc.removed_line === "string" ? sc.removed_line.trim() : "";
    const added = "added_line" in sc && typeof sc.added_line === "string" ? sc.added_line.trim() : "";
    const token =
      "old_flag" in sc
        ? sc.old_flag
        : "new_flag" in sc
          ? sc.new_flag
          : "old_env" in sc
            ? sc.old_env
            : "new_env" in sc
              ? sc.new_env
              : "name" in sc
                ? sc.name
                : "";
    if (token !== "" && fc.subject.includes(token)) {
      return { file: sc.file, needle: added || removed || token };
    }
  }
  const candidate = report.deterministic.candidates.find((c) => c.path === r.doc);
  for (const reason of candidate?.reasons ?? []) {
    if ("file" in reason && typeof reason.file === "string") {
      return { file: reason.file, needle: fc.subject.split(" -> ")[0] ?? "" };
    }
  }
  return null;
}

function anchorTextFlag(
  report: DocsDriftReport,
  r: TextDriftResult,
  diffIndex: Map<string, DiffFileIndex>,
  ctx: DocsDriftInlineContext,
): InlineCommentInput | null {
  if (r.decision.band !== "flag" || r.status !== "scored") return null;
  const fc = r.topFactCheck;
  const docLine = fc?.matchedLines[0] ?? null;
  const label = fc === null ? "Text drift" : SURFACE_CHANGE_LABELS[fc.kind];
  const subjectPart = fc === null ? "" : ` ${code(fc.subject, 120)}`;

  // Prefer the doc line if the doc itself is in the diff.
  if (docLine !== null && diffIndex.get(r.doc)?.right.has(docLine) === true) {
    const body = [
      `**GoodHunch · docs-drift** · ${label}${subjectPart} flagged this section (\`p = ${p2(r.probability)}\`).`,
      "",
      `<sub>Jev score · ${FIXED_TEMPLATE_NOTE}</sub>`,
    ].join("\n");
    return {
      key: `text:${inlineFingerprint(["text-doc", r.doc, fc?.kind ?? "drift", fc?.subject ?? ""])}`,
      path: r.doc,
      line: docLine,
      side: "RIGHT",
      body,
    };
  }

  // Otherwise anchor on the changed source line that triggered the check.
  const src = surfaceFileForText(report, r);
  if (src !== null) {
    const codeSet = new Set<string>(report.deterministic.codeFiles);
    codeSet.add(src.file);
    const anchor = findLineInDiff(diffIndex, src.file, src.needle, "RIGHT", codeSet, r.doc);
    if (anchor !== null) {
      const docLink = fileRef(ctx, r.doc, docLine);
      const body = [
        `**GoodHunch · docs-drift** · ${label}${subjectPart} may leave ${docLink} out of date (\`p = ${p2(r.probability)}\`).`,
        "",
        `<sub>Jev score · ${FIXED_TEMPLATE_NOTE}</sub>`,
      ].join("\n");
      return {
        key: `text:${inlineFingerprint(["text-src", r.doc, fc?.kind ?? "drift", fc?.subject ?? "", anchor.path])}`,
        path: anchor.path,
        line: anchor.line,
        side: anchor.side,
        body,
      };
    }
  }

  return null;
}

function anchorVisualFlag(
  r: VisualDriftResult,
  diffIndex: Map<string, DiffFileIndex>,
  ctx: DocsDriftInlineContext,
): InlineCommentInput | null {
  if (r.decision.band !== "flag" || r.status !== "scored") return null;
  if (diffIndex.get(r.doc)?.right.has(r.line) !== true) return null;
  const top = [...(r.checks ?? [])].sort((a, b) => b.probability - a.probability)[0];
  const signal = top === undefined ? `p = ${p2(r.probability)}` : `${VISUAL_CHECK_LABELS[top.key]} (\`p = ${p2(top.probability)}\`)`;
  const focusUrl = ctx.images?.[r.imagePath]?.focus;
  const focusNote = focusUrl !== undefined ? ` · ${link("Focus card", focusUrl)}` : "";
  const body = [
    `**GoodHunch · docs-drift** · Screenshot ${code(r.imagePath)} no longer matches the UI. Top signal ${signal}${focusNote}.`,
    "",
    `<sub>Jev visual score · ${FIXED_TEMPLATE_NOTE}</sub>`,
  ].join("\n");
  return {
    key: `visual:${inlineFingerprint(["visual", r.doc, String(r.line), r.imagePath])}`,
    path: r.doc,
    line: r.line,
    side: "RIGHT",
    body,
  };
}

/**
 * Produces diff-anchored inline pull request review comments for high-signal docs-drift findings
 * (deterministic errors and Jev-flagged docs or screenshots). Notices and clear results are never
 * posted inline.
 */
export function buildDocsDriftInlineFindings(
  report: DocsDriftReport,
  diff: string | readonly FileDiff[],
  ctx: DocsDriftInlineContext = {},
): DocsDriftInlinePayload {
  const diffIndex = indexDiff(diff);
  const comments: InlineCommentInput[] = [];
  let totalHighSignal = 0;

  for (const f of report.deterministic.findings) {
    if (f.severity !== "error") continue;
    totalHighSignal++;
    const c = anchorDeterministicFinding(report, f, diffIndex, ctx);
    if (c !== null) comments.push(c);
  }
  for (const r of report.text) {
    if (r.decision.band !== "flag" || r.status !== "scored") continue;
    totalHighSignal++;
    const c = anchorTextFlag(report, r, diffIndex, ctx);
    if (c !== null) comments.push(c);
  }
  for (const r of report.visual) {
    if (r.decision.band !== "flag" || r.status !== "scored") continue;
    totalHighSignal++;
    const c = anchorVisualFlag(r, diffIndex, ctx);
    if (c !== null) comments.push(c);
  }

  const unanchored = Math.max(0, totalHighSignal - comments.length);
  const parts = [
    ...(report.summary.deterministicErrors > 0 ? [plural(report.summary.deterministicErrors, "broken doc reference")] : []),
    ...(report.summary.flagged > 0 ? [plural(report.summary.flagged, "flagged drift item")] : []),
  ];
  const reviewBody =
    parts.length > 0
      ? `**GoodHunch · docs-drift** found ${parts.join(" and ")}.${unanchored > 0 ? ` ${plural(unanchored, "additional item")} outside this diff ${unanchored === 1 ? "is" : "are"} listed in the check run summary.` : ""}`
      : "**GoodHunch · docs-drift**";

  const detComplete = (report.summary.skippedDocs ?? 0) === 0 && report.assetParity?.status !== "skipped";
  const textComplete =
    detComplete &&
    report.mode !== "deterministic-only" &&
    report.summary.failedOpen === 0 &&
    (report.summary.droppedCandidates ?? 0) === 0 &&
    report.textSkipped.length === 0 &&
    report.text.every((t) => t.status === "scored" && !t.truncated.doc && !t.truncated.diff);
  const visualComplete =
    detComplete &&
    report.mode !== "deterministic-only" &&
    report.summary.failedOpen === 0 &&
    report.summary.screenshotPairs > 0 &&
    report.visualSkipped.length === 0 &&
    report.visual.every((v) => (v.status === "unchanged" || v.status === "scored") && v.error === null);
  const resolveKeyPrefixes = [
    ...(detComplete ? ["det:"] : []),
    ...(textComplete ? ["text:"] : []),
    ...(visualComplete ? ["visual:"] : []),
  ];

  return {
    reviewBody,
    comments,
    unanchored,
    resolveOutdated: resolveKeyPrefixes.length > 0,
    resolveKeyPrefixes,
  };
}
