import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Failures } from "./Triage";
import TriageObject from "./TriageObject";

const Batch = Schema.Array(Failures.schema);

// POST /failures sends a batch. GET /causes reads the totals, and
// GET /unclassified lists messages whose classification failed.
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    const objects = yield* TriageObject;

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const triage = objects.getByName("triage");
        const path = request.url.split("?")[0]!;

        if (request.method === "POST" && path === "/failures") {
          const failures = yield* request.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Batch)),
            Effect.option,
          );

          if (Option.isNone(failures)) {
            return yield* HttpServerResponse.json(
              { error: "Expected a JSON array of { traceId, callIndex, tool, message }" },
              { status: 400 },
            );
          }

          yield* triage.send(failures.value);
          return HttpServerResponse.empty({ status: 204 });
        }

        if (request.method === "GET" && path === "/causes") {
          const causes = yield* triage.causes();
          return yield* HttpServerResponse.json(causes);
        }

        if (request.method === "GET" && path === "/unclassified") {
          const unclassified = yield* triage.unclassified();
          return yield* HttpServerResponse.json(unclassified);
        }

        return yield* HttpServerResponse.json({ error: "Not found" }, { status: 404 });
      }),
    };
  }),
) {}
