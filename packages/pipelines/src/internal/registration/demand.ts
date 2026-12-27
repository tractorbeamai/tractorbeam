import { expressions, windowParts, type Node, type Plan, type Step } from "../query/query.ts";

// One row per use of a function: its logical call's memo key and its input. A finite
// query settles every logical call at one level before it reads the uses at the next,
// so it never sees a partial aggregate, join or window.
type Demand = {
  readonly functionId: string;
  readonly level: number;
  readonly uses: Plan;
};

const always: Node = { literal: true };
const path = (name: string): Node => ({ path: [name] });

const caseWhen = (test: Node, yes: Node, no: Node): Node => ({
  op: "caseWhen",
  args: [test, yes, no],
});

// What must hold before the evaluator reads an operator's nth argument.
function guards({ op, args }: Extract<Node, { op: string }>, index: number): readonly Node[] {
  const [first] = args;

  switch (op) {
    case "caseWhen":
      return [[], [first!], [caseWhen(first!, { literal: false }, always)]][index]!;
    case "coalesce":
      return index
        ? [caseWhen({ op: "isNotNull", args: [first!] }, { literal: false }, always)]
        : [];
    case "and":
    case "or":
      // Gives the null only if no earlier argument decides the result or is pending.
      return index
        ? [{ op: "isNull", args: [{ op, args: [...args.slice(0, index), { literal: null }] }] }]
        : [];
    default:
      return [];
  }
}

// The parts of a condition that must all be true. None after the first that
// isn't can matter, even where `and` would go on to tell false from no value.
const conjuncts = (node: Node): readonly Node[] =>
  "op" in node && node.op === "and" ? node.args.flatMap(conjuncts) : [node];

// Derives which logical calls a query needs as ordinary queries. Each reads only the
// answers recorded so far, so a logical call appears once those before it have answers.
export function demand({ from, steps, select }: Plan, first = 0): readonly Demand[] {
  const found: Demand[] = [];

  // `before` yields the rows the expression is evaluated over, and `reach`
  // holds for those that get as far as this node. Returns the level at which
  // the node can be read.
  function visit(
    node: Node,
    before: readonly Step[],
    reach: readonly Node[],
    level: number,
  ): number {
    const reached = reach.reduceRight(
      (rest, test) => caseWhen(test, rest, { literal: false }),
      always,
    );

    if ("argument" in node) {
      level = visit(node.argument, before, reach, level);
    }

    if ("call" in node) {
      // Compute the input before dropping rows, since a window inside it counts them all.
      const input = caseWhen(reached, node.argument, { literal: null });

      found.push({
        functionId: node.call,
        level,
        uses: {
          from,
          steps: [...before, { select: { reached, input } }, { where: path("reached") }],
          select: { key: { memoKey: node.call, argument: path("input") }, input: path("input") },
        },
      });
    } else if ("window" in node) {
      // A window reads every row before any row takes a branch around it.
      const outside = found.length;
      const ready = Math.max(...windowParts(node).map((part) => visit(part, before, [], level)));
      return found.length > outside ? ready + 1 : ready;
    } else if ("op" in node) {
      let ready = level;

      for (const [index, arg] of node.args.entries()) {
        const guarded = guards(node, index);
        const from = guarded.length ? ready : level;
        ready = Math.max(ready, visit(arg, before, [...reach, ...guarded], from));
      }

      return ready;
    }

    return level;
  }

  // The level after every use found so far.
  const next = () => found.reduce((level, use) => Math.max(level, use.level + 1), first);

  for (const [index, step] of [...steps, { select }].entries()) {
    let before = steps.slice(0, index);

    if ("join" in step) {
      found.push(...demand(step.right, next()));
      // The predicate is evaluated for every pair, whatever the kind of join.
      before = [...before, { join: "cross", right: step.right, on: always }];
    }

    const level = next();

    for (const node of expressions(step)) {
      const parts = "where" in step || "join" in step ? conjuncts(node) : [node];
      let ready = level;

      for (const [index, part] of parts.entries()) {
        ready = Math.max(ready, visit(part, before, parts.slice(0, index), ready));
      }
    }
  }

  return found;
}
