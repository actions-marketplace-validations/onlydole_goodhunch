export type DecisionBand = "clear" | "uncertain" | "flag";

export type FailurePolicy = "fail-closed" | "fail-open";

export interface ThresholdBandConfig {
  readonly low: number;
  readonly high: number;
}

export interface BandDecision {
  readonly band: DecisionBand;
  readonly probability: number | null;
  readonly reason: string;
  readonly escalatedDueToFailure: boolean;
}

export function validateThresholds(low: number, high: number): void {
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    throw new RangeError("Thresholds must be finite numbers");
  }
  if (low < 0 || high > 1 || low > high) {
    throw new RangeError(`Expected 0 <= low <= high <= 1, got low=${low}, high=${high}`);
  }
}

export function decideBand(probability: number, config: ThresholdBandConfig): BandDecision {
  validateThresholds(config.low, config.high);
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new RangeError(`Probability must be in [0, 1], got ${probability}`);
  }
  if (probability < config.low) {
    return {
      band: "clear",
      probability,
      reason: `p=${probability.toFixed(3)} < low=${config.low.toFixed(3)}`,
      escalatedDueToFailure: false,
    };
  }
  if (probability >= config.high) {
    return {
      band: "flag",
      probability,
      reason: `p=${probability.toFixed(3)} >= high=${config.high.toFixed(3)}`,
      escalatedDueToFailure: false,
    };
  }
  return {
    band: "uncertain",
    probability,
    reason: `low=${config.low.toFixed(3)} <= p=${probability.toFixed(3)} < high=${config.high.toFixed(3)}`,
    escalatedDueToFailure: false,
  };
}

export function decideOnFailure(error: string, policy: FailurePolicy): BandDecision {
  if (policy === "fail-closed") {
    return {
      band: "uncertain",
      probability: null,
      reason: `Jev failed closed (${error})`,
      escalatedDueToFailure: true,
    };
  }
  return {
    band: "clear",
    probability: null,
    reason: `Jev failed open (${error})`,
    escalatedDueToFailure: false,
  };
}
