import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { main, type CliIo } from "../src/cli.ts";
import { analyzeDiff } from "../src/deterministic.ts";
import { parseUnifiedDiff } from "../src/diff.ts";
import { ArchiveLayoutError, assertTarMemberTypes, buildPackageDiff, decodeSections, IntegrityError, verifyIntegrity } from "../src/package-diff.ts";

function sri(bytes: Uint8Array, algorithm = "sha512"): string {
  return `${algorithm}-${createHash(algorithm).update(bytes).digest("base64")}`;
}

interface Packed {
  readonly path: string;
  readonly integrity: string;
}

/** Pack a `package/` directory with the system tar the way npm lays tarballs out. */
function packDir(dir: string, label: string, build: (root: string) => void, roots = ["package"]): Packed {
  const base = join(dir, label);
  mkdirSync(join(base, "package"), { recursive: true });
  build(join(base, "package"));
  const path = join(dir, `${label}.tgz`);
  expect(spawnSync("tar", ["-czf", path, "-C", base, ...roots]).status).toBe(0);
  return { path, integrity: sri(readFileSync(path)) };
}

function pkg(dir: string, label: string, version: string, files: Record<string, string | Uint8Array>, name = "pkg"): Packed {
  return packDir(dir, label, (root) => {
    writeFileSync(join(root, "package.json"), `${JSON.stringify({ name, version })}\n`);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), content);
    }
  });
}

function diffOf(before: Packed, after: Packed, overrides: Partial<Parameters<typeof buildPackageDiff>[0]> = {}): string {
  return buildPackageDiff({
    name: "pkg",
    fromTarball: before.path,
    toTarball: after.path,
    fromIntegrity: before.integrity,
    toIntegrity: after.integrity,
    fromVersion: "1.0.0",
    toVersion: "1.0.1",
    ...overrides,
  });
}

describe("verifyIntegrity", () => {
  test("checks the strongest algorithm in an SRI list", () => {
    const bytes = new TextEncoder().encode("hello");
    expect(verifyIntegrity(bytes, sri(bytes))).toBe(true);
    expect(verifyIntegrity(bytes, `${sri(bytes, "sha1")} ${sri(bytes)}`)).toBe(true);
    expect(verifyIntegrity(bytes, `${sri(bytes, "sha1")},${sri(bytes)}`)).toBe(true);
    expect(verifyIntegrity(bytes, `${sri(bytes, "sha1")} sha512-AAAA`)).toBe(false);
    expect(verifyIntegrity(bytes, "-")).toBe(false);
    expect(verifyIntegrity(bytes, "")).toBe(false);
  });
});

describe("buildPackageDiff", () => {
  test("diffs verified tarballs with byte-level binary detection", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-pkgdiff-"));
    // Two different invalid UTF-8 sequences decode to the same replacement character, which is
    // how a UTF-8 text comparison can miss a binary change.
    const before = pkg(dir, "old", "1.0.0", { "lib/x.node": new Uint8Array([0x00, 0xff]) }, "@scope/pkg");
    const after = pkg(dir, "new", "1.0.1", { "lib/x.node": new Uint8Array([0x00, 0xfe]) }, "@scope/pkg");
    const diff = diffOf(before, after, { name: "@scope/pkg" });
    expect(diff).toContain("diff --git a/node_modules/@scope/pkg/package.json b/node_modules/@scope/pkg/package.json");
    expect(diff).not.toContain("__jev_");
    const files = parseUnifiedDiff(diff, "package");
    expect(files.map((f) => [f.path, f.binary])).toEqual([
      ["node_modules/@scope/pkg/lib/x.node", true],
      ["node_modules/@scope/pkg/package.json", false],
    ]);
    expect(analyzeDiff(files).findings.map((f) => [f.rule, f.severity])).toEqual([["SC008", "deny"]]);
  });

  test("reduces non-UTF-8 text sections to binary records", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-pkgdiff-"));
    // No NUL byte, so git treats these as text, but both byte sequences decode to U+FFFD.
    const before = pkg(dir, "old", "1.0.0", { "lib/data.js": new Uint8Array([0x61, 0x3d, 0xff, 0x0a]) });
    const after = pkg(dir, "new", "1.0.1", { "lib/data.js": new Uint8Array([0x61, 0x3d, 0xfe, 0x0a]) });
    const files = parseUnifiedDiff(diffOf(before, after), "package");
    expect(files.find((f) => f.path === "node_modules/pkg/lib/data.js")?.binary).toBe(true);
    expect(decodeSections(new TextEncoder().encode("diff --git a/x b/x\n"))).toBe("diff --git a/x b/x\n");
  });

  test("rejects archives npm would lay out or install differently", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-pkgdiff-"));
    const good = pkg(dir, "good", "1.0.0", { "index.js": "a\n" });
    const writeManifest = (root: string) => writeFileSync(join(root, "package.json"), '{"name":"pkg","version":"1.0.1"}\n');
    const twoRoots = packDir(
      dir,
      "two",
      (root) => {
        writeManifest(root);
        mkdirSync(join(root, "..", "other"), { recursive: true });
        writeFileSync(join(root, "..", "other", "b.js"), "b");
      },
      ["package", "other"],
    );
    const symlinked = packDir(dir, "sym", (root) => {
      writeManifest(root);
      symlinkSync("/etc/passwd", join(root, "evil.js"));
    });
    const hardlinked = packDir(dir, "hard", (root) => {
      writeManifest(root);
      writeFileSync(join(root, "a.js"), "a");
      linkSync(join(root, "a.js"), join(root, "b.js"));
    });
    for (const bad of [twoRoots, symlinked, hardlinked]) {
      expect(() => diffOf(good, bad)).toThrow(ArchiveLayoutError);
    }
  });

  test("rejects pax size overrides before extraction", () => {
    const header = (name: string, type: string, size: number) => {
      const h = Buffer.alloc(512);
      h.write(name, 0, "utf8");
      h.write(size.toString(8).padStart(11, "0"), 124, "latin1");
      h.write(type, 156, "latin1");
      return h;
    };
    const record = "11 size=99\n";
    const tar = Buffer.concat([header("PaxHeader", "x", record.length), Buffer.from(record.padEnd(512, "\0")), Buffer.alloc(1024)]);
    expect(() => assertTarMemberTypes(tar)).toThrow(ArchiveLayoutError);
    expect(() => assertTarMemberTypes(Buffer.concat([header("a", "K", 0), Buffer.alloc(1024)]))).toThrow(ArchiveLayoutError);
  });

  test("rejects an archive whose package.json names a different package or version", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-pkgdiff-"));
    const before = pkg(dir, "old", "1.0.0", { "index.js": "a\n" });
    const wrongVersion = pkg(dir, "wv", "9.9.9", { "index.js": "b\n" });
    const wrongName = pkg(dir, "wn", "1.0.1", { "index.js": "b\n" }, "other");
    expect(() => diffOf(before, wrongVersion)).toThrow(ArchiveLayoutError);
    expect(() => diffOf(before, wrongName)).toThrow(ArchiveLayoutError);
  });

  test("refuses a tarball that does not match the lockfile integrity", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-pkgdiff-"));
    const before = pkg(dir, "old", "1.0.0", { "index.js": "a\n" });
    const after = pkg(dir, "new", "1.0.1", { "index.js": "b\n" });
    expect(() => diffOf(before, after, { toIntegrity: before.integrity })).toThrow(IntegrityError);
  });

  test("the CLI exits 3 on integrity failure, 1 on layout failure, and 0 on success", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-pkgdiff-"));
    const before = pkg(dir, "old", "1.0.0", { "index.js": "a\n" });
    const after = pkg(dir, "new", "1.0.1", { "index.js": "b\n" });
    const out: string[] = [];
    const io: CliIo = { stdout: (t) => out.push(t), stderr: () => {}, env: {}, stdin: () => "" };
    const base = [
      "package-diff",
      "--name",
      "pkg",
      "--from-tarball",
      before.path,
      "--to-tarball",
      after.path,
      `--from-integrity=${before.integrity}`,
      "--from-version=1.0.0",
    ];
    expect(await main([...base, "--to-integrity=-", "--to-version=1.0.1"], io)).toBe(3);
    expect(await main([...base, `--to-integrity=${after.integrity}`, "--to-version=2.0.0"], io)).toBe(1);
    expect(await main([...base, `--to-integrity=${after.integrity}`, "--to-version=1.0.1"], io)).toBe(0);
    expect(out.join("")).toContain("+b");
  });
});
