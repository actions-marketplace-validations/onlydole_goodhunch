import { describe, expect, test } from "bun:test";
import type { JevRunner } from "@goodhunch/core";
import { triageReport } from "../src/triage.ts";
import { load } from "./helpers.ts";

describe("sec-triage fails closed when the runner rejects", () => {
  test("a rejected promise escalates to a person", async () => {
    const runner: JevRunner = { evaluate: () => Promise.reject(new Error("socket hang up")) };
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "live" });
    expect(result.decidedBy).toBe("fail-closed");
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.failure?.error).toBe("socket hang up");
  });
});
