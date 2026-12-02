import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JevRunner } from "@goodhunch/core";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { runDocsDrift } from "../src/pipeline.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { evaluateTextDrift } from "../src/text-drift.ts";
import { evaluateVisualDrift } from "../src/visual-drift.ts";
import { CASES } from "./helpers.ts";

const thresholds = { low: 0.3, high: 0.7 };
const rejecting: JevRunner = { evaluate: () => Promise.reject(new Error("socket hang up")) };

describe("docs-drift fails open when the runner rejects", () => {
  test("a text check logs the reason and clears", async () => {
    const fixture = loadFixtureCase(join(CASES, "beacon-port-default"));
    const candidate = analyzeDeterministic(fixture.diff, fixture.repo).candidates.find((c) => c.path === "README.md")!;
    const logs: string[] = [];
    const result = await evaluateTextDrift(
      { docPath: "README.md", docContent: fixture.repo.readText("README.md")!, factChecks: candidate.factChecks, signals: candidate.reasons },
      { runner: rejecting, thresholds, log: (m) => logs.push(m) },
    );
    expect(result.status).toBe("failed");
    expect(result.decision.band).toBe("clear");
    expect(result.decision.reason).toContain("failed open");
    expect(logs).toEqual(["text README.md: Jev check failed open (Jev runner threw (socket hang up))"]);
  });

  test("a screenshot check logs the reason and clears", async () => {
    const fixture = loadFixtureCase(join(CASES, "beacon-muted-contrast"));
    const imagePath = "docs/img/status.png";
    const logs: string[] = [];
    const result = await evaluateVisualDrift(
      { doc: "docs/dashboard.md", line: 1, imagePath, stored: fixture.repo.readBytes(imagePath)!, fresh: fixture.fresh!.readBytes(imagePath)! },
      { runner: rejecting, thresholds, log: (m) => logs.push(m) },
    );
    expect(result.status).toBe("failed");
    expect(result.decision.band).toBe("clear");
    expect(logs[0]).toContain("Jev check failed open (Jev runner threw (socket hang up))");
  });

  test("the whole pipeline finishes and records every failure in its log", async () => {
    const fixture = loadFixtureCase(join(CASES, "beacon-port-default"));
    const report = await runDocsDrift({ diff: fixture.diff, repo: fixture.repo, mode: "live", runner: rejecting, concurrency: 1 });
    expect(report.text.length).toBeGreaterThan(0);
    expect(report.text.every((t) => t.status === "failed" && t.decision.band === "clear")).toBe(true);
    expect(report.log.some((l) => l.includes("failed open (Jev runner threw (socket hang up))"))).toBe(true);
  });
});
