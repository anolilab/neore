/**
 * The one way server code outside a request's own context reaches a shard: a client pinned to the jurisdiction the shards live in.
 *
 * A shard key names a different Durable Object in each jurisdiction. An un-pinned client answers without an error from an empty twin of the
 * user's shard: paired machines were stored where no request reads them (#1207) and a cleanup deleted nothing (#1208). Lunora follows the
 * schema's jurisdiction by itself since then; the pin here is written out so that no later default can move it.
 */
import type { ShardNamespaceLike } from "lunorash/runtime";
import { createShardClient } from "lunorash/runtime";

import { SHARD_JURISDICTION } from "./data-jurisdiction";
import type { ShardRoutingEnv } from "./shard-namespace";
import { routedShardNamespace } from "./shard-namespace";

export type AppShardClient = ReturnType<typeof createShardClient>;

/** A system-privileged client: authorization is the caller's job (`cross-shard.ts`). */
export const appShardClient = (namespace: ShardNamespaceLike, env: ShardRoutingEnv): AppShardClient =>
    createShardClient(routedShardNamespace(namespace, env), { env, jurisdiction: SHARD_JURISDICTION });
