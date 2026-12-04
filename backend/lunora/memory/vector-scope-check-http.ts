/**
 * `POST /admin/memory-vector-scope-check`: the staging proof that one user's memory vectors are keyed (`memory_scope`) and
 * that a query filtered on the key returns hits (`vector-scope-check.ts`), with bearer `LUNORA_ADMIN_TOKEN`. The deploy step
 * calls it, since there is no wrangler and no Cloudflare login to run the check another way.
 *
 *     { "userId": "<id of the user whose shard is checked>" }
 *     → { "done": true, "keyless": 0, "filteredHits": 1, "probeFound": true }
 *
 * It writes a probe memory (and removes it again), so it must not exist in production: any environment but `preview` and
 * `development` answers 404, exactly what an unmounted path answers, before the rate limit and the token are looked at.
 * An unset `ENVIRONMENT` reads as `""` and is refused too. The answer and the log carry counts only, never a memory's text.
 */
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { AdminBearerDependencies } from "../auth/admin-bearer";
import { NO_STORE, refuseUnlessAdminBearer } from "../auth/admin-bearer";
import { callOnShard } from "../lib/cross-shard";
import { MAX_LENGTH } from "../lib/validators";
import type { MemoryVectorScopeCheckResult } from "./vector-scope-check";

/** The limit this route draws on; see `RATE_LIMIT_CONFIGS`. */
export const MEMORY_VECTOR_SCOPE_CHECK_RATE_LIMIT_KEY = "admin/memoryVectorScopeCheck";

/** The deployments the route exists in. An allow-list: anything else, `production` and unset included, is refused. */
const CHECKABLE_ENVIRONMENTS = new Set(["development", "preview"]);

export interface MemoryVectorScopeCheckDependencies extends AdminBearerDependencies {
    /** The deployment's `ENVIRONMENT`. */
    environment: () => string;
    /** Runs the check on `userId`'s shard. */
    run: (userId: string) => Promise<MemoryVectorScopeCheckResult>;
}

/** The user id `text` names, or `undefined` when it is not exactly `{ "userId": "<id>" }`. */
export const parseCheckRequest = (text: string): string | undefined => {
    let body: unknown;

    try {
        body = JSON.parse(text);
    } catch {
        return undefined;
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return undefined;
    }

    const record = body as Record<string, unknown>;
    const { userId } = record;

    return Object.keys(record).length === 1 && typeof userId === "string" && userId.length > 0 && userId.length <= MAX_LENGTH.id ? userId : undefined;
};

export const createMemoryVectorScopeCheckHandler =
    (dependencies: MemoryVectorScopeCheckDependencies) =>
    async (request: Request): Promise<Response> => {
        if (!CHECKABLE_ENVIRONMENTS.has(dependencies.environment())) {
            return new Response("Not Found", { headers: NO_STORE, status: 404 });
        }

        const refusal = await refuseUnlessAdminBearer(request, dependencies);

        if (refusal !== undefined) {
            return refusal;
        }

        const userId = parseCheckRequest(await request.text());

        if (userId === undefined) {
            return Response.json({ code: "BAD_REQUEST", error: 'Expected { "userId": "<id>" }' }, { headers: NO_STORE, status: 400 });
        }

        try {
            return Response.json(await dependencies.run(userId), { headers: NO_STORE });
        } catch (error) {
            console.error("[memory/vector-scope-check] The check failed:", error);

            return Response.json({ code: "CHECK_FAILED", error: "The check failed; see the Worker's logs" }, { headers: NO_STORE, status: 500 });
        }
    };

export const memoryVectorScopeCheckHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> =>
    await createMemoryVectorScopeCheckHandler({
        adminToken: () => process.env.LUNORA_ADMIN_TOKEN ?? "",
        environment: () => process.env.ENVIRONMENT ?? "",
        rateLimit: async (identifier) =>
            await context.runMutation(internal.lib.rate_limiter_mutations.applyRateLimit, { identifier, key: MEMORY_VECTOR_SCOPE_CHECK_RATE_LIMIT_KEY }),
        run: async (userId) => await callOnShard(internal.memory.vector_scope_check.runMemoryVectorScopeCheck, { userId }, { shardKey: userId }),
    })(request);
