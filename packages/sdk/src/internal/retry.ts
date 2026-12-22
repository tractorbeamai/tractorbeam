import * as Duration from "effect/Duration";

export const delay = (policy: Retry, attempt: number) =>
  attempt > 1
    ? Math.min(
        Duration.toMillis(policy.maxDelay ?? Duration.infinity),
        Duration.toMillis(policy.initialDelay ?? 0) * (policy.multiplier ?? 2) ** (attempt - 2),
      )
    : 0;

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
