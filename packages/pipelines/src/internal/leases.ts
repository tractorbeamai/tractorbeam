import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

export const Lease = Schema.Struct({
  token: Schema.String,
  pipeline: Schema.String,
  physicalCallId: Schema.String,
  grant: Schema.Int,
  expires: Schema.Finite,
  limit: Schema.NullOr(Schema.Finite),
});

export type Lease = typeof Lease.Type;

export const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

export function issue(
  pipeline: string,
  physicalCallId: string,
  grant: number,
  at: number,
  timeout: number,
): Lease {
  return {
    token: SecureRandom.uuidV4Unsafe(),
    pipeline,
    physicalCallId,
    grant,
    expires: at + Math.min(lifetime, timeout),
    limit: Number.isFinite(timeout) ? at + timeout : null,
  };
}

export function extend(lease: Lease, now: number): Lease {
  return { ...lease, expires: Math.min(now + lifetime, lease.limit ?? Infinity) };
}
