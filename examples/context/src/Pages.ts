import { Fn, Inbox } from "@tractorbeam/pipelines";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Page = Schema.Struct({ url: Schema.String, page: Schema.Int });
export const Pages = Inbox.make("Pages", {
  schema: Page,
  key: ({ url, page }) => `${url}#page=${page}`,
});

export class ReductoError extends Schema.TaggedError<
  ReductoError,
  { readonly brand: unique symbol }
>("@tractorbeam/example-context/Pages/ReductoError")("ReductoError", { message: Schema.String }) {}

export class Reducto extends Context.Service<
  Reducto,
  { readonly parse: (page: typeof Page.Type) => Effect.Effect<string, ReductoError> }
>()("@tractorbeam/example-context/Pages/Reducto") {}

export const ReadPage = Fn.make("ReadPage", {
  input: Page,
  output: Schema.String,
  error: ReductoError,
  timeout: "2 minutes",
  run: Effect.fn("ReadPage")(function* ({ url, page }) {
    const reducto = yield* Reducto;
    return yield* reducto.parse({ url, page });
  }),
});
