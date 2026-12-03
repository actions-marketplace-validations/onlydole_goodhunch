import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { decodeHtmlEntities, extractHtmlLinks, extractHtmlText, htmlFloodReason, parseHtmlSections } from "../src/html.ts";
import { snapshotFromRecord } from "../src/repo.ts";

const MB = 1_000_000;

function fill(prefix: string, unit: string, suffix = ""): string {
  return prefix + unit.repeat(Math.floor((MB - prefix.length - suffix.length) / unit.length)) + suffix;
}

describe("HTML parsing stays linear on hostile input", () => {
  // Each of these used to rescan the rest of the document once per unclosed tag, or to backtrack
  // across the whole element body. One MB of any of them must parse well under a second.
  const cases: [string, string][] = [
    ["unclosed code tags", fill("<p>", "<code>x")],
    ["unclosed headings", fill("", "<h2>x")],
    ["unclosed pre tags", fill("", "<pre>x")],
    ["nested code with one close", fill("<p>", "<code>x", "</code>")],
    ["tag starts without a > inside pre", fill("<pre>", "<a", "</pre>")],
    ["comment starts without an end inside code", fill("<code>", "<!--x", "</code>")],
    ["backtick runs in one code span", fill("<code>", "`a ", "</code>")],
    ["unclosed textarea tags", fill("", "<textarea>x")],
    ["unterminated CDATA sections", fill("", "<![CDATA[<img src=a.png>")],
    ["unterminated CDATA sections in svg", fill("<svg>", "<![CDATA[<img src=a.png>")],
    ["unclosed CSS comments in a style block", fill("<style>", "a{background:url(x.png)} /*", "</style>")],
    ["unclosed CSS comments in a style attribute", fill('<div style="', "a:url(x.png) /*", '">')],
    ["url( openers with no close in a style block", fill("<style>", "url(", "</style>")],
    ["url( openers with no close in a style attribute", fill('<div style="', "url(", '">')],
    ["quoted url( values with no close", fill("<style>", 'url("a', "</style>")],
    ["entity-encoded attribute values", fill('<img srcset="', "a.png&#32;1x,&quot;", '">')],
  ];

  for (const [name, input] of cases) {
    test(name, () => {
      const started = performance.now();
      extractHtmlText(input);
      extractHtmlLinks(input);
      parseHtmlSections("docs/hostile.html", input);
      htmlFloodReason(input);
      expect(performance.now() - started).toBeLessThan(1000);
    });
  }
});

describe("HTML line numbers", () => {
  test("keeps each srcset URL on its own source line", () => {
    const html = ['<img src="a.png"', '  srcset="a-1x.png 1x,', '          b-2x.png 2x,', '          c-3x.png 3x">'].join("\n");
    const lines = Object.fromEntries(extractHtmlLinks(html).map((l) => [l.target, l.line]));
    expect(lines).toEqual({ "a.png": 1, "a-1x.png": 2, "b-2x.png": 3, "c-3x.png": 4 });
  });

  test("keeps each inline CSS url() on its own source line", () => {
    const html = ['<div style="', "  background: url(bg.png);", "  border-image: url(border.png) 30", '">x</div>'].join("\n");
    const lines = Object.fromEntries(extractHtmlLinks(html).map((l) => [l.target, l.line]));
    expect(lines).toEqual({ "bg.png": 2, "border.png": 3 });
  });

  test("a decoded newline entity never adds a source line", () => {
    const html = ["<p>first&#10;still first&#x0A;and&#13;again</p>", "<h2>Second</h2>", "<pre>a&#10;b</pre>"].join("\n");
    const text = extractHtmlText(html).split("\n");
    expect(text.length).toBe(3);
    expect(text[1]).toBe("## Second");
    expect(text[2]).toContain("a b");
    expect(parseHtmlSections("docs/x.html", html).find((s) => s.heading === "Second")?.startLine).toBe(2);
  });
});

describe("HTML tokenizer context", () => {
  test("a generator meta tag inside a comment or script doesn't mark the page generated", () => {
    expect(htmlFloodReason('<!-- <meta name="generator" content="Hugo"> -->\n<p>hand written</p>')).toBeNull();
    expect(htmlFloodReason("<script>const tag = '<meta name=\"generator\">';</script>\n<p>x</p>")).toBeNull();
    expect(htmlFloodReason('<head><meta content="Hugo 0.120" name=generator></head>')).toBe("generated");
    expect(htmlFloodReason('<head><meta name="Generator" content="Sphinx"></head>')).toBe("generated");
  });

  test("image markup inside CDATA, textarea, or title is text, not a link", () => {
    const html = [
      '<svg><![CDATA[<img src="cdata.png">]]></svg>',
      '<textarea><img src="textarea.png"></textarea>',
      '<title><a href="title.html">x</a></title>',
      '<img src="real.png">',
    ].join("\n");
    expect(extractHtmlLinks(html).map((l) => l.target)).toEqual(["real.png"]);
  });

  test("decodes URL entities exactly, without folding dashes to ASCII", () => {
    const html = '<a href="start&ndash;here.html">a</a>\n<img src="a&amp;b.png">\n<a href="x&nbsp;y.html">b</a>';
    expect(extractHtmlLinks(html).map((l) => l.target)).toEqual(["start–here.html", "a&b.png", "x y.html"]);
  });
});

describe("HTML character references", () => {
  test("an entity name that matches an Object property is left as text", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      expect(extractHtmlText(`<p>a &${name}; b</p>`)).toBe(`a &${name}; b`);
      expect(decodeHtmlEntities(`&${name};`)).toBe(`&${name};`);
      expect(decodeHtmlEntities(`&${name};`, "exact")).toBe(`&${name};`);
      expect(extractHtmlLinks(`<a href="x&${name};.html">x</a>`).map((l) => l.target)).toEqual([`x&${name};.html`]);
    }
  });
});

describe("HTML attribute values decode before they are tokenized", () => {
  test("an encoded quote inside an inline style url() still yields the image", () => {
    const links = extractHtmlLinks('<div style="background:url(&quot;missing.png&quot;)">x</div>');
    expect(links.map((l) => l.target)).toEqual(["missing.png"]);
  });

  test("an encoded space between a srcset URL and its descriptor splits them", () => {
    const html = '<img srcset="a.png&#32;1x,&#9;b.png&#x20;2x">';
    expect(extractHtmlLinks(html).map((l) => l.target)).toEqual(["a.png", "b.png"]);
  });

  test("a value decodes once, so an encoded ampersand stays an entity", () => {
    expect(extractHtmlLinks('<img src="a&amp;amp;b.png">').map((l) => l.target)).toEqual(["a&amp;b.png"]);
  });

  test("a decoded line break inside a srcset keeps each URL on its source line", () => {
    const html = ['<img srcset="a.png 1x,&#10;b.png 2x,', '  c.png 3x">'].join("\n");
    const lines = Object.fromEntries(extractHtmlLinks(html).map((l) => [l.target, l.line]));
    expect(lines).toEqual({ "a.png": 1, "b.png": 1, "c.png": 2 });
  });

  test("a style block is raw text, so its URLs are not entity decoded", () => {
    expect(extractHtmlLinks("<style>.a{background:url(a&amp;b.png)}</style>").map((l) => l.target)).toEqual(["a&amp;b.png"]);
  });

  test("a srcset with an encoded space gives no false missing image", () => {
    const html = '<img srcset="shot.png&#32;2x">\n';
    const repo = snapshotFromRecord({ "docs/index.html": html, "docs/shot.png": new Uint8Array([1]) });
    const diff = ["diff --git a/docs/index.html b/docs/index.html", "--- a/docs/index.html", "+++ b/docs/index.html", "@@ -1 +1 @@", "-<p>old</p>", `+${html.trimEnd()}`, ""].join("\n");
    expect(analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "missing-image")).toEqual([]);
  });
});

describe("CSS url() line numbers", () => {
  test("a url() value on the line after its opener keeps the value's line", () => {
    const html = ["<style>", ".hero { background: url(", '  "hero-new.png"); }', ".tile { background: url(", "  tile.png", "); }", "</style>"].join("\n");
    const lines = Object.fromEntries(extractHtmlLinks(html).map((l) => [l.target, l.line]));
    expect(lines).toEqual({ "hero-new.png": 3, "tile.png": 5 });
  });

  test("a PR that only renames the image on the value line gets a finding", () => {
    const html = ["<style>", ".hero { background: url(", '  "hero-gone.png"); }', "</style>", ""].join("\n");
    const repo = snapshotFromRecord({ "docs/index.html": html, "docs/hero.png": new Uint8Array([1]) });
    const diff = [
      "diff --git a/docs/index.html b/docs/index.html",
      "--- a/docs/index.html",
      "+++ b/docs/index.html",
      "@@ -3 +3 @@",
      '-  "hero.png"); }',
      '+  "hero-gone.png"); }',
      "",
    ].join("\n");
    const missing = analyzeDeterministic(diff, repo).findings.filter((f) => f.kind === "missing-image");
    expect(missing.map((f) => `${f.line}:${f.subject}`)).toEqual(["3:hero-gone.png"]);
  });

  test("a CSS comment or string can't hide or invent a url()", () => {
    const css = '<style>/* url(commented.png) */ .a{content:"url(string.png)"} .b{background:URL(real.png)} .c{background:myurl(fn.png)}</style>';
    expect(extractHtmlLinks(css).map((l) => l.target)).toEqual(["real.png"]);
    expect(extractHtmlLinks("<style>.a{background:url(before.png)} /* never closed url(after.png)</style>").map((l) => l.target)).toEqual([
      "before.png",
    ]);
  });
});

describe("HTML tokenizer states from the WHATWG spec", () => {
  test("CDATA outside svg and math is a bogus comment that ends at the first >", () => {
    const html = '<p><![CDATA[ a > b <img src="html.png"> ]]></p>\n<svg><![CDATA[ a > b <img src="svg.png"> ]]></svg>\n<p><![CDATA[ c > <img src="after-svg.png"> ]]></p>';
    expect(extractHtmlLinks(html).map((l) => l.target)).toEqual(["html.png", "after-svg.png"]);
  });

  test("an HTML breakout tag inside svg ends foreign content", () => {
    expect(extractHtmlLinks('<svg><p>x</p><![CDATA[ a > <img src="out.png"> ]]>').map((l) => l.target)).toEqual(["out.png"]);
    expect(extractHtmlLinks('<math><![CDATA[ a > <img src="in.png"> ]]></math>').map((l) => l.target)).toEqual([]);
  });

  test("everything after <plaintext> is text, so no tags are read there", () => {
    const html = '<img src="before.png">\n<plaintext><img src="text.png">\n<h2>Not a heading</h2>';
    expect(extractHtmlLinks(html).map((l) => l.target)).toEqual(["before.png"]);
    const text = extractHtmlText(html).split("\n");
    expect(text.length).toBe(3);
    expect(text[2]).toBe("<h2>Not a heading</h2>");
  });
});
