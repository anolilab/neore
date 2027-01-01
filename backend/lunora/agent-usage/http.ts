/**
 * `POST /hosts/agent-usage`: what the coding agents on a paired computer used, counted there from the agents' own logs. Body `{ payload, signature }`, the
 * payload signed under the `agent_usage` domain, never `turn`:
 *
 *   { v: 1, kind: "agent_usage", op: "days", deviceId, issuedAt, timeZone, days: [{ date, rows: [{ agent, model, origin, input, cacheRead, cacheWrite5m,
 *     cacheWrite1h, output, reasoning, answers, costMicrodollars?, checkCode }] }], agents? }
 *   { v: 1, kind: "agent_usage", op: "clear", deviceId, issuedAt, agents? }
 *
 * - `days` replaces each named day whole for this computer and `agents` (absent: `["claude", "codex"]`), and holds no row of another: 200 `{ stored: true }`.
 * - `clear` deletes what this computer sent of `agents`, or all of it without them, when its owner takes an agent off or switches the reporting off there: 200
 *   `{ cleared: true }`. The computer repeats it until it reads that.
 * - 409 `{ error: "stale" }`: signed before the last accepted post. Sign a new one.
 * - 409 `{ error: "time_zone", timeZone }`: the account's days are cut in that zone. Count again in it, and send the last 14 days again, the empty ones too.
 * - 400 `{ error: "malformed" }` or `{ error: "out_of_range" }` (a day more than 400 days back or after tomorrow, or an empty one more than 14 days back):
 *   nothing of the post was stored.
 *
 * The checks are the ingest's (`acp/http.ts#verifyDevicePost`), then the form of the post (`post.ts`), then the device's limit and its state (`ingest.ts`).
 */
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import { json, verifyDevicePost } from "../acp/http";
import { inSystemShard, systemRunners } from "../lib/http-shard";
import { MAX_POST_BYTES, readAgentUsagePost } from "./post";

export const hostAgentUsageHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(
        context,
        request,
        MAX_POST_BYTES,
        async (ownerId, post) => await systemRunners(ownerId).runQuery(internal.agent_usage.ingest.verifyAgentUsagePost, post),
    );

    if (verified instanceof Response) {
        return verified;
    }

    const { claimed, deviceId, ownerId } = verified;
    const post = readAgentUsagePost(claimed);

    if (post === null) {
        return json({ error: "malformed" }, 400);
    }

    const result = await inSystemShard(context, ownerId, async (shardContext) =>
        post.op === "clear"
            ? await shardContext.runMutation(internal.agent_usage.ingest.clearAgentUsage, {
                  deviceId,
                  issuedAt: post.issuedAt,
                  ...(post.agents !== undefined && { agents: post.agents }),
              })
            : await shardContext.runMutation(internal.agent_usage.ingest.recordAgentUsage, {
                  agents: post.agents,
                  days: post.days,
                  deviceId,
                  issuedAt: post.issuedAt,
                  timeZone: post.timeZone,
              }),
    );

    switch (result.outcome) {
        case "cleared": {
            return json({ cleared: true }, 200);
        }
        case "limited": {
            return json({ error: "rate_limited" }, 429);
        }
        case "out_of_range": {
            return json({ error: "out_of_range" }, 400);
        }
        case "stale": {
            return json({ error: "stale" }, 409);
        }
        case "stored": {
            return json({ stored: true }, 200);
        }
        case "time_zone": {
            return json({ error: "time_zone", timeZone: result.timeZone }, 409);
        }
        default: {
            return json({ error: "refused" }, 403);
        }
    }
};
