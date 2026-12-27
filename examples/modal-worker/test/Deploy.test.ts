import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import Stack, { Providers } from "../alchemy.run";
import type { Failures } from "../src/Triage";

// Deploys to the Cloudflare and Modal accounts in your environment, under a
// `test_<user>` stage, and starts a GPU container. The stack is destroyed even
// when a test fails. If the process is killed first, the next run finds the same
// stack in the remote state and destroys it.
//
// Vitest doesn't interrupt a hook that times out. Each hook's own Effect timeout
// ends first, so a deploy never overlaps the destroy.
const { afterAll, beforeAll, deploy, destroy, test } = Test.make({
  providers: Providers,
  state: Cloudflare.state(),
});

// Modal builds the image, then starts a GPU container that downloads the model.
const stack = beforeAll(deploy(Stack).pipe(Effect.timeout("10 minutes")), { timeout: 660_000 });

afterAll(destroy(Stack), { timeout: 600_000 });

type Failure = typeof Failures.schema.Type;

// A new workers.dev URL returns intermittent 404s at first. Retrying a batch is
// safe because the inbox keeps one failure per trace ID and call index.
const execute = (request: HttpClientRequest.HttpClientRequest) =>
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Alchemy types this helper's error as unknown.
  Test.executeWhenReady(request).pipe(Effect.orDie);

const send = Effect.fn("Triage.send")(function* (failures: readonly Failure[]) {
  const { url } = yield* stack;

  const request = yield* HttpClientRequest.post(`${url}/failures`).pipe(
    HttpClientRequest.bodyJson(failures),
  );

  const response = yield* execute(request);

  expect(response.status).toBe(204);
}, Effect.orDie);

const get = Effect.fn("Triage.get")(function* (path: string) {
  const { url } = yield* stack;
  const response = yield* execute(HttpClientRequest.get(`${url}${path}`));

  return yield* response.json;
}, Effect.orDie);

const timeout = (callIndex: number): Failure => ({
  traceId: "a",
  callIndex,
  tool: "http",
  message: "Request timed out after 30s",
});

const permission: Failure = {
  traceId: "b",
  callIndex: 1,
  tool: "fs",
  message: "Permission denied: /etc/shadow",
};

const rateLimit: Failure = {
  traceId: "c",
  callIndex: 1,
  tool: "api",
  message: "429 Too Many Requests",
};

const beforeRestart = beforeAll(
  Effect.gen(function* () {
    const batch = [timeout(1), permission, timeout(2)];

    yield* send(batch);
    yield* send(batch);

    const causes = yield* get("/causes");
    const unclassified = yield* get("/unclassified");

    // Cloudflare lets an active object keep its old code for up to five minutes
    // after a deploy. It hibernates after 10 idle seconds, and the next request
    // starts it again on the new version. Forcing the deploy also replaces the
    // Modal app and volume, so the function's URL changes.
    const { classifierUrl } = yield* deploy(Stack, { force: true });

    // oxlint-disable-next-line effect/noFixedWaitInTests -- Only an idle object hibernates, and polling would keep it awake.
    yield* Effect.sleep("20 seconds");

    return { causes, unclassified, classifierUrl };
  }).pipe(Effect.timeout("20 minutes")),
  { timeout: 1_260_000 },
);

test(
  "counts each failure once",
  Effect.gen(function* () {
    const { causes, unclassified } = yield* beforeRestart;

    expect(causes).toHaveLength(2);

    expect(causes).toEqual(
      expect.arrayContaining([
        { tool: "http", cause: "timeout", failures: 2 },
        { tool: "fs", cause: "permission", failures: 1 },
      ]),
    );

    expect(unclassified).toEqual([]);
  }),
);

test(
  "keeps its totals and accepts new failures after a restart",
  Effect.gen(function* () {
    const { causes } = yield* beforeRestart;
    const restarted = yield* get("/causes");

    expect(restarted).toEqual(causes);

    // The object has no answer for the rate limit, so it has to call the function.
    yield* send([timeout(3), rateLimit]);

    const updated = yield* get("/causes");

    expect(updated).toHaveLength(3);

    expect(updated).toEqual(
      expect.arrayContaining([
        { tool: "http", cause: "timeout", failures: 3 },
        { tool: "fs", cause: "permission", failures: 1 },
        { tool: "api", cause: "rate-limit", failures: 1 },
      ]),
    );
  }),
  // The new container downloads the model again.
  { timeout: 780_000 },
);

test(
  "rejects requests to the function without a token",
  Effect.gen(function* () {
    const { classifierUrl } = yield* beforeRestart;
    const response = yield* HttpClient.post(classifierUrl);

    expect(response.status).toBe(401);
  }),
);
