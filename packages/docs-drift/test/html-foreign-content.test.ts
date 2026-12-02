import { describe, expect, test } from "bun:test";
import { extractHtmlLinks, extractHtmlText, parseHtmlSections } from "../src/html.ts";

const targets = (html: string) => extractHtmlLinks(html).map((l) => l.target);
const headings = (html: string) => parseHtmlSections("docs/a.html", html).filter((s) => s.headingPath.length > 0).map((s) => s.heading);

describe("HTML integration points inside svg and math", () => {
  test("CDATA under an HTML element in foreignObject is a bogus comment", () => {
    expect(targets('<svg><foreignObject><section><![CDATA[><img src="chart.png">]]></section></foreignObject></svg>')).toEqual(["chart.png"]);
    expect(targets('<svg><desc><p><![CDATA[><img src="desc.png">]]></p></desc></svg>')).toEqual(["desc.png"]);
    expect(targets('<svg><title><span><![CDATA[><img src="title.png">]]></span></title></svg>')).toEqual(["title.png"]);
  });

  test("CDATA directly under a foreign element is still a CDATA section", () => {
    expect(targets('<svg><foreignObject><![CDATA[<img src="hidden.png">]]></foreignObject></svg>')).toEqual([]);
    expect(targets('<svg><foreignObject><svg><![CDATA[<img src="deep.png">]]></svg></foreignObject></svg>')).toEqual([]);
    expect(targets('<svg><foreignObject><p>x</p></foreignObject><![CDATA[<img src="back.png">]]></svg>')).toEqual([]);
  });

  test("annotation-xml is an integration point only with an HTML encoding", () => {
    expect(targets('<math><annotation-xml encoding="text/html"><section><![CDATA[><img src="m.png">]]></section></annotation-xml></math>')).toEqual(["m.png"]);
    expect(targets('<math><annotation-xml encoding="Application/XHTML+XML"><section><![CDATA[><img src="x.png">]]></section></annotation-xml></math>')).toEqual(["x.png"]);
    expect(targets('<math><annotation-xml><section><![CDATA[<img src="no.png">]]></section></annotation-xml></math>')).toEqual([]);
    expect(targets('<math><mi><section><![CDATA[><img src="mi.png">]]></section></mi></math>')).toEqual(["mi.png"]);
  });

  test("svg title holds HTML, not text-only content", () => {
    expect(targets('<svg><title><img src="t.png"></title></svg>')).toEqual(["t.png"]);
    expect(targets('<svg><title>Chart</svg><img src="after.png">')).toEqual(["after.png"]);
  });

  test("a breakout tag ends foreign content", () => {
    expect(targets('<svg><g><p><![CDATA[><img src="p.png">]]></p></g></svg>')).toEqual(["p.png"]);
    expect(targets('<math><font color="red"><![CDATA[><img src="f.png">]]></font></math>')).toEqual(["f.png"]);
    expect(targets('<math><font><![CDATA[<img src="nf.png">]]></font></math>')).toEqual([]);
  });
});

describe("foreign elements are ordinary elements", () => {
  test("plaintext inside svg or math doesn't turn the rest of the page into text", () => {
    const html = '<svg><plaintext>SVG text</plaintext></svg>\n<h2>Next</h2>\n<img src="after.png">';
    expect(headings(html)).toEqual(["Next"]);
    expect(extractHtmlText(html).split("\n")[1]).toBe("## Next");
    expect(targets(html)).toEqual(["after.png"]);
    expect(headings("<math><plaintext>x</plaintext></math>\n<h3>After</h3>")).toEqual(["After"]);
  });

  test("plaintext in HTML still ends the markup", () => {
    expect(headings("<plaintext><h2>Not a heading</h2>")).toEqual([]);
    expect(targets('<svg/><plaintext><img src="y.png">')).toEqual([]);
  });

  test("a slash at the end of an unquoted value doesn't self-close svg", () => {
    expect(targets('<svg width=10/><plaintext></plaintext><img src="z.png">')).toEqual(["z.png"]);
  });

  test("CDATA inside svg hides headings from the text", () => {
    expect(headings("<svg><![CDATA[\n<h2>Fake</h2>\n]]></svg>\n<h2>Real</h2>")).toEqual(["Real"]);
    expect(headings("<svg><foreignObject><h2>Inside</h2></foreignObject></svg>")).toEqual(["Inside"]);
  });

  test("svg style text is CSS whose references decode, and CDATA in it counts", () => {
    expect(targets("<svg><style>.a{background:url(a&period;png)}</style></svg>")).toEqual(["a.png"]);
    expect(targets("<svg><style><![CDATA[ .b{background:url(b.png)} ]]></style></svg>")).toEqual(["b.png"]);
    expect(targets("<style>.a{background:url(a&period;png)}</style>")).toEqual([]);
    expect(targets('<svg><style>.c{fill:red}</style><img src="out.png"></svg>')).toEqual(["out.png"]);
  });
});

describe("foreign content tracking stays linear", () => {
  const MB = 1_000_000;
  const fill = (prefix: string, unit: string, suffix = "") => prefix + unit.repeat(Math.floor((MB - prefix.length - suffix.length) / unit.length)) + suffix;
  const cases: [string, string][] = [
    ["unclosed HTML elements in foreignObject, then unmatched end tags", `<svg><foreignObject>${"<b>".repeat(MB / 8)}${"</x>".repeat(MB / 8)}`],
    ["nested svg openers", fill("", "<svg>")],
    ["nested foreignObject integration points", fill("", "<svg><foreignObject>")],
    ["nested annotation-xml integration points", fill("", '<math><annotation-xml encoding="text/html">')],
    ["closing svg tags with nothing open", fill("", "</svg>")],
    ["svg style text split by tags", fill("<svg><style>", "a{b:url(c.png)}<g>")],
    ["CDATA openers in svg", fill("<svg>", "<![CDATA[x]]>")],
  ];
  for (const [name, input] of cases) {
    test(name, () => {
      const started = performance.now();
      extractHtmlLinks(input);
      extractHtmlText(input);
      parseHtmlSections("docs/hostile.html", input);
      expect(performance.now() - started).toBeLessThan(1000);
    });
  }
});
