/**
 * `POST /admin/memory-vector-scope-check`: the staging proof that one user's memory vectors are keyed (`memory_scope`) and
 * that a query filtered on the key returns hits (`vector-scope-check.ts`), with bearer `LUNORA_ADMIN_TOKEN`. The deploy step
 * calls it, since there is no wrangler and no Cloudflare login to run the check another way.
 *
 *     { "email": "<the account's address>" }  or  { "userId": "<its id>" }
 *     → { "done": true, "counted": true, "keyless": 0, "memoryVectors": 12, "filteredHits": 5, "probeFound": true,
 *         "otherScopeExcluded": true, "backfilledFound": true, "probeRemoved": true, "erasing": false }
 *
 * An address or id no account has answers 404 (`USER_NOT_FOUND`), so a pass is never for nobody.
 *
 * It writes a probe vector (and removes it again), so it must not exist in production: any environment but `preview` and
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
    /** The account the request names, or `null` when none has it. */
    resolveUser: (request: CheckRequest) => Promise<string | null>;
    /** Runs the check on `userId`'s shard. */
    run: (userId: string) => Promise<MemoryVectorScopeCheckResult>;
}

/** The account a check names: by address or by id. */
export type CheckRequest = { email: string } | { userId: string };

/** The account `text` names, or `undefined` when it is not exactly `{ "email": "<address>" }` or `{ "userId": "<id>" }`. */
export const parseCheckRequest = (text: string): CheckRequest | undefined => {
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
    const { email, userId } = record;

    if (Object.keys(record).length !== 1) {
        return undefined;
    }

    if (typeof userId === "string" && userId.length > 0 && userId.length <= MAX_LENGTH.id) {
        return { userId };
    }

    return typeof email === "string" && email.includes("@") && email.length <= MAX_LENGTH.short ? { email } : undefined;
};

/**
 * Whether a check that ran is the proof the filter needs: the walk done over every memory, none keyless, at least one memory
 * vector, the own probe found and the other scope's left out, a walked vector found through its own key, and the probes gone.
 */
export const checkPassed = (result: MemoryVectorScopeCheckResult): boolean =>
    result.done &&
    result.counted &&
    result.keyless === 0 &&
    result.memoryVectors > 0 &&
    result.probeFound &&
    result.otherScopeExcluded &&
    result.backfilledFound === true &&
    result.probeRemoved;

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

        const checkRequest = parseCheckRequest(await request.text());

        if (checkRequest === undefined) {
            return Response.json(
                { code: "BAD_REQUEST", error: 'Expected { "email": "<address>" } or { "userId": "<id>" }' },
                { headers: NO_STORE, status: 400 },
            );
        }

        try {
            const userId = await dependencies.resolveUser(checkRequest);

            if (userId === null) {
                return Response.json({ code: "USER_NOT_FOUND", error: "No account has that address or id" }, { headers: NO_STORE, status: 404 });
            }

            const result = await dependencies.run(userId);

            if (result.erasing) {
                return Response.json({ code: "CONFLICT", error: "The account is being erased" }, { headers: NO_STORE, status: 409 });
            }

            const passed = checkPassed(result);

            // 422 for a check that ran and did not pass, so the deploy's `curl -f` fails on it; the body says which part.
            return Response.json({ ...result, passed }, { headers: NO_STORE, status: passed ? 200 : 422 });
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
        resolveUser: async (checkRequest) => await context.runQuery(internal.memory.vector_scope_check.findCheckUser, checkRequest),
        run: async (userId) => await callOnShard(internal.memory.vector_scope_check.runMemoryVectorScopeCheck, { userId }, { shardKey: userId }),
    })(request);
