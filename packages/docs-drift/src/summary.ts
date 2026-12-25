import {
  FIXED_TEMPLATE_NOTE,
  alert,
  code,
  details,
  fileRef,
  footer,
  htmlCode,
  img,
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
import type { DocsDriftReport } from "./pipeline.ts";
import { describeFinding, resultLabel } from "./report.ts";
import { SURFACE_CHANGE_LABELS, type TextDriftResult } from "./text-drift.ts";
import { VISUAL_CHECK_LABELS, type VisualDriftResult } from "./visual-drift.ts";

/**
 * The rich docs-drift summary for the check run, the job summary, and the opt-in sticky comment.
 * It is one fixed template filled with counts, paths, pixel-diff numbers, and Jev scores. No
 * model-written text reaches it.
 */

export interface ScreenshotImages {
  /** The image the docs embed today. */
  readonly before?: string;
  /** The fresh capture with the Jev box drawn. */
  readonly after?: string;
  /** The deterministic focus card. */
  readonly focus?: string;
}

export interface SummaryContext extends RunContext {
  /** The stage 1 run, whose `docs-drift-input` artifact holds the fresh captures. */
  readonly stage1RunId?: string;
  /** Image locations by screenshot path. */
  readonly images?: Readonly<Record<string, ScreenshotImages>>;
  /**
   * `html` embeds https URLs with `<img>`. `attach` writes `![alt](file)` with a local file name,
   * which `gh pr comment --attach` uploads and rewrites. Defaults to `html`.
   */
  readonly imageRefs?: "html" | "attach";
  /** For a private repository, where raw URLs don't render. A link to the focus cards artifact. */
  readonly imageFallbackUrl?: string;
  /** Set on the job summary of the run that analyzed the PR, which has no hosted images yet. */
  readonly imagesInCheckRun?: boolean;
  readonly failOn?: "never" | "error" | "flag";
  /** First 16 hex characters of the report's SHA-256, for the marker. */
  readonly reportDigest?: string;
}

const BAND = { flag: "FLAG", uncertain: "REVIEW", clear: "CLEAR" } as const;
const BAND_RANK = { flag: 0, uncertain: 1, clear: 2 } as const;
const MAX_DETAILED_SCREENSHOTS = 10;
const ATTACH_NAME = /^[A-Za-z0-9._-]{1,120}\.png$/;

/** Alt text for `![alt](file)`, kept to a plain alphabet so a repo path can't add Markdown, HTML, or a line break. */
export function attachAlt(alt: string): string {
  return alt.replace(/[^A-Za-z0-9 ._\/-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "screenshot";
}

function bandCell(band: keyof typeof BAND): string {
  return band === "clear" ? BAND[band] : `**${BAND[band]}**`;
}

function resultCell(r: TextDriftResult | VisualDriftResult): string {
  return r.status === "failed" ? `**${resultLabel(r)}**` : bandCell(r.decision.band);
}

/** Failed checks sort after the ones for review and before the clear ones. */
function resultRank(r: TextDriftResult | VisualDriftResult): number {
  return r.status === "failed" ? 1.5 : BAND_RANK[r.decision.band];
}

function topCheck(r: VisualDriftResult): { label: string; p: number; band: keyof typeof BAND } | null {
  const checks = [...(r.checks ?? [])].sort((a, b) => b.probability - a.probability);
  const top = checks[0];
  return top === undefined ? null : { label: VISUAL_CHECK_LABELS[top.key], p: top.probability, band: top.decision.band };
}

function pixelCell(r: VisualDriftResult): string {
  const d = r.deterministic.pixelDiff;
  if (r.deterministic.identical) return "0.00% · 0 regions";
  if (d === null) return r.deterministic.pixelDiffSkipped === null ? "n/a" : "not compared";
  if (!d.sameDimensions) return "size changed";
  return `${(d.changedRatio * 100).toFixed(2)}% · ${plural(d.regions.length, "region")}`;
}

function signalCell(r: VisualDriftResult): string {
  if (r.status === "unchanged") return r.deterministic.identical ? "Byte-identical, Jev not called" : "Below the noise floor, Jev not called";
  if (r.status === "invalid-image") return "Not a readable PNG or JPEG";
  if (r.status === "failed") return "Jev failed open, not scored";
  const top = topCheck(r);
  return top === null ? "n/a" : `${top.label} \`${p2(top.p)}\``;
}

function screenshotsInOrder(report: DocsDriftReport): VisualDriftResult[] {
  return report.visual
    .map((r, i) => ({ r, i }))
    .sort((a, b) => resultRank(a.r) - resultRank(b.r) || a.i - b.i)
    .map((x) => x.r);
}

function textInOrder(report: DocsDriftReport): TextDriftResult[] {
  return report.text
    .map((r, i) => ({ r, i }))
    .sort((a, b) => resultRank(a.r) - resultRank(b.r) || a.i - b.i)
    .map((x) => x.r);
}

function imageTag(ctx: SummaryContext, src: string | undefined, alt: string, width: number): string | null {
  if (src === undefined) return null;
  if (ctx.imageRefs === "attach") return ATTACH_NAME.test(src) ? `![${attachAlt(alt)}](${src})` : null;
  return img(src, alt, width);
}

function headline(report: DocsDriftReport, incomplete: boolean): string {
  const flaggedScreens = report.visual.filter((r) => r.decision.band === "flag").length;
  const flaggedDocs = report.text.filter((r) => r.decision.band === "flag").length;
  const errors = report.summary.deterministicErrors;
  const parts = [
    ...(flaggedScreens > 0 ? [`${plural(flaggedScreens, "screenshot")} that no longer ${flaggedScreens === 1 ? "matches" : "match"} the UI`] : []),
    ...(flaggedDocs > 0 ? [`${plural(flaggedDocs, "doc")} that may describe the old behavior`] : []),
    ...(errors > 0 ? [`${plural(errors, "broken doc reference")}`] : []),
  ];
  if (parts.length > 0) return `## docs-drift found ${series(parts)}`;
  const review = report.summary.uncertain + report.summary.failedOpen;
  if (review > 0) return `## docs-drift needs a person to look at ${plural(review, "item")}`;
  if (incomplete) return "## docs-drift couldn't check every doc";
  return "## docs-drift found no drift";
}

function alertKind(report: DocsDriftReport, incomplete: boolean): AlertKind {
  const s = report.summary;
  if (s.flagged > 0 || s.deterministicErrors > 0) return "WARNING";
  if (s.uncertain > 0 || s.failedOpen > 0 || s.deterministicNotices > 0 || incomplete) return "NOTE";
  return "TIP";
}

function failing(report: DocsDriftReport, failOn: SummaryContext["failOn"]): boolean {
  if (failOn === "error") return report.summary.deterministicErrors > 0;
  if (failOn === "flag") return report.summary.deterministicErrors > 0 || report.summary.flagged > 0;
  return false;
}

function modeNote(report: DocsDriftReport): string | null {
  if (report.mode === "stub") return "Mode `stub`. Scores come from offline heuristics in `src/stub.ts`, not from Jev.";
  if (report.mode === "deterministic-only") return "Mode `deterministic-only`. Only plain-code checks ran, and Jev scored nothing.";
  return null;
}

function screenshotDetails(ctx: SummaryContext, r: VisualDriftResult, n: number, open: boolean): string {
  const top = topCheck(r);
  const summary = `<b>${n}. ${htmlCode(r.imagePath)}</b> · ${resultLabel(r)}${
    top === null ? "" : ` · ${top.label.toLowerCase()} <code>${p2(top.p)}</code>`
  }`;
  const body: string[] = [];
  const images = ctx.images?.[r.imagePath];
  const before = imageTag(ctx, images?.before, `${r.imagePath} as the docs show it`, 420);
  const after = imageTag(ctx, images?.after, `${r.imagePath} captured from this pull request, with the Jev box drawn`, 420);
  // The focus card already shows both sides of the change, so the full screenshots are links
  // instead of a second pair of images. They are embedded only when no focus card exists.
  const focus = imageTag(ctx, images?.focus, `Zoom on the changed regions of ${r.imagePath}`, 860);
  if (focus !== null) {
    body.push(focus, "");
    if (ctx.imageRefs !== "attach" && images?.before !== undefined && images?.after !== undefined) {
      const docsToday = link("docs today", images.before);
      const withBox = link("this pull request with the Jev box drawn", images.after);
      if (docsToday !== "docs today" && withBox !== "this pull request with the Jev box drawn") body.push(`Full screenshots, ${docsToday} and ${withBox}.`, "");
    }
  } else if (before !== null && after !== null) {
    body.push(table(["Docs today", "This pull request, Jev box drawn"], [[before, after]]), "");
  }
  if (before === null && after === null && focus === null) {
    if (ctx.imageFallbackUrl !== undefined && link("x", ctx.imageFallbackUrl) !== "x") {
      body.push(`This repository is private, so the images aren't embedded. ${link("Open the focus cards", ctx.imageFallbackUrl)}, which needs a GitHub sign-in with access to this repository.`, "");
    } else if (ctx.imagesInCheckRun === true) {
      body.push("The before, after, and focus images are in the `docs-drift / jev` check run on this commit.", "");
    }
  }
  const checks = [...(r.checks ?? [])].sort((a, b) => b.probability - a.probability);
  if (checks.length > 0) {
    body.push(
      table(
        ["Check", "p", "Band", "Box"],
        checks.map((c) => [
          VISUAL_CHECK_LABELS[c.key],
          p2(c.probability),
          bandCell(c.decision.band),
          c.box !== null ? "drawn" : c.boxError !== null ? "failed open" : "none",
        ]),
        ["left", "right", "center", "left"],
      ),
      "",
    );
  }
  if (r.status === "failed" || r.status === "invalid-image") {
    body.push(`${r.status === "failed" ? "Jev failed open on this screenshot, so it isn't scored, and it never counts as clear." : "One of the two files isn't a readable PNG or JPEG, so Jev never saw it."} Error ${code(r.error ?? "unknown")}.`, "");
  }
  const d = r.deterministic.pixelDiff;
  const where = `Embedded at ${fileRef(ctx, r.doc, r.line)}.`;
  if (d !== null && d.sameDimensions) {
    body.push(`Pixel diff found ${plural(d.regions.length, "changed region")} covering ${(d.changedRatio * 100).toFixed(2)}% of the image. ${where}`);
  } else if (d !== null) {
    body.push(`The capture is ${r.deterministic.fresh?.width ?? "?"}x${r.deterministic.fresh?.height ?? "?"} and the docs image is ${r.deterministic.stored?.width ?? "?"}x${r.deterministic.stored?.height ?? "?"}, so the whole image counts as changed. ${where}`);
  } else {
    body.push(where);
  }
  return details(summary, body, open);
}

/** Renders the rich Markdown summary. The same report and context always give the same text. */
export function renderRichSummary(report: DocsDriftReport, ctx: SummaryContext = {}): string {
  const s = report.summary;
  const incomplete = (s.skippedDocs ?? 0) > 0 || report.assetParity?.status === "skipped";
  const out: string[] = [];
  out.push(
    marker("docs-drift", {
      pr: ctx.repo !== undefined && ctx.number !== undefined ? `${ctx.repo}#${ctx.number}` : undefined,
      head: ctx.headSha,
      "report-digest": ctx.reportDigest,
    }),
    "",
    headline(report, incomplete),
    "",
  );

  const unchanged = report.visual.filter((r) => r.status === "unchanged").length;
  const counts = [
    `${s.flagged} flagged`,
    plural(s.deterministicErrors, "error"),
    `${s.uncertain} for review`,
    ...(s.failedOpen > 0 ? [`${s.failedOpen} failed open`] : []),
    ...(report.visual.length > 0 ? [`${unchanged} unchanged`] : []),
  ];
  const verdict = failing(report, ctx.failOn)
    ? `This check fails because \`fail_on\` is \`${ctx.failOn}\`.`
    : "This check is advisory and does not block the merge.";
  const alertBody = [`**${counts.join(" · ")}.** ${verdict}`];
  if (incomplete) alertBody.push("", "Some docs or parity rules weren't checked, so this result is incomplete. See below.");
  const mode = modeNote(report);
  if (mode !== null) alertBody.push("", mode);
  out.push(alert(alertKind(report, incomplete), alertBody), "");

  const screens = screenshotsInOrder(report);
  if (screens.length > 0 || report.visualSkipped.length > 0) {
    out.push("### Screenshots", "");
    const rows = screens.map((r, i) => [
      String(i + 1),
      fileRef(ctx, r.doc, r.line, { table: true }),
      tcode(r.imagePath),
      pixelCell(r),
      signalCell(r),
      resultCell(r),
    ]);
    for (const skip of report.visualSkipped) {
      const why = skip.reason === "no-fresh-capture" ? "No fresh capture" : skip.reason === "too-large" ? "Over the 20 MB limit" : "Jev not run";
      rows.push([
        String(rows.length + 1),
        fileRef(ctx, skip.doc, skip.line, { table: true }),
        tcode(skip.imagePath),
        skip.changedRatio === null ? "n/a" : `${(skip.changedRatio * 100).toFixed(2)}%`,
        `${why}, not scored`,
        "**REVIEW**",
      ]);
    }
    out.push(table(["", "Doc", "Screenshot", "Pixel change", "Top signal", "Band"], rows, ["center", "left", "left", "right", "left", "center"]), "");
  }

  const texts = textInOrder(report).filter((r) => r.decision.band !== "clear" || r.status === "failed");
  if (texts.length > 0 || report.textSkipped.length > 0) {
    out.push("### Docs", "");
    const rows = texts.map((r, i) => {
      const fc = r.topFactCheck;
      return [
        String(i + 1),
        fileRef(ctx, r.doc, fc?.matchedLines[0] ?? null, { table: true }),
        fc === null ? (r.status === "failed" ? "Jev failed open, not scored" : "n/a") : `${SURFACE_CHANGE_LABELS[fc.kind]} ${tcode(fc.subject, 120)}`,
        p2(r.probability),
        resultCell(r),
      ];
    });
    for (const skip of report.textSkipped) {
      rows.push([
        String(rows.length + 1),
        fileRef(ctx, skip.doc, null, { table: true }),
        skip.reason === "deterministic-error" ? "Deterministic error already reported" : "Jev not run",
        "n/a",
        "**REVIEW**",
      ]);
    }
    out.push(table(["", "Doc", "Top signal", "p", "Band"], rows, ["center", "left", "left", "right", "center"]), "");
  }

  const findings = report.deterministic.findings;
  if (findings.length > 0) {
    out.push("### Deterministic findings", "");
    for (const f of findings) {
      const where = f.doc === null ? "" : `${fileRef(ctx, f.doc, f.line)} `;
      out.push(`- [ ] ${f.severity === "error" ? "**Error**" : "Notice"} ${where}${describeFinding(f)}`);
    }
    out.push("");
  }

  const steps = fixSteps(report, ctx);
  if (steps.length > 0) {
    out.push("### What to do", "", ...steps.map((step, i) => `${i + 1}. ${step}`), "");
  }

  const detailed = screens.filter((r) => r.status !== "unchanged");
  detailed.slice(0, MAX_DETAILED_SCREENSHOTS).forEach((r, i) => {
    out.push(screenshotDetails(ctx, r, screens.indexOf(r) + 1, i === 0), "");
  });
  if (detailed.length > MAX_DETAILED_SCREENSHOTS) {
    out.push(`${detailed.length - MAX_DETAILED_SCREENSHOTS} more changed screenshots are in the JSON report.`, "");
  }

  out.push(textDetails(ctx, report), "");

  const skipped = report.deterministic.skippedDocs ?? [];
  if (skipped.length > 0) {
    out.push(
      details(
        `Skipped docs · ${skipped.length}`,
        [
          `${plural(skipped.length, "doc")} ${skipped.length === 1 ? "wasn't" : "weren't"} scanned, so this check is incomplete. Raise \`--max-html-docs\`, or use \`--exclude\` for generated output.`,
          "",
          ...skipped.slice(0, 20).map((k) => `- ${code(k.path)} · ${code(k.reason)}`),
          ...(skipped.length > 20 ? [`- and ${skipped.length - 20} more`] : []),
        ],
      ),
      "",
    );
  }
  if (report.assetParity?.status === "skipped") {
    out.push(
      `Asset parity is configured, but ${report.assetParity.reason === "missing-from-base" ? "its manifest isn't in the trusted base commit" : "no trusted base commit was found to read its manifest from"}. No copied assets were checked.`,
      "",
    );
  }

  out.push(howDecided(report), "");

  const scored = report.visual.filter((r) => r.status === "scored").length;
  const run = runUrl(ctx);
  const artifacts = runUrl(ctx, "#artifacts");
  out.push(
    footer([
      `docs-drift \`v${pkg.version}\``,
      `model ${report.models.length === 0 ? "none" : report.models.map((m) => code(m)).join(", ")}`,
      ...(report.visual.length > 0 ? [`${scored} of ${plural(report.visual.length, "screenshot")} scored`] : []),
      `Jev cost ${usd(report.cost.reportedCostUsd)}`,
      `thresholds low ${report.thresholds.low.toFixed(2)}, high ${report.thresholds.high.toFixed(2)}`,
      run === null ? "" : link("run", run),
      artifacts === null ? "" : link("JSON report", artifacts),
      FIXED_TEMPLATE_NOTE,
    ]),
  );
  return `${out.join("\n")}\n`;
}

function fixSteps(report: DocsDriftReport, ctx: SummaryContext): string[] {
  const steps: string[] = [];
  const screens = report.visual.filter((r) => r.decision.band === "flag");
  if (screens.length > 0) {
    const stage1 = ctx.stage1RunId !== undefined ? runUrl({ ...ctx, runId: ctx.stage1RunId }, "#artifacts") : null;
    steps.push(`Download the fresh captures from the ${link("`docs-drift-input` artifact", stage1)} of the stage 1 run.`);
    steps.push(`Replace the ${plural(screens.length, "flagged screenshot")} with the matching captures and commit them to this branch.`);
    const docs = [...new Set(screens.map((r) => r.doc))];
    steps.push(`Read the text next to each image in ${series(docs.slice(0, 5).map((d) => code(d)))}${docs.length > 5 ? " and the other docs" : ""}, and update any label the new capture no longer shows.`);
  }
  if (report.text.some((r) => r.decision.band === "flag")) {
    steps.push("Open each flagged doc at its linked line and update it for the change in its Top signal column.");
  }
  if (report.summary.deterministicErrors > 0) {
    steps.push("Fix each error under Deterministic findings. Plain code found these, so they are certain and Jev never scored them.");
  }
  if (report.summary.uncertain > 0) {
    steps.push(`Look at the rows marked REVIEW. Their scores fall between ${report.thresholds.low.toFixed(2)} and ${report.thresholds.high.toFixed(2)}, so a person decides.`);
  }
  if (report.summary.failedOpen > 0) {
    steps.push("Rerun the workflow for anything that failed open. It isn't scored, and it never counts as clear.");
  }
  return steps;
}

function textDetails(ctx: SummaryContext, report: DocsDriftReport): string {
  const s = report.summary;
  const label = `Text drift · ${plural(s.candidates, "candidate doc")} of ${s.docsScanned} scanned`;
  if (report.text.length === 0) {
    return details(label, ["No doc section matched an identifier, flag, or string that this PR changes, so Jev read no doc text."]);
  }
  const rows = textInOrder(report).flatMap((r) =>
    (r.factChecks ?? []).length === 0
      ? [[fileRef(ctx, r.doc, null, { table: true }), r.status === "failed" ? "Jev failed open" : "n/a", "", p2(r.probability), resultCell(r)]]
      : [...(r.factChecks ?? [])]
          .sort((a, b) => b.probability - a.probability)
          .map((fc) => [
            fileRef(ctx, r.doc, fc.matchedLines[0] ?? null, { table: true }),
            SURFACE_CHANGE_LABELS[fc.kind],
            tcode(fc.subject, 120),
            p2(fc.probability),
            bandCell(fc.decision.band),
          ]),
  );
  return details(label, [table(["Doc", "Check", "Subject", "p", "Band"], rows, ["left", "left", "left", "right", "center"])]);
}

function howDecided(report: DocsDriftReport): string {
  const identical = report.visual.filter((r) => r.status === "unchanged");
  const scored = report.visual.filter((r) => r.status === "scored").length;
  const model = report.models.length === 0 ? "no model" : report.models.map((m) => `\`${m}\``).join(" and ");
  const lines = [
    `1. Plain code compared the PR diff with every doc and checked links, images, and identifiers. ${
      identical.length > 0
        ? `${plural(identical.length, "screenshot")} matched the fresh capture or changed only below the noise floor, so Jev never saw ${identical.length === 1 ? "it" : "them"}.`
        : "No check that plain code settles went to Jev."
    }`,
    report.mode === "deterministic-only"
      ? "2. Jev didn't run in this mode."
      : `2. ${report.mode === "stub" ? "The offline stub" : `Jev ${model}`} scored ${plural(report.text.filter((r) => r.status !== "failed").length, "candidate doc")} and ${plural(scored, "changed screenshot")}, and drew a box around the top flagged region of each screenshot.`,
    `3. Scores below ${report.thresholds.low.toFixed(2)} clear, scores at or above ${report.thresholds.high.toFixed(2)} flag, and the rest go to a person.`,
    "4. A Jev error or timeout fails open. The item then shows as not scored, never as clear.",
  ];
  return details("How this check decided", lines);
}
