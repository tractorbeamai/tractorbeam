import { count, Fn, Inbox, Query } from "@tractorbeam/pipelines";
import type { Status } from "@tractorbeam/pipelines/Fn";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Pages = Inbox.make("Pages", {
  schema: Schema.Struct({ url: Schema.String, text: Schema.String }),
});

const Measure = Fn.make("Measure", {
  input: Schema.String,
  output: Schema.Struct({ words: Schema.Finite, language: Schema.Literals(["en", "fr"]) }),
  error: Schema.Literal("Unreadable"),
  run: (text) => Effect.succeed({ words: text.split(" ").length, language: "en" as const }),
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// If the declarations lost a type to `any`, these would not be equal.
const measured = Query.from(Pages).select((p) => ({ url: p.url, size: Measure.call(p.text) }));

true satisfies Equal<
  typeof measured.schema.Type,
  {
    readonly url: string;
    readonly size: { readonly words: number; readonly language: "en" | "fr" };
  }
>;

const languages = Query.from(measured)
  .groupBy((m) => ({ language: m.size.language }))
  .aggregate(() => ({ pages: count() }));

true satisfies Equal<
  typeof languages.schema.Type,
  { readonly language: "en" | "fr"; readonly pages: number }
>;

type MeasureStatus = typeof Measure.logicalCalls.schema.Type.status;
({ _tag: "Failed", error: "Unreadable" }) satisfies MeasureStatus;
({ _tag: "Queued" }) satisfies Status<string, never>;

// @ts-expect-error The inbox has no such column.
Query.from(Pages).select((p) => ({ title: p.title }));
// @ts-expect-error The function reads text, not a page.
Query.from(Pages).select((p) => ({ size: Measure.call(p) }));
// @ts-expect-error The function doesn't declare this failure.
({ _tag: "Failed", error: "Offline" }) satisfies MeasureStatus;
// @ts-expect-error Internal modules have no declarations a consumer can import.
export type Internal = typeof import("@tractorbeam/pipelines/internal/query");
