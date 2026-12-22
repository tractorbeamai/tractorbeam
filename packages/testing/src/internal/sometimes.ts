import { expect, onTestFinished } from "vitest";

type Tally = {
  readonly property: string;
  readonly test: string | undefined;
  runs: number;
  readonly seen: Map<string, boolean>;
};

let current: Tally | undefined;

/**
 * Asserts that `condition` holds in at least one run of the enclosing
 * property, as Antithesis's `sometimes` does. A property can pass every run
 * without reaching the state its invariants are about. Call this
 * unconditionally once per run: a message the property never evaluates can't
 * be counted as missed.
 */
export function sometimes(condition: boolean, message: string) {
  if (current === undefined) {
    throw new Error(`sometimes("${message}") must run inside a property`);
  }

  current.seen.set(message, current.seen.get(message) === true || condition);
}

/**
 * Tallies the sometimes assertions of each test that runs `body`. When `check`
 * is set and the test otherwise passes, it fails if a message never held.
 * The corpus owns coverage. A single regression or a time-limited fuzz run
 * need not reach every state.
 */
export function track<F extends (...args: never[]) => unknown>(
  property: string,
  body: F,
  check: boolean,
): F {
  return ((...args: Parameters<F>) => {
    const test = expect.getState().currentTestName;

    if (current?.property !== property || current.test !== test) {
      const tally: Tally = { property, test, runs: 0, seen: new Map() };
      current = tally;

      if (check) {
        onTestFinished(({ task }) => {
          const missed = [...tally.seen].filter(([, held]) => !held).map(([message]) => message);

          if (task.result?.state !== "fail" && missed.length) {
            throw new Error(
              `Never observed in ${tally.runs} runs:\n${missed.map((m) => `- ${m}`).join("\n")}`,
            );
          }
        });
      }
    }

    current.runs++;
    return body(...args);
  }) as F;
}
