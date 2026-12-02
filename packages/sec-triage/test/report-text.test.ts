import { describe, expect, test } from "bun:test";
import { parseReport } from "../src/deterministic.ts";
import { claimFor, impactStatement, isMetadataLine } from "../src/triage.ts";

const needles = { symbols: ["readFrame", "readFrame()"], files: ["src/net.ts"] };
const PROSE = "The `readFrame()` function in src/net.ts copies the peer's length field into a fixed buffer.";

describe("location metadata values have to look like locations", () => {
  test("a verb phrase after a location key is a claim", () => {
    expect(isMetadataLine("**Endpoint:** may return private records")).toBe(false);
    expect(isMetadataLine("Endpoint: may return private records")).toBe(false);
    expect(isMetadataLine("**Path:** lets anyone read the config")).toBe(false);
  });

  test("paths, URLs, routes, identifiers, and line ranges stay metadata", () => {
    expect(isMetadataLine("**Endpoint:** `GET /api/records`")).toBe(true);
    expect(isMetadataLine("**Endpoint:** GET /api/records")).toBe(true);
    expect(isMetadataLine("Endpoint: /api/records")).toBe(true);
    expect(isMetadataLine("**URL:** https://example.invalid/api")).toBe(true);
    expect(isMetadataLine("**Function:** parseHeader()")).toBe(true);
    expect(isMetadataLine("**Function:** parseHeader")).toBe(true);
    expect(isMetadataLine("**Lines:** 12-40")).toBe(true);
    expect(isMetadataLine("**File:** lib/url.c")).toBe(true);
    // Other keys keep their short-value rule.
    expect(isMetadataLine("- **Severity**: High")).toBe(true);
  });

  test("the claim after an endpoint key can be a window's claim", () => {
    const claim = "**Endpoint:** may return private records from `readFrame()` in src/net.ts";
    expect(claimFor(claim, needles, "fallback")).toBe(claim);
  });
});

describe("adjacent structured log lines stand alone", () => {
  test("prose after two structured log lines isn't merged into them", () => {
    const prose = ["level=error msg=overflow len=4096", "level=error msg=crash pid=12 sig=11", PROSE].join("\n");
    expect(claimFor(prose, needles, "fallback")).toBe(PROSE);
  });

  test("prose before a structured log line isn't merged into it", () => {
    const prose = [PROSE, "ts=2024-05-01T10:00:00Z level=error fn=readFrame file=src/net.ts len=4096"].join("\n");
    expect(claimFor(prose, needles, "fallback")).toBe(PROSE);
  });

  test("a sentence with only two key=value pairs is still prose", () => {
    const sentence = "The `readFrame()` function in src/net.ts reads len=4096 when mode=raw is set.";
    expect(claimFor(sentence, needles, "fallback")).toBe(sentence);
  });
});

describe("a disclaimer joined by and to a harm keeps the harm", () => {
  const harmsOf = (impact: string) =>
    impactStatement(parseReport(["# Leak", "", "The `listRecords()` handler filters by label.", "", "## Impact", "", impact].join("\n"), { id: "probe" })).harms;

  test("the positive clause after and survives", () => {
    expect(harmsOf("This is not an availability issue and allows reading private keys.")).toEqual(["allows reading private keys"]);
    expect(harmsOf("This issue does not affect the data plane, and exposes every tenant's API tokens.")).toEqual(["exposes every tenant's API tokens"]);
  });

  test("a clause that keeps denying after and stays a disclaimer", () => {
    // With no harm stated, the report title stands in, as it does for any lone disclaimer.
    expect(harmsOf("This is not an authentication bypass.")).toEqual(["Leak"]);
    expect(harmsOf("This is not an availability issue and cannot be exploited remotely.")).toEqual(["Leak"]);
    expect(harmsOf("This does not leak data and has no security impact on single-tenant installs.")).toEqual(["Leak"]);
    expect(harmsOf("There is no security impact and no practical risk.")).toEqual(["Leak"]);
  });
});
