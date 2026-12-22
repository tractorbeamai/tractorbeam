import type { Node, RelationPlan } from "./query.ts";

type Step = RelationPlan["steps"][number];

// One row per use of a function: the call's memo key and its input.
export type Demand = { readonly functionId: string; readonly uses: RelationPlan };

const always: Node = { literal: true };
const path = (name: string): Node => ({ path: [name] });

const when = (test: Node, yes: Node, no: Node): Node => ({ op: "when", args: [test, yes, no] });

// What must hold before the evaluator reads an operator's nth argument.
function guards({ op, args }: Extract<Node, { op: string }>, index: number): readonly Node[] {
  const [first] = args;

  switch (op) {
    case "when":
      return [[], [first!], [when(first!, { literal: false }, always)]][index]!;
    case "coalesce":
      return index ? [when({ op: "isNotNull", args: [first!] }, { literal: false }, always)] : [];
    case "and":
      return args.slice(0, index);
    case "or":
      return args
        .slice(0, index)
        .map((arg): Node => ({ op: "eq", args: [arg, { literal: false }] }));
    default:
      return [];
  }
}

// Derives which calls a query needs as ordinary queries. Each reads only the
// answers recorded so far, so a call appears once the calls before it have answers.
export function demand({ from, steps, select }: RelationPlan): readonly Demand[] {
  const found: Demand[] = [];

  // `before` yields the rows the expression is evaluated over, and `reach`
  // holds for those that get as far as this node.
  function visit(node: Node, before: readonly Step[], reach: readonly Node[]) {
    const reached: Node = { op: "and", args: reach };

    if ("argument" in node) {
      visit(node.argument, before, reach);
    }

    if ("call" in node) {
      // Compute the input before dropping rows, since a window inside it counts them all.
      const input = when(reached, node.argument, { literal: null });

      found.push({
        functionId: node.call,
        uses: {
          from,
          steps: [...before, { select: { reached, input } }, { where: path("reached") }],
          select: { key: { memoKey: node.call, argument: path("input") }, input: path("input") },
        },
      });
    } else if ("window" in node) {
      // One row that reaches a window makes it read every row.
      const some: RelationPlan = {
        from,
        steps: [...before, { select: { reached } }, { where: path("reached") }],
        select: {},
      };

      const inside: readonly Step[] = reach.length
        ? [...before, { join: "semi", right: some, on: always }]
        : before;

      for (const part of [node.partitionBy, node.orderBy, node.window.value]) {
        if (part) {
          visit(part, inside, []);
        }
      }
    } else if ("op" in node) {
      for (const [index, arg] of node.args.entries()) {
        visit(arg, before, [...reach, ...guards(node, index)]);
      }
    }
  }

  for (const [index, step] of [...steps, { select }].entries()) {
    let before = steps.slice(0, index);
    let nodes: readonly Node[];

    if ("join" in step) {
      found.push(...demand(step.right));
      // The predicate is evaluated for every pair, whatever the kind of join.
      before = [...before, { join: "cross", right: step.right, on: always }];
      nodes = [step.on];
    } else if ("where" in step) {
      nodes = [step.where];
    } else if ("unnest" in step) {
      nodes = [step.unnest];
    } else if ("limit" in step) {
      nodes = step.orderBy.map(({ node }) => node);
    } else if ("latestBy" in step) {
      nodes = [step.latestBy, step.orderBy];
    } else if ("groupBy" in step) {
      nodes = [
        ...Object.values(step.groupBy),
        ...Object.values(step.aggregate).map(({ value }) => value),
      ];
    } else if ("distinct" in step) {
      nodes = [];
    } else {
      nodes = Object.values("extend" in step ? step.extend : step.select);
    }

    for (const node of nodes) {
      visit(node, before, []);
    }
  }

  return found;
}
