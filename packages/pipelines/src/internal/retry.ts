import type * as Duration from "effect/Duration";

// TODO: Explore serializing Effect Schedule for durable retries. Keep policies data-only for now.
export type Retry = {
  readonly maxAttempts: number;
  readonly initialDelay?: Duration.Input;
  readonly maxDelay?: Duration.Input;
  readonly multiplier?: number;
};

export function validateRetry(name: string, retry: Retry) {
  if (!Number.isSafeInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
    throw new RangeError(`${name}: retry.maxAttempts must be a positive integer`);
  }

  if (
    retry.multiplier !== undefined &&
    (!Number.isFinite(retry.multiplier) || retry.multiplier <= 0)
  ) {
    throw new RangeError(`${name}: retry.multiplier must be positive and finite`);
  }
}
