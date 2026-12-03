import { describe, expect, test } from "bun:test";
import {
  alert,
  blobUrl,
  code,
  details,
  escapeHtml,
  fileRef,
  fitMarkdown,
  footer,
  htmlCode,
  img,
  link,
  marker,
  markerPrefix,
  neutralizeLog,
  runUrl,
  safeUrl,
  series,
  table,
  tcode,
  text,
  usd,
} from "../src/index.ts";

const ZWSP = "​";

describe("gfm escaping", () => {
  test("code spans pick a fence longer than any backtick run and fold line breaks", () => {
    expect(code("plain")).toBe("`plain`");
    expect(code("a `tick` b")).toBe("`` a `tick` b ``");
    expect(code("x\ny\r\nz")).toBe("`x y z`");
    expect(code("")).toBe("(empty)");
  });

  test("table code spans escape pipes, which split cells even inside code", () => {
    expect(tcode("a || b")).toBe("`a \\|\\| b`");
    expect(code("a || b")).toBe("`a || b`");
  });

  test("text escapes Markdown, HTML, mentions, issue refs, commit SHAs, and autolinks", () => {
    const out = text("@octocat closes #12 and GH-9 <script>x</script> see https://evil.example *b* [l](u) a|b fcf34a342a39");
    expect(out).not.toContain("@octocat");
    expect(out).toContain(`@${ZWSP}octocat`);
    expect(out).toContain(`\\#${ZWSP}12`);
    expect(out).toContain(`GH\\-${ZWSP}9`);
    expect(out).toContain("&lt;script&gt;");
    expect(out).not.toContain("<script>");
    expect(out).toContain(`https:${ZWSP}//`);
    expect(out).toContain("\\*b\\*");
    expect(out).toContain("\\[l\\]\\(u\\)");
    expect(out).toContain("a\\|b");
    expect(out).toContain(`fcf34a${ZWSP}342a39`);
    expect(text("it's")).toBe("it&#39;s");
  });

  test("text leaves plain words that only look like hex alone", () => {
    expect(text("defaced cafe")).toBe("defaced cafe");
  });

  test("html helpers escape attribute and element text", () => {
    expect(escapeHtml(`"<a href='x'>&`)).toBe("&quot;&lt;a href=&#39;x&#39;&gt;&amp;");
    expect(htmlCode("<b>@x</b>")).toBe("<code>&lt;b&gt;@x&lt;/b&gt;</code>");
  });

  test("neutralizeLog breaks :: and ##[ wherever they sit, and keeps line breaks", () => {
    const out = neutralizeLog("a ::error::x\n##[group]y\nok");
    expect(out).not.toContain("::");
    expect(out).not.toContain("##[");
    expect(out.split("\n")).toHaveLength(3);
  });
});

describe("gfm links and images", () => {
  test("safeUrl accepts https only and escapes link-ending characters", () => {
    expect(safeUrl("data:image/png;base64,AAAA")).toBeNull();
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("http://github.com/x")).toBeNull();
    expect(safeUrl("https://user:pw@github.com/x")).toBeNull();
    expect(safeUrl("https://github.com/a (b)")).toBe("https://github.com/a%20%28b%29");
    expect(safeUrl("https://evil.example/x", { githubOnly: true })).toBeNull();
    expect(safeUrl("https://raw.githubusercontent.com/o/r/sha/p.png", { githubOnly: true })).not.toBeNull();
  });

  test("img never emits a data URI", () => {
    expect(img("data:image/png;base64,AAAA", "x")).toBeNull();
    expect(img("https://raw.githubusercontent.com/o/r/abc/a.png", `a "quoted" alt`, 420)).toBe(
      `<img src="https://raw.githubusercontent.com/o/r/abc/a.png" alt="a &quot;quoted&quot; alt" width="420">`,
    );
  });

  test("blob links encode each path segment and reject traversal", () => {
    const ctx = { repo: "onlydole/goodhunch", headSha: "fcf34a342a3918c0f425df6875466f3b6b345e15" };
    expect(blobUrl(ctx, "docs/a b#c.md", 7)).toBe(
      "https://github.com/onlydole/goodhunch/blob/fcf34a342a3918c0f425df6875466f3b6b345e15/docs/a%20b%23c.md#L7",
    );
    expect(blobUrl(ctx, "src/x.ts", 91, 150)).toEndWith("src/x.ts#L91-L150");
    expect(blobUrl(ctx, "../etc/passwd")).toBeNull();
    expect(blobUrl({ repo: "bad repo", headSha: ctx.headSha }, "a")).toBeNull();
    expect(blobUrl({ repo: "o/r", headSha: "main" }, "a")).toBeNull();
    expect(fileRef(ctx, "docs/ui.md", 7)).toBe(
      "[`docs/ui.md:7`](https://github.com/onlydole/goodhunch/blob/fcf34a342a3918c0f425df6875466f3b6b345e15/docs/ui.md#L7)",
    );
    expect(fileRef({}, "docs/ui.md", 7)).toBe("`docs/ui.md:7`");
    expect(runUrl({ repo: "o/r", runId: "123" }, "#artifacts")).toBe("https://github.com/o/r/actions/runs/123#artifacts");
    expect(runUrl({ repo: "o/r", runId: "12; rm" })).toBeNull();
  });

  test("link keeps the label and drops an unsafe URL", () => {
    expect(link("`x`", "javascript:1")).toBe("`x`");
    expect(link("`x`", null)).toBe("`x`");
  });
});

describe("gfm blocks", () => {
  test("alert, table, details, and footer have the GitHub shapes", () => {
    expect(alert("WARNING", ["**1 flagged**", "", "more"])).toBe("> [!WARNING]\n> **1 flagged**\n>\n> more");
    expect(table(["A", "B"], [["1", "2"]], ["left", "right"])).toBe("| A | B |\n| --- | ---: |\n| 1 | 2 |");
    expect(details("<b>s</b>", ["body"], true)).toBe("<details open>\n<summary><b>s</b></summary>\n\nbody\n\n</details>");
    expect(footer(["a", "", "b"])).toBe("---\n\n<sub>a · b</sub>");
  });

  test("marker keeps safe fields and drops anything that could close the comment", () => {
    expect(marker("supply-chain", { pr: "o/r#12", head: "abc123", bad: "x -->y", gone: null })).toBe(
      "<!-- goodhunch:supply-chain:v1 pr=o/r#12 head=abc123 -->",
    );
    expect(marker("docs-drift", { pr: "o/r#3" }).startsWith(markerPrefix("docs-drift", "o/r", 3))).toBe(true);
  });

  test("fitMarkdown cuts at a line, closes open fences and details, and is deterministic", () => {
    const body = ["# t", "<details>", "<summary>s</summary>", "", "```js", ...Array.from({ length: 4000 }, (_, i) => `line ${i}`), "```", "</details>"].join("\n");
    const a = fitMarkdown(body, 5_000, "Truncated. See the [report](https://github.com/o/r/actions/runs/1#artifacts).");
    const b = fitMarkdown(body, 5_000, "Truncated. See the [report](https://github.com/o/r/actions/runs/1#artifacts).");
    expect(a).toBe(b);
    expect(a.length).toBeLessThanOrEqual(5_000);
    expect((a.match(/```/g) ?? []).length % 2).toBe(0);
    expect(a).toContain("</details>");
    expect(a.trimEnd()).toEndWith("#artifacts).");
    expect(fitMarkdown("short", 5_000, "note")).toBe("short");
  });

  test("number and list helpers", () => {
    expect(usd(0)).toBe("$0.00");
    expect(usd(0.00235)).toBe("$0.00235");
    expect(usd(0.000239)).toBe("$0.000239");
    expect(usd(1.5)).toBe("$1.50");
    expect(series(["a", "b", "c"])).toBe("a, b, and c");
  });
});

describe("fitMarkdown with many open blocks", () => {
  test("keeps the note when closing thousands of open details", () => {
    const body = "<details>\n\n```\nx\n".repeat(20_000);
    const out = fitMarkdown(body, 65_535, "Summary truncated. See the [JSON report](https://github.com/o/r/actions/runs/1#artifacts).");
    expect(out.length).toBeLessThanOrEqual(65_535);
    expect(out.trimEnd()).toEndWith("#artifacts).");
    // Half of those details tags sit inside a code fence, so only the other half need closing.
    const plain = fitMarkdown("<details>\n\nx\n".repeat(20_000), 65_535, "note");
    expect(plain.length).toBeLessThanOrEqual(65_535);
    expect((plain.match(/<details>/g) ?? []).length).toBe((plain.match(/<\/details>/g) ?? []).length);
    expect(plain.trimEnd()).toEndWith("note");
  });
});
