import type { NoulQuestion } from "@typesafe-ai/sdk";
import { evaluateSafely, type JevRunner, type JevRunnerOptions } from "./client.ts";

export interface NamedChunk {
  readonly id: string;
  readonly text: string;
}

export interface ChunkAttribution {
  readonly chunkId: string;
  readonly baselineProbability: number;
  readonly ablatedProbability: number | null;
  readonly delta: number | null;
  readonly error?: string;
}

export interface XrayAblationResult {
  readonly baselineProbability: number;
  readonly totalCostUsd: number;
  readonly attributions: readonly ChunkAttribution[];
}

export async function runChunkAblation(params: {
  readonly runner: JevRunner;
  readonly chunks: readonly NamedChunk[];
  readonly question: NoulQuestion;
  readonly model?: string;
  readonly separator?: string;
  readonly runnerOptions?: JevRunnerOptions;
}): Promise<XrayAblationResult> {
  const { runner, chunks, question, model, separator = "\n\n", runnerOptions } = params;
  const fullState = chunks.map((c) => c.text).join(separator);

  const baseline = await evaluateSafely(
    runner,
    {
      state: fullState,
      questions: { target: question },
      ...(model !== undefined ? { model } : {}),
    },
    runnerOptions,
  );
  if (!baseline.ok) {
    throw new Error(`Baseline Jev evaluation failed: ${baseline.error}`);
  }

  const baselineProbability = baseline.result.answers.target.noul;
  let totalCostUsd = baseline.meta.estimatedCostUsd ?? 0;

  const attributions = await Promise.all(
    chunks.map(async (chunk): Promise<ChunkAttribution> => {
      const reducedState = chunks
        .filter((candidate) => candidate.id !== chunk.id)
        .map((candidate) => candidate.text)
        .join(separator);

      const outcome = await evaluateSafely(
        runner,
        {
          state: reducedState.length > 0 ? reducedState : "(empty)",
          questions: { target: question },
          ...(model !== undefined ? { model } : {}),
        },
        runnerOptions,
      );

      if (!outcome.ok) {
        return {
          chunkId: chunk.id,
          baselineProbability,
          ablatedProbability: null,
          delta: null,
          error: outcome.error,
        };
      }

      totalCostUsd += outcome.meta.estimatedCostUsd ?? 0;
      const ablatedProbability = outcome.result.answers.target.noul;
      return {
        chunkId: chunk.id,
        baselineProbability,
        ablatedProbability,
        delta: baselineProbability - ablatedProbability,
      };
    }),
  );

  attributions.sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));

  return {
    baselineProbability,
    totalCostUsd,
    attributions,
  };
}
