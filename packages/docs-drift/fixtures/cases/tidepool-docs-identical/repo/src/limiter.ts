import { drain } from "./internal/queue.ts";

export class TokenBucket {
  private tokens: number;
  private updatedAt = Date.now();

  constructor(private readonly rate: number, private readonly burst: number) {
    this.tokens = burst;
  }

  private refill(now: number): void {
    const elapsed = now - this.updatedAt;
    if (elapsed < 1) return;
    this.tokens = Math.min(this.burst, this.tokens + (elapsed / 1000) * this.rate);
    this.updatedAt = now;
  }

  take(now = Date.now()): boolean {
    this.refill(now);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    drain();
    return true;
  }
}
