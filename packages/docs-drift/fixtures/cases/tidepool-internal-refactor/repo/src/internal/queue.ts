const pending: Array<() => void> = [];

export function enqueue(fn: () => void): void {
  pending.push(fn);
}

function flushPending(): void {
  while (pending.length > 0) pending.shift()?.();
}

export function drain(): void {
  flushPending();
}
