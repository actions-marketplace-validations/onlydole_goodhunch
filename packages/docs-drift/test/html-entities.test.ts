import { describe, expect, test } from "bun:test";
import { NAMED_CHARACTER_REFERENCES } from "../src/html-entities.ts";
import { decodeHtmlEntities, extractHtmlLinks, extractHtmlText } from "../src/html.ts";

const targets = (html: string) => extractHtmlLinks(html).map((l) => l.target);

describe("HTML character references follow the WHATWG named reference table", () => {
  test("the vendored table is the whole WHATWG list", () => {
    const names = [...NAMED_CHARACTER_REFERENCES.keys()];
    expect(names.length).toBe(2231);
    expect(names.filter((n) => !n.endsWith(";")).length).toBe(106);
    for (const name of names) expect(decodeHtmlEntities(`&${name}`, "exact")).toBe(NAMED_CHARACTER_REFERENCES.get(name)!);
  });

  test("named references outside the old short list decode in URLs", () => {
    expect(targets('<div style="background:url(chart&period;png)"></div>')).toEqual(["chart.png"]);
    expect(targets('<img src="img&sol;a&lowbar;b&period;png">')).toEqual(["img/a_b.png"]);
    expect(targets('<a href="guide&period;md&num;intro">x</a>')).toEqual(["guide.md#intro"]);
    expect(targets('<img srcset="a&period;png 1x&comma; b&period;png 2x">')).toEqual(["a.png", "b.png"]);
  });

  test("long and multi-character names decode", () => {
    expect(decodeHtmlEntities("&CounterClockwiseContourIntegral;", "exact")).toBe("∳");
    expect(decodeHtmlEntities("&NotEqualTilde;", "exact")).toBe("≂̸");
    expect(decodeHtmlEntities("&fjlig;", "exact")).toBe("fj");
  });

  test("names are case-sensitive and only real names decode", () => {
    expect(decodeHtmlEntities("&Period;&PERIOD;&period", "exact")).toBe("&Period;&PERIOD;&period");
    expect(decodeHtmlEntities("&COPY;&Copy;", "exact")).toBe("©&Copy;");
  });

  test("a legacy name without a semicolon decodes in text, even before a letter", () => {
    expect(decodeHtmlEntities("AT&ampT &notit; &notin; &copy 2026 &nbspx")).toBe("AT&T ¬it; ∉ (c) 2026  x");
    expect(extractHtmlText("<p>a &lt b &gt c</p>")).toBe("a < b > c");
  });

  test("a legacy name without a semicolon stays literal in an attribute before = or an alphanumeric", () => {
    expect(targets('<a href="?a=1&copy=2">x</a>')).toEqual(["?a=1&copy=2"]);
    expect(targets('<a href="?x&copyright">x</a>')).toEqual(["?x&copyright"]);
    expect(targets('<a href="?x&ampy=1">x</a>')).toEqual(["?x&ampy=1"]);
    expect(targets('<a href="?x&amp">x</a>')).toEqual(["?x&"]);
    expect(targets('<a href="?x&amp-y&amp;z">x</a>')).toEqual(["?x&-y&z"]);
  });

  test("numeric references follow the spec, with or without a semicolon", () => {
    expect(decodeHtmlEntities("a&#46png&#x2F_b&#x2Fb", "exact")).toBe("a.png/_b\u02fb");
    expect(decodeHtmlEntities("&#0;&#xD800;&#x110000;&#99999999999999999999;", "exact")).toBe("�".repeat(4));
    expect(decodeHtmlEntities("&#x80;&#x9F;&#x81;", "exact")).toBe("€Ÿ\u0081");
    expect(decodeHtmlEntities("&#;&#x;&#xg;", "exact")).toBe("&#;&#x;&#xg;");
  });

  test("a hostile run of references stays linear", () => {
    for (const input of ["&".repeat(1_000_000), `&${"a".repeat(1_000_000)}`, "&amp".repeat(250_000), `&#${"9".repeat(1_000_000)}`]) {
      const started = performance.now();
      decodeHtmlEntities(input);
      decodeHtmlEntities(input, "exact");
      extractHtmlLinks(`<img src="${input}">`);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});
