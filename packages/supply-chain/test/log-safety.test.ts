import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { logSafe, main, type CliIo } from "../src/cli.ts";
import { fileDiff } from "./helpers.ts";

function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: {}, stdin: () => "" }, out, err };
}

/** A gzipped tar whose only member has a crafted name and a type the walker refuses. */
function craftedTarball(dir: string, name: string): { path: string; integrity: string } {
  const header = Buffer.alloc(512);
  header.write(name, 0, "utf8");
  header.write("00000000000", 124, "latin1");
  header.write("K", 156, "latin1");
  const bytes = gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
  const path = join(dir, `${createHash("sha1").update(name).digest("hex")}.tgz`);
  writeFileSync(path, bytes);
  return { path, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

describe("error text can't start a workflow command", () => {
  test("logSafe escapes every control character", () => {
    expect(logSafe("a\n::error::x\r\u0085 b")).toBe("a\\u000a:\\u003aerror:\\u003ax\\u000d\\u0085\\u2028b");
    expect(logSafe("plain text")).toBe("plain text");
  });

  test("logSafe leaves no workflow command or legacy log command prefix", () => {
    expect(logSafe("x ::error title=a::b")).toBe("x :\\u003aerror title=a:\\u003ab");
    expect(logSafe(":::")).toBe(":\\u003a\\u003a");
    expect(logSafe("x ##[error]y")).toBe("x #\\u0023[error]y");
    expect(logSafe("###[")).toBe("##\\u0023[");
    for (const text of ["::warning::a", "a ##[group]b", "::::", "##[##[", ":\n:", "#\n#["]) {
      const safe = logSafe(text);
      expect(safe).not.toContain("::");
      expect(safe).not.toContain("##[");
    }
    expect(logSafe("a: b # c [d]")).toBe("a: b # c [d]");
  });

  test("a tarball member name with a newline stays on one stderr line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-logsafe-"));
    const bad = craftedTarball(dir, "x\n::error title=forged::owned");
    const good = craftedTarball(dir, "package/a.js");
    const { io, err } = capture();
    const code = await main(
      [
        "package-diff",
        "--name=pkg",
        "--from-version=1.0.0",
        "--to-version=1.0.1",
        `--from-tarball=${bad.path}`,
        `--to-tarball=${good.path}`,
        `--from-integrity=${bad.integrity}`,
        `--to-integrity=${good.integrity}`,
      ],
      io,
    );
    expect(code).toBe(1);
    const text = err.join("");
    expect(text.split("\n").filter((l) => l.startsWith("::"))).toEqual([]);
    expect(text).toContain("archive member x\\u000a:\\u003aerror title=forged:\\u003aowned has unsupported type");
  });

  test("--annotations-out writes the annotations to a file and leaves stdout without them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-annotations-"));
    const diff = join(dir, "pr.diff");
    writeFileSync(diff, fileDiff(".github/workflows/ci.yml", [], ["      - uses: actions/cache@v4"]));
    const annotations = join(dir, "annotations.txt");
    const { io, out } = capture();
    await main(["gate", "--diff", diff, "--json", join(dir, "report.json"), "--annotations-out", annotations], { ...io, env: { GITHUB_ACTIONS: "true" } });
    const lines = readFileSync(annotations, "utf8").trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^::(error|warning|notice) /);
    expect(out.join("").split("\n").some((l) => l.startsWith("::"))).toBe(false);
  });
});
