#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { escapeLogData, neutralizeLog } from "./gfm.ts";
import {
  GitHubFeedbackError,
  publishCheckRun,
  publishCommitStatus,
  syncInlineReview,
  type CheckRunAnnotation,
  type CommitStatusState,
  type InlineCommentInput,
} from "./github-feedback.ts";
import { isRecord } from "./helpers.ts";
import { createGhExec, type GhExec, type StickyTool } from "./sticky-comment.ts";

const USAGE = `goodhunch feedback

Usage
  feedback-cli status        --repo <o/n> --sha <sha> --state <pending|success|failure|error>
                             --context <ctx> --description <text> [--target-url <url>] [--best-effort]
  feedback-cli check-run     --repo <o/n> --sha <sha> --name <name> --payload <check-run.json>
                             [--conclusion <success|neutral|failure>] [--details-url <url>] [--best-effort]
  feedback-cli inline-review --tool <docs-drift|supply-chain> --repo <o/n> --number <n>
                             --head-sha <sha> --findings <inline.json>
                             [--author <login> | --author-from-token] [--max-comments <n>]
                             [--no-resolve] [--best-effort]
`;

const STATES = new Set<CommitStatusState>(["pending", "success", "failure", "error"]);
const CONCLUSIONS = new Set(["success", "neutral", "failure"] as const);
const TOOLS: readonly StickyTool[] = ["docs-drift", "supply-chain"];

function readJsonFile(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    throw new GitHubFeedbackError(`${label} isn't readable JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function resolveAuthor(gh: GhExec, author: string | undefined, fromToken: boolean): Promise<string> {
  if (author !== undefined && fromToken) throw new GitHubFeedbackError("pick one of --author and --author-from-token");
  if (!fromToken) return author ?? "github-actions[bot]";
  const who = await gh(["api", "user", "--jq", ".login"]);
  if (who.code !== 0) throw new GitHubFeedbackError("gh api user failed, so the token's login is unknown");
  return who.stdout.trim();
}

export async function main(
  argv: readonly string[],
  gh: GhExec,
  io: { stdout: (t: string) => void; stderr: (t: string) => void },
): Promise<number> {
  const log = (message: string) => io.stderr(`goodhunch feedback: ${neutralizeLog(escapeLogData(message))}\n`);
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    io.stderr(USAGE);
    return sub === undefined ? 2 : 0;
  }
  try {
    if (sub === "status") {
      const { values } = parseArgs({
        args: [...rest],
        options: {
          repo: { type: "string" },
          sha: { type: "string" },
          state: { type: "string" },
          context: { type: "string" },
          description: { type: "string" },
          "status-json": { type: "string" },
          "target-url": { type: "string" },
          "best-effort": { type: "boolean" },
        },
      });
      let state = values.state;
      let description = values.description;
      if (values["status-json"] !== undefined) {
        const raw = readJsonFile(values["status-json"], "--status-json");
        if (!isRecord(raw) || typeof raw.state !== "string" || typeof raw.description !== "string") {
          throw new GitHubFeedbackError("--status-json must contain string state and description fields");
        }
        state = state ?? raw.state;
        description = description ?? raw.description;
      }
      if (values.repo === undefined || values.sha === undefined || values.context === undefined || state === undefined || description === undefined) {
        io.stderr(USAGE);
        return 2;
      }
      if (!STATES.has(state as CommitStatusState)) {
        log(`--state must be pending, success, failure, or error, got ${state}`);
        return 2;
      }
      const outcome = await publishCommitStatus({
        gh,
        repo: values.repo,
        sha: values.sha,
        state: state as CommitStatusState,
        context: values.context,
        description,
        ...(values["target-url"] !== undefined && values["target-url"] !== "" ? { targetUrl: values["target-url"] } : {}),
        bestEffort: values["best-effort"] === true,
      });
      io.stdout(`${JSON.stringify(outcome)}\n`);
      return 0;
    }

    if (sub === "check-run") {
      const { values } = parseArgs({
        args: [...rest],
        options: {
          repo: { type: "string" },
          sha: { type: "string" },
          name: { type: "string" },
          payload: { type: "string" },
          conclusion: { type: "string" },
          "details-url": { type: "string" },
          "best-effort": { type: "boolean" },
        },
      });
      if (values.repo === undefined || values.sha === undefined || values.name === undefined || values.payload === undefined) {
        io.stderr(USAGE);
        return 2;
      }
      const raw = readJsonFile(values.payload, "--payload");
      if (!isRecord(raw) || !isRecord(raw.output) || typeof raw.output.title !== "string" || typeof raw.output.summary !== "string") {
        throw new GitHubFeedbackError("--payload must be a check run JSON object with output.title and output.summary");
      }
      const conclusionRaw = values.conclusion ?? (typeof raw.conclusion === "string" ? raw.conclusion : "neutral");
      if (!CONCLUSIONS.has(conclusionRaw as "success" | "neutral" | "failure")) {
        log(`--conclusion must be success, neutral, or failure, got ${conclusionRaw}`);
        return 2;
      }
      const annotations = Array.isArray(raw.output.annotations) ? (raw.output.annotations as CheckRunAnnotation[]) : [];
      const outcome = await publishCheckRun({
        gh,
        repo: values.repo,
        headSha: values.sha,
        name: values.name,
        conclusion: conclusionRaw as "success" | "neutral" | "failure",
        title: raw.output.title,
        summary: raw.output.summary,
        annotations,
        ...(values["details-url"] !== undefined && values["details-url"] !== "" ? { detailsUrl: values["details-url"] } : {}),
        bestEffort: values["best-effort"] === true,
      });
      io.stdout(`${JSON.stringify(outcome)}\n`);
      return 0;
    }

    if (sub === "inline-review") {
      const { values } = parseArgs({
        args: [...rest],
        options: {
          tool: { type: "string" },
          repo: { type: "string" },
          number: { type: "string" },
          "head-sha": { type: "string" },
          findings: { type: "string" },
          author: { type: "string" },
          "author-from-token": { type: "boolean" },
          "max-comments": { type: "string" },
          "no-resolve": { type: "boolean" },
          "best-effort": { type: "boolean" },
        },
      });
      const tool = values.tool as StickyTool | undefined;
      if (tool === undefined || !TOOLS.includes(tool)) {
        log(`--tool must be ${TOOLS.join(" or ")}. sec-triage never posts inline review comments.`);
        return 2;
      }
      if (values.repo === undefined || values.number === undefined || values["head-sha"] === undefined || values.findings === undefined) {
        io.stderr(USAGE);
        return 2;
      }
      const raw = readJsonFile(values.findings, "--findings");
      if (!isRecord(raw) || !Array.isArray(raw.comments)) {
        throw new GitHubFeedbackError("--findings must be a JSON object with a comments array");
      }
      const author = await resolveAuthor(gh, values.author, values["author-from-token"] === true);
      const maxComments = values["max-comments"] !== undefined ? Number(values["max-comments"]) : undefined;
      if (maxComments !== undefined && (!Number.isInteger(maxComments) || maxComments < 1)) {
        log(`--max-comments must be a positive whole number, got ${values["max-comments"]}`);
        return 2;
      }
      const resolveKeyPrefixes = Array.isArray(raw.resolveKeyPrefixes)
        ? raw.resolveKeyPrefixes.filter((p): p is string => typeof p === "string" && p !== "")
        : undefined;
      const outcome = await syncInlineReview({
        gh,
        tool,
        repo: values.repo,
        number: Number(values.number),
        headSha: values["head-sha"],
        author,
        comments: raw.comments as InlineCommentInput[],
        ...(typeof raw.reviewBody === "string" ? { reviewBody: raw.reviewBody } : {}),
        ...(maxComments !== undefined ? { maxComments } : {}),
        resolveOutdated: values["no-resolve"] !== true && raw.resolveOutdated !== false,
        ...(resolveKeyPrefixes !== undefined ? { resolveKeyPrefixes } : {}),
        bestEffort: values["best-effort"] === true,
      });
      io.stdout(`${JSON.stringify(outcome)}\n`);
      return 0;
    }

    log(`unknown command ${sub}`);
    io.stderr(USAGE);
    return 2;
  } catch (err) {
    if (err instanceof Error && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS")) {
      log(err.message);
      io.stderr(USAGE);
      return 2;
    }
    log(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), createGhExec(), {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  });
}
