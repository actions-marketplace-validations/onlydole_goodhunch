import { describe, expect, test } from "bun:test";
import { extractHtmlLinks, extractHtmlText, htmlFloodReason, parseHtmlSections } from "../src/html.ts";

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
