import { describe, expect, test } from "bun:test";
import { evaluateSafely, noul, runChunkAblation, type JevRunner } from "../src/index.ts";

const request = { state: "state", questions: { target: noul("Is it?", { true: "yes", false: "no" }) } };

describe("evaluateSafely turns a broken runner into a failed outcome", () => {
  test("a rejected promise becomes ok false with the reason", async () => {
    const runner: JevRunner = { evaluate: () => Promise.reject(new Error("socket hang up")) };
    const outcome = await evaluateSafely(runner, request);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe("Jev runner threw (socket hang up)");
      expect(outcome.status).toBeUndefined();
    }
  });

  test("a synchronous throw and a missing outcome fail the same way", async () => {
    const throwing: JevRunner = {
      evaluate: () => {
        throw new Error("sync");
      },
    };
    const empty = { evaluate: () => Promise.resolve(undefined) } as unknown as JevRunner;
    expect(await evaluateSafely(throwing, request)).toMatchObject({ ok: false, error: "Jev runner threw (sync)" });
    expect(await evaluateSafely(empty, request)).toMatchObject({ ok: false, error: "Jev runner returned no outcome" });
  });

  test("xray records a rejected ablation call as a chunk error", async () => {
    let calls = 0;
    const runner: JevRunner = {
      evaluate: async () => {
        calls += 1;
        if (calls > 1) throw new Error("rate limited");
        return {
          ok: true,
          result: { model: "m", answers: { target: { type: "noul", noul: 0.8 } }, usage: { input_tokens: 1, output_tokens: 0 } },
          meta: { model: "m", latencyMs: 0, inputTokens: 1, outputTokens: 0, estimatedCostUsd: 0, requestId: undefined },
        } as never;
      },
    };
    const result = await runChunkAblation({
      runner,
      chunks: [
        { id: "a", text: "a" },
        { id: "b", text: "b" },
      ],
      question: request.questions.target,
    });
    expect(result.attributions.map((a) => a.error)).toEqual(["Jev runner threw (rate limited)", "Jev runner threw (rate limited)"]);
  });
});
