import { decideBand, validateThresholds } from "./routing.ts";

export interface ShadowSample {
  readonly id: string;
  readonly probability: number;
  readonly groundTruthPositive: boolean;
  readonly inputTokens?: number;
}

export interface CalibrationBucket {
  readonly lower: number;
  readonly upper: number;
  readonly count: number;
  readonly meanPredicted: number;
  readonly empiricalPositiveRate: number;
}

export interface TieCollapseReport {
  readonly mostCommonRoundedScore: number | null;
  readonly tiedCount: number;
  readonly totalCount: number;
  readonly tieShare: number;
  readonly warning: boolean;
}

export interface ShadowReplayMetrics {
  readonly total: number;
  readonly lowThreshold: number;
  readonly highThreshold: number;
  readonly clearedCount: number;
  readonly uncertainCount: number;
  readonly flaggedCount: number;
  readonly clearRate: number;
  readonly escalationRate: number;
  readonly missedPositivesInClear: number;
  readonly recallOutsideClear: number;
  readonly flagPrecision: number;
  readonly brierScore: number;
  readonly tieCollapse: TieCollapseReport;
  readonly buckets: readonly CalibrationBucket[];
}

export function detectTieCollapse(
  probabilities: readonly number[],
  precisionDecimals = 2,
  warningShare = 0.5,
): TieCollapseReport {
  const totalCount = probabilities.length;
  if (totalCount === 0) {
    return {
      mostCommonRoundedScore: null,
      tiedCount: 0,
      totalCount: 0,
      tieShare: 0,
      warning: false,
    };
  }
  const factor = 10 ** precisionDecimals;
  const counts = new Map<number, number>();
  for (const p of probabilities) {
    const rounded = Math.round(p * factor) / factor;
    counts.set(rounded, (counts.get(rounded) ?? 0) + 1);
  }
  let bestScore: number | null = null;
  let bestCount = 0;
  for (const [score, count] of counts) {
    if (count > bestCount) {
      bestScore = score;
      bestCount = count;
    }
  }
  const tieShare = bestCount / totalCount;
  return {
    mostCommonRoundedScore: bestScore,
    tiedCount: bestCount,
    totalCount,
    tieShare,
    warning: totalCount >= 5 && tieShare >= warningShare,
  };
}

export function evaluateShadowReplay(
  samples: readonly ShadowSample[],
  lowThreshold: number,
  highThreshold: number,
  bucketCount = 5,
): ShadowReplayMetrics {
  validateThresholds(lowThreshold, highThreshold);
  const total = samples.length;
  let clearedCount = 0;
  let uncertainCount = 0;
  let flaggedCount = 0;
  let missedPositivesInClear = 0;
  let totalPositives = 0;
  let truePositivesInFlag = 0;
  let brierSum = 0;

  for (const sample of samples) {
    const outcome = decideBand(sample.probability, { low: lowThreshold, high: highThreshold });
    const y = sample.groundTruthPositive ? 1 : 0;
    brierSum += (sample.probability - y) ** 2;
    if (sample.groundTruthPositive) {
      totalPositives += 1;
    }
    if (outcome.band === "clear") {
      clearedCount += 1;
      if (sample.groundTruthPositive) {
        missedPositivesInClear += 1;
      }
    } else if (outcome.band === "uncertain") {
      uncertainCount += 1;
    } else {
      flaggedCount += 1;
      if (sample.groundTruthPositive) {
        truePositivesInFlag += 1;
      }
    }
  }

  const buckets: CalibrationBucket[] = [];
  for (let i = 0; i < bucketCount; i++) {
    const lower = i / bucketCount;
    const upper = (i + 1) / bucketCount;
    const inBucket = samples.filter((s) =>
      i === bucketCount - 1
        ? s.probability >= lower && s.probability <= upper
        : s.probability >= lower && s.probability < upper,
    );
    const count = inBucket.length;
    const meanPredicted =
      count === 0 ? 0 : inBucket.reduce((sum, s) => sum + s.probability, 0) / count;
    const empiricalPositiveRate =
      count === 0
        ? 0
        : inBucket.filter((s) => s.groundTruthPositive).length / count;
    buckets.push({ lower, upper, count, meanPredicted, empiricalPositiveRate });
  }

  return {
    total,
    lowThreshold,
    highThreshold,
    clearedCount,
    uncertainCount,
    flaggedCount,
    clearRate: total === 0 ? 0 : clearedCount / total,
    escalationRate: total === 0 ? 0 : uncertainCount / total,
    missedPositivesInClear,
    recallOutsideClear:
      totalPositives === 0 ? 1 : (totalPositives - missedPositivesInClear) / totalPositives,
    flagPrecision: flaggedCount === 0 ? 1 : truePositivesInFlag / flaggedCount,
    brierScore: total === 0 ? 0 : brierSum / total,
    tieCollapse: detectTieCollapse(samples.map((s) => s.probability)),
    buckets,
  };
}
