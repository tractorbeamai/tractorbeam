import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const print = (event: unknown) =>
  encode(event).pipe(
    Effect.orDie,
    Effect.flatMap((line) => Console.log(line)),
  );

export const Reason = Schema.Literals(["timeout", "other"]);
export class Model extends Context.Service<
  Model,
  {
    classify: (message: string) => Effect.Effect<typeof Reason.Type>;
  }
>()("@tractorbeam/e2e/Handlers/Model") {}

export const ModelLive = Layer.succeed(Model, {
  classify: (message) =>
    Effect.gen(function* () {
      yield* print({ message });
      return message.includes("timed out") ? ("timeout" as const) : ("other" as const);
    }),
});
