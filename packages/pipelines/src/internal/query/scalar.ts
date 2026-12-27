import * as Option from "effect/Option";
import * as Result from "effect/Result";

import type { Node } from "./query.ts";

export function finite(op: string, value: number) {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${op} must produce a finite number`);
  }

  return value;
}

// Scale before multiplying so even extreme finite vectors have a usable norm.
function scaleVector(vector: readonly number[]) {
  const scale = vector.reduce((max, n) => Math.max(max, Math.abs(n)), 0);

  if (!scale || !Number.isFinite(scale)) {
    throw new RangeError("cosineSimilarity needs finite nonzero vectors");
  }

  const values = vector.map((n) => n / scale);
  return { values, squared: values.reduce((sum, n) => sum + n * n, 0) };
}

const numeric = {
  gt: (a: number, b: number) => a > b,
  lt: (a: number, b: number) => a < b,
  lte: (a: number, b: number) => a <= b,
  add: (a: number, b: number) => finite("add", a + b),
  sub: (a: number, b: number) => finite("sub", a - b),
  mul: (a: number, b: number) => finite("mul", a * b),
  div: (a: number, b: number) => (b === 0 ? null : finite("div", a / b)),
  greatest: Math.max,
  ceil: Math.ceil,
};

export function scalar(node: Extract<Node, { op: string }>, args: readonly unknown[]): unknown {
  const [a, b] = args;

  switch (node.op) {
    case "object":
      return Object.fromEntries(node.keys.map((key, index) => [key, args[index]]));
    case "eq":
      return a === b;
    case "inArray":
      return args.slice(1).includes(a);
    case "cosineSimilarity": {
      const left = scaleVector(args[0] as number[]);
      const right = scaleVector(args[1] as number[]);

      if (left.values.length !== right.values.length) {
        throw new RangeError("cosineSimilarity needs vectors of equal length");
      }

      let dot = 0;

      for (const [i, value] of left.values.entries()) {
        dot += value * right.values[i]!;
      }

      return dot / Math.sqrt(left.squared * right.squared);
    }
    case "isNotNull":
      return a != null;
    case "isNull":
      return a === null;
    case "isSome":
      return Option.isOption(args[0]) && Option.isSome(args[0]);
    case "isSuccess":
      return Result.isResult(args[0]) && Result.isSuccess(args[0]);
    case "isFailure":
      return Result.isResult(args[0]) && Result.isFailure(args[0]);
    case "and":
    case "or":
    case "caseWhen":
    case "coalesce":
      throw new Error(`${node.op} must evaluate its arguments lazily`);
    default:
      return numeric[node.op](a as number, b as number);
  }
}
