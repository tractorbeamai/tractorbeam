import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as Schema from "effect/Schema";

import * as Journal from "./assignmentStorage.ts";
import { StaleAssignment } from "./workerProtocol.ts";

export const renewAfterMs = 10_000;
const lifetime = 3 * renewAfterMs;

type Authority = Data.TaggedEnum<{
  Live: { lease: Journal.Lease };
  Accepted: { exit: Schema.Json };
  Stale: {};
}>;
const Authority = Data.taggedEnum<Authority>();

export function issue(
  pipeline: string,
  physicalCallId: string,
  grant: number,
  at: number,
  timeout: number,
): Journal.Lease {
  return {
    token: SecureRandom.uuidV4Unsafe(),
    pipeline,
    physicalCallId,
    grant,
    expires: at + Math.min(lifetime, timeout),
    limit: Number.isFinite(timeout) ? at + timeout : null,
  };
}

export function make() {
  const open = new Map<string, Journal.Lease>();
  const receipts = new Map<string, Schema.Json>();

  function lookup(token: string, now: number): Authority {
    const exit = receipts.get(token);

    if (exit !== undefined) {
      return Authority.Accepted({ exit });
    }

    const lease = open.get(token);
    return lease && now < lease.expires ? Authority.Live({ lease }) : Authority.Stale();
  }

  function report(token: string, exit: Schema.Json, now: number) {
    return Authority.$match(lookup(token, now), {
      Accepted: (receipt) =>
        Equal.equals(receipt.exit, exit) ? Effect.undefined : Effect.fail(StaleAssignment.make()),
      Stale: () => Effect.fail(StaleAssignment.make()),
      Live: ({ lease }) => Effect.succeed(lease),
    });
  }

  function renew(token: string, now: number) {
    const authority = lookup(token, now);

    if (!Authority.$is("Live")(authority)) {
      return;
    }

    const { lease } = authority;
    const renewed = { ...lease, expires: Math.min(now + lifetime, lease.limit ?? Infinity) };
    return {
      lease: renewed,
      write: Journal.update(open.values().map((l) => (l.token === token ? renewed : l))),
      install: Effect.sync(() => {
        open.set(token, renewed);
      }),
    };
  }

  function close({ token }: Journal.Lease, exit?: Schema.Json) {
    return {
      write: Journal.update(
        open.values().filter((l) => l.token !== token),
        exit === undefined ? undefined : { token, exit },
      ),
      install: Effect.sync(() => {
        open.delete(token);

        if (exit !== undefined) {
          receipts.set(token, exit);
        }
      }),
    };
  }

  return { open, receipts, report, renew, close };
}
