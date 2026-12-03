#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { escapeLogData, neutralizeLog } from "./gfm.ts";
import { createGhExec, StickyCommentError, upsertStickyComment, type GhExec, type StickyAttachment, type StickyTool } from "./sticky-comment.ts";

const USAGE = `goodhunch sticky comment

Usage
  comment-cli --tool <docs-drift|supply-chain> --repo <owner/name> --number <n> --body-file <file>
              [--author <login> | --author-from-token] [--attach <file#alt>]...

Creates the tool's one comment on the pull request, or edits the one it made before. It finds that
comment by its hidden marker and its author, and never touches any other comment. sec-triage is
refused, because it never posts a public comment.

  --author <login>       login the comment belongs to (default github-actions[bot])
  --author-from-token    read the login from the token with gh api user, for a user token
  --attach <file#alt>    upload a file with gh pr comment --attach, repeatable
`;

const TOOLS: readonly StickyTool[] = ["docs-drift", "supply-chain"];

export async function main(argv: readonly string[], gh: GhExec, io: { stdout: (t: string) => void; stderr: (t: string) => void }): Promise<number> {
  const log = (message: string) => io.stderr(`goodhunch comment: ${neutralizeLog(escapeLogData(message))}\n`);
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        tool: { type: "string" },
        repo: { type: "string" },
        number: { type: "string" },
        "body-file": { type: "string" },
        author: { type: "string" },
        "author-from-token": { type: "boolean" },
        attach: { type: "string", multiple: true },
      },
    }));
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    io.stderr(USAGE);
    return 2;
  }
  const tool = values.tool as StickyTool | undefined;
  if (tool === undefined || !TOOLS.includes(tool)) {
    log(`--tool must be ${TOOLS.join(" or ")}. sec-triage never posts a public comment.`);
    return 2;
  }
  if (values.repo === undefined || values.number === undefined || values["body-file"] === undefined) {
    io.stderr(USAGE);
    return 2;
  }
  if (values.author !== undefined && values["author-from-token"] === true) {
    log("pick one of --author and --author-from-token");
    return 2;
  }
  try {
    let author = values.author ?? "github-actions[bot]";
    if (values["author-from-token"] === true) {
      const who = await gh(["api", "user", "--jq", ".login"]);
      if (who.code !== 0) throw new StickyCommentError("gh api user failed, so the token's login is unknown");
      author = who.stdout.trim();
    }
    const attachments: StickyAttachment[] = (values.attach ?? []).map((a) => {
      const hash = a.indexOf("#");
      return hash < 0 ? { path: a, alt: a } : { path: a.slice(0, hash), alt: a.slice(hash + 1) };
    });
    const outcome = await upsertStickyComment({
      gh,
      tool,
      repo: values.repo,
      number: Number(values.number),
      body: readFileSync(values["body-file"], "utf8"),
      author,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    io.stdout(`${JSON.stringify(outcome)}\n`);
    return 0;
  } catch (err) {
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
