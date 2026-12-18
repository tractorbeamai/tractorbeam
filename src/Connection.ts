import type * as Context from "effect/Context";

import { named } from "./internal/service.ts";

// Two accounts can offer the same client. The name identifies the service; the
// deployment supplies its client and secrets through Layer.effect or Layer.succeed.
export function make<N extends string, Client>(name: N, provider: Context.Key<unknown, Client>) {
  return Object.assign(named<Client>()("Connection", name), { id: name, provider: provider.key });
}
