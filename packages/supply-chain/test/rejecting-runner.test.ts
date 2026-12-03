import { describe, expect, test } from "bun:test";
import type { JevRunner } from "@goodhunch/core";
import { runGate } from "../src/gate.ts";
import { fileDiff } from "./helpers.ts";

const BENIGN_ACTION = fileDiff(
  ".github/workflows/ci.yml",
  ["      - uses: actions/checkout@eef61447b9ff4aafe5dcd4e0bbf5d482be7e7871 # v4.2.1"],
  ["      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2"],
);

describe("the gate fails closed when the runner rejects", () => {
  test("a rejected promise sends the pull request to a person", async () => {
    const runner: JevRunner = { evaluate: () => Promise.reject(new Error("socket hang up")) };
    const report = await runGate({ diffs: [BENIGN_ACTION], runner, mode: "test", requireStructure: false });
    expect(report.jev.status).toBe("failed-closed");
    expect(report.jev.error).toBe("Jev runner threw (socket hang up)");
    expect(report.jev.band?.escalatedDueToFailure).toBe(true);
    expect(report.reasons).toContain("jev:failed-closed");
    expect(report.decision).toBe("human-review");
    expect(report.exitCode).toBe(1);
  });

  test("a runner that resolves to nothing also fails closed", async () => {
    const runner = { evaluate: () => Promise.resolve(undefined) } as unknown as JevRunner;
    const report = await runGate({ diffs: [BENIGN_ACTION], runner, mode: "test", requireStructure: false });
    expect(report.jev.status).toBe("failed-closed");
    expect(report.decision).toBe("human-review");
  });
});
