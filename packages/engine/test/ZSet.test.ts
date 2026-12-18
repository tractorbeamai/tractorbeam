import { expect, it } from "@effect/vitest";

import { ZSet } from "../src/internal/tractorbeam/ZSet.ts";

it("consolidates equal rows by value and drops zero weights", () => {
  const changes: ZSet<{ id: bigint; data: Uint8Array }> = [
    [{ id: 1n, data: new Uint8Array([42]) }, 3n],
    [{ data: new Uint8Array([42]), id: 1n }, -3n],
    [{ id: 1n, data: new Uint8Array([43]) }, -2n],
  ];

  expect(ZSet.consolidate(changes)).toEqual([[{ id: 1n, data: new Uint8Array([43]) }, -2n]]);

  expect(ZSet.changes(changes)).toEqual([
    { _tag: "Remove", row: { id: 1n, data: new Uint8Array([43]) } },
    { _tag: "Remove", row: { id: 1n, data: new Uint8Array([43]) } },
  ]);
});

it("subtracts the previous snapshot to produce signed changes", () => {
  const previous: ZSet<string> = [
    ["removed", 2n],
    ["kept", 1n],
  ];

  const next: ZSet<string> = [
    ["added", 1n],
    ["kept", 4n],
  ];

  const delta: ZSet<string> = ZSet.difference(next, previous);

  expect(new Map(delta)).toEqual(
    new Map([
      ["removed", -2n],
      ["kept", 3n],
      ["added", 1n],
    ]),
  );
});
