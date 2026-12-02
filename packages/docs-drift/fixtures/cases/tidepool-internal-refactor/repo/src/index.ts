import { TokenBucket } from "./limiter.ts";

export interface LimiterOptions {
  rate: number;
  burst?: number;
}

export function createLimiter(options: LimiterOptions): TokenBucket {
  return new TokenBucket(options.rate, options.burst ?? options.rate);
}
