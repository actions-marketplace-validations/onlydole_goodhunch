import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildFixtureDiff } from "../scripts/build-fixtures.ts";
import { treeBlobSource, type BlobSource } from "../src/structure.ts";

/** Build a single-file unified diff from added and removed lines (one hunk, no context). */
export function fileDiff(path: string, removed: readonly string[], added: readonly string[], status: "modified" | "added" = "modified"): string {
  const header = [`diff --git a/${path} b/${path}`];
  if (status === "added") header.push("new file mode 100644");
  header.push(status === "added" ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`);
  const oldStart = removed.length === 0 ? 0 : 1;
  header.push(`@@ -${oldStart},${removed.length} +1,${added.length} @@`);
  return [...header, ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ""].join("\n");
}

/** Replace each `@@ AUTO @@` header with real line counts computed from the hunk body. */
export function autoHunks(text: string): string {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== "@@ AUTO @@") continue;
    let oldCount = 0;
    let newCount = 0;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (line.startsWith("@@") || line.startsWith("diff --git ") || (line.startsWith("--- ") && (lines[j + 1] ?? "").startsWith("+++ "))) break;
      if (j === lines.length - 1 && line === "") break;
      if (line.startsWith("-")) oldCount++;
      else if (line.startsWith("+")) newCount++;
      else {
        oldCount++;
        newCount++;
      }
    }
    lines[i] = `@@ -1,${oldCount} +1,${newCount} @@`;
  }
  return lines.join("\n");
}

/**
 * A real `git diff --full-index` for files given as whole before and after contents (null for a
 * missing side), plus a blob source over both trees, so tests exercise whole-file analysis.
 */
export function wholeFileChange(files: Readonly<Record<string, readonly [string | null, string | null]>>): { diff: string; blobs: BlobSource } {
  const dir = mkdtempSync(join(tmpdir(), "sc-whole-"));
  for (const [path, sides] of Object.entries(files)) {
    for (const [index, side] of (["before", "after"] as const).entries()) {
      const content = sides[index];
      const target = join(dir, side, path);
      mkdirSync(dirname(target), { recursive: true });
      if (typeof content === "string") writeFileSync(target, content);
    }
  }
  mkdirSync(join(dir, "before"), { recursive: true });
  mkdirSync(join(dir, "after"), { recursive: true });
  return { diff: buildFixtureDiff(dir), blobs: treeBlobSource(join(dir, "before"), join(dir, "after")) };
}
