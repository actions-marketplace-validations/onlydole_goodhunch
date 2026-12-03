import { describe, expect, test } from "bun:test";
import { extractHtmlLinks, parseHtmlSections } from "../src/html.ts";
import {
  codeText,
  extractLinks,
  findMentions,
  matchDocGlob,
  parseDocSections,
  parseSrcset,
  splitSections,
  targetCandidatePaths,
  windowSectionText,
} from "../src/markdown.ts";

/** Hostile input size. HOSTILE_BYTES overrides it, so a smaller run can show the old code's growth. */
const SIZE = Number(process.env.HOSTILE_BYTES ?? 1_000_000);

function fill(prefix: string, unit: string, suffix = ""): string {
  return prefix + unit.repeat(Math.max(1, Math.floor((SIZE - prefix.length - suffix.length) / unit.length))) + suffix;
}

/** Backtick runs of length 1, 2, 3, and so on, none of which has a closing run of the same length. */
function risingBacktickRuns(): string {
  let out = "";
  for (let n = 1; out.length < SIZE; n++) out += `${"`".repeat(n)} `;
  return out;
}

function timed(run: () => unknown): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe("Markdown and HTML doc parsing stay linear on hostile input", () => {
  // Each case used to backtrack or rescan once per opener, comma, or character, which grows with
  // the square of the input or worse. One MB of any of them must finish well under a second.
  const cases: [string, () => unknown][] = [
    ["srcset with internal commas and a trailing comma", () => parseSrcset(fill("a", ",", "b,"))],
    ["srcset commas inside an img tag", () => extractLinks(fill('<img srcset="a', ",", 'b,">'))],
    ["srcset commas in an HTML doc", () => extractHtmlLinks(fill('<img srcset="a', ",", 'b,">'))],
    ["unmatched [ characters", () => extractLinks(fill("", "["))],
    ["unmatched ![ openers", () => extractLinks(fill("", "!["))],
    ["[ openers that share one ] and an unclosed target", () => extractLinks(`${"[".repeat(SIZE / 2)}](${"a".repeat(SIZE / 2)}`)],
    ["link texts with unclosed targets", () => extractLinks(fill("", "[](a"))],
    ["link texts with unclosed angle targets", () => extractLinks(fill("", "[](<a"))],
    ["link texts with unclosed titles", () => extractLinks(fill("", '[](a "t'))],
    ["escaped brackets", () => extractLinks(fill("[", "\\]"))],
    ["repeated <img openers", () => extractLinks(fill("", "<img "))],
    ["repeated <img openers with no >", () => extractLinks(fill("", "<img x"))],
    ["repeated <source openers", () => extractLinks(fill("", "<source "))],
    ["repeated <a openers", () => extractLinks(fill("", "<a "))],
    ["unclosed srcset values", () => extractLinks(fill("", '<img srcset="a '))],
    ["unclosed href values", () => extractLinks(fill("", '<a href="a '))],
    ["rising backtick runs", () => extractLinks(risingBacktickRuns())],
    ["rising backtick runs in code text", () => codeText(risingBacktickRuns())],
    ["one long backtick run with no close", () => codeText(fill("", "`", "x"))],
    ["one long backtick run with a mention", () => findMentions(fill("", "`", "x needle"), "needle")],
    ["a heading with a long run of closing hashes", () => parseDocSections("docs/a.md", fill("# a", "#", "x"))],
    ["a heading with a long run of closing hashes, split", () => splitSections("docs/a.md", fill("# a", "#", "x"))],
    ["a heading with a long run of spaces", () => parseDocSections("docs/a.md", fill("# a", " ", "x"))],
    ["an HTML heading with a long run of no-break spaces", () => parseHtmlSections("docs/a.html", fill("# a", " ", "x"))],
    ["a doc glob with many stars", () => matchDocGlob(fill("", "a"), "**a**a**a**a**a**a**b")],
    ["a doc glob with many single stars", () => matchDocGlob(fill("", "a"), "*a*a*a*a*a*a*b")],
    ["a target with a long run of slashes", () => targetCandidatePaths(fill("a", "/", "b"), false, false)],
    [
      "a long section with a mention on every line",
      () => {
        const text = fill("# Heading\n", "x\n");
        const lines = text.split("\n").length;
        windowSectionText(
          { id: "d#h", heading: "Heading", headingPath: ["Heading"], startLine: 1, endLine: lines, text },
          Array.from({ length: lines }, (_, i) => i + 1),
        );
      },
    ],
  ];

  for (const [name, run] of cases) {
    test(name, () => {
      expect(timed(run)).toBeLessThan(500);
    });
  }
});

describe("the forward scans keep the old results", () => {
  test("srcset trims every trailing comma from a URL", () => {
    expect(parseSrcset("a.png,,, b.png 2x,c.png")).toEqual(["a.png", "b.png", "c.png"]);
    expect(parseSrcset("a,,,b,,")).toEqual(["a,,,b"]);
  });

  test("inline links and images", () => {
    const links = extractLinks(
      [
        "See [guide](docs/guide.md) and ![shot](img/a.png \"Shot\") and [x](<a b.md>).",
        "[a [b] c](nested.md) ![i](img/b.png 'q' ) [esc\\]aped](e.md) [t](t.md \"open",
        "![x](y)[z](w)",
      ].join("\n"),
    );
    expect(links.map((l) => [l.target, l.line, l.isImage])).toEqual([
      ["docs/guide.md", 1, false],
      ["img/a.png", 1, true],
      ["a b.md", 1, false],
      ["img/b.png", 2, true],
      ["e.md", 2, false],
      ["y", 3, true],
      ["w", 3, false],
    ]);
  });

  test("HTML attributes in Markdown take the first matching attribute before the tag ends", () => {
    const links = extractLinks(
      [
        '<img alt="x" src="a.png"> <IMG SRC = \'b.png\'> <img data-src="no.png">',
        '<source srcset="c.png 1x, d.png 2x"> <img srcset="e.png" src="f.png">',
        '<a href="g.md">g</a> <a class="x"> <a href="h.md">',
        "<img> src='late.png' <imgx src=\"no.png\">",
      ].join("\n"),
    );
    expect(links.map((l) => [l.target, l.line, l.isImage])).toEqual([
      ["a.png", 1, true],
      ["b.png", 1, true],
      ["c.png", 2, true],
      ["d.png", 2, true],
      ["e.png", 2, true],
      ["f.png", 2, true],
      ["g.md", 3, false],
      ["h.md", 3, false],
    ]);
  });

  test("headings keep their titles and levels", () => {
    const sections = parseDocSections("docs/a.md", ["# One #", "text", "   ## Two ##  ", "text", "####### seven", "#  ", "x", "#nospace"].join("\n"));
    expect(sections.map((s) => s.heading)).toEqual(["One", "Two", ""]);
    expect(sections.map((s) => s.headingPath)).toEqual([["One"], ["One", "Two"], [""]]);
    expect(splitSections("docs/a.md", "# A\nx\n## B #\ny").map((c) => c.id)).toEqual(["docs/a.md#a", "docs/a.md#b"]);
  });

  test("inline code spans pair backtick runs of the same length", () => {
    expect(codeText("a `b` c ``d`e`` f ``` g")).toBe("b\nd`e");
    expect(findMentions("run `--flag` now", "--flag")[0]!.inCode).toBe(true);
    expect(findMentions("run --flag now `x`", "--flag")[0]!.inCode).toBe(false);
  });

  test("doc globs", () => {
    expect(matchDocGlob("site/a/b/page.html", "site/**/*.html")).toBe(true);
    expect(matchDocGlob("site/page.html", "site/**/*.html")).toBe(true);
    expect(matchDocGlob("site/page.htm", "site/**/*.html")).toBe(false);
    expect(matchDocGlob("Docs/Guide.MD", "docs/*.md")).toBe(true);
    expect(matchDocGlob("docs/a/guide.md", "docs/*.md")).toBe(false);
    expect(matchDocGlob("docs/a.md", "docs/?.md")).toBe(true);
    expect(matchDocGlob("x/y/z", "**")).toBe(true);
    expect(matchDocGlob("a/b", "a**b")).toBe(true);
    expect(matchDocGlob("./docs/a.md", "docs/a.md")).toBe(true);
    expect(matchDocGlob("docs/a.md", "  ")).toBe(false);
  });

  test("doc globs fold case the way the old /i regex did, with no Unicode folding", () => {
    expect(matchDocGlob("site/guide.md", "site/guide.md")).toBe(true);
    expect(matchDocGlob("SITE/GUIDE.MD", "site/guide.md")).toBe(true);
    // Dotless ı, dotted İ, and the Kelvin sign fold to ASCII under Unicode rules, but not under the
    // non-Unicode /i regex the glob matcher used before.
    expect(matchDocGlob("site/gu\u0131de.md", "site/guide.md")).toBe(false);
    expect(matchDocGlob("site/guide.md", "site/gu\u0131de.md")).toBe(false);
    expect(matchDocGlob("site/gu\u0130de.md", "site/guide.md")).toBe(false);
    expect(matchDocGlob("site/gu\u0130de.md", "site/guIde.md")).toBe(false);
    expect(matchDocGlob("\u212a.md", "k.md")).toBe(false);
    expect(matchDocGlob("k.md", "\u212a.md")).toBe(false);
    expect(matchDocGlob("\u212a.md", "\u212a.md")).toBe(true);
    // Every UTF-16 code unit against letters with special case mappings, with the old regex as the oracle.
    for (const p of ["i", "I", "k", "K", "s", "S", "\u0131", "\u0130", "\u212a", "\u017f", "\u00df", "\u00b5", "\u039c", "\u01c5", "\u1e9e"]) {
      const old = new RegExp(`^${p}$`, "i");
      for (let c = 0; c < 0x10000; c++) {
        const ch = String.fromCharCode(c);
        if (ch === "/" || ch === "*" || ch === "?" || ch === "." || ch === " ") continue;
        if (matchDocGlob(ch, p) !== old.test(ch)) throw new Error(`U+${c.toString(16)} against ${JSON.stringify(p)} differs from the old matcher`);
      }
    }
  });

  test("a windowed section keeps the same lines", () => {
    const lines = ["# Heading", ...Array.from({ length: 400 }, (_, i) => `line ${i} ${"x".repeat(i % 37)}`)];
    const section = { id: "d#h", heading: "Heading", headingPath: ["Heading"], startLine: 10, endLine: 410, text: lines.join("\n") };
    const out = windowSectionText(section, [50, 200, 201, 380], 1200);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(1200);
    expect(out.text).toMatchSnapshot();
  });
});
