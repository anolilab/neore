/**
 * Dual authentication middleware for the LLM Gateway.
 *
 * 1. Internal Backend -> Gateway calls: admitted only through the `InternalApi`
 *    service-binding entrypoint (`internalAuth`).
 * 2. Bearer token for SaaS API calls (Authorization: Bearer gk_...)
 */
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

import type { HonoEnv } from "../env.js";
import { isBindingCall } from "../lib/binding-caller.js";
import { dispatchedFrom } from "../lib/dispatched-request.js";

/** The scopes a token can be issued with. A route that names none admits no scoped token. */
export const TOKEN_SCOPES = ["host-agent"] as const;

export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const isTokenScope = (value: unknown): value is TokenScope => (TOKEN_SCOPES as ReadonlyArray<unknown>).includes(value);

/**
 * What a route declares to admit more than a plain unscoped, unbudgeted key. Deny by default: a route that declares
 * nothing (`bearerAuth`) refuses a scoped token and a budgeted key alike.
 *
 * - `metered: true`: the route reserves each call against the key's budget before a provider is called and settles it
 *   after, so a budgeted key may use it. Only the chat route does.
 * - `scope`: the one scope that opens the route, together with `method`. The path is the one the middleware is mounted on.
 */
export interface ScopedRoute {
    metered: true;
    method: "POST";
    scope: TokenScope;
}

interface ApiKeyCacheRow {
    /** Microdollars the token may spend; unset = no limit. Absent on a row from before the budget columns. */
    budget?: number | null;
    expires_at: string;
    is_active: number;
    key_hash: string;
    org_id: string | null;
    rate_limit_rpm: number;
    /** Unset = an unscoped key (today's behaviour). Anything else, `""` included, is a scoped token. */
    scope?: string | null;
    /** The issuer's reference for the key (its `tokenRef`): for a host session's token, its id in the backend's ledger. The column keeps the name migration 0018 gave it. */
    session_id?: string | null;
    tier: string;
    user_id: string;
    uses_own_keys: number;
}

const sha256Hex = async (data: ArrayBuffer): Promise<string> => {
    const hash = await crypto.subtle.digest("SHA-256", data);

    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/**
 * Admits a request to an internal route (`/internal/*`, and the few `/v1/*`
 * routes only the backend calls) ONLY when it arrived through the `InternalApi`
 * entrypoint — a Cloudflare service binding from the backend.
 *
 * This replaced HMAC request signing. The gateway is public, so its default
 * `fetch` handler serves the internet; a named entrypoint is served on no route
 * and no `workers.dev`, so only a binding reaches it (`lib/binding-caller.ts`).
 * Anything else gets a 404 rather than a 401 — the internal surface is not
 * advertised to the internet at all.
 */
export const internalAuth = createMiddleware<HonoEnv>(async (c, next) => {
    if (!isBindingCall(c.env)) {
        return c.json({ error: "Not found" }, 404);
    }

    await next();

    return undefined;
});

/** The media type of a `Content-Type` header, without its parameters, lower-cased. */
const mediaTypeOf = (header: string | undefined): string | undefined => header?.split(";", 1)[0]?.trim().toLowerCase();

/**
 * The key's budget in microdollars: a positive safe integer, or `undefined` when the row has none. The one reading of
 * the column: admission and metering both use it, so they cannot disagree about what counts as a budget.
 */
export const budgetOf = (row: Pick<ApiKeyCacheRow, "budget">): number | undefined => {
    const { budget } = row;

    return typeof budget === "number" && Number.isSafeInteger(budget) && budget > 0 ? budget : undefined;
};

/**
 * Whether a scoped token may be used on this request. Deny by default: it takes a route that declares the token's
 * exact scope, the route's method, a JSON body, a budget to meter it against, and a request that came from
 * outside — a request `/v1/responses` dispatched in-process carries a mark (`dispatchedFrom`), and a scoped token
 * is refused on it, so that route cannot be used to reach the chat route under a scope it does not name.
 *
 * The body is not read here, so the check cannot disagree with the handler about how it parses.
 */
const isScopedTokenAdmitted = (c: Context<HonoEnv>, row: ApiKeyCacheRow, route: ScopedRoute | undefined): boolean => {
    if (route === undefined || !isTokenScope(row.scope) || row.scope !== route.scope || c.req.method !== route.method) {
        return false;
    }

    if (mediaTypeOf(c.req.header("Content-Type")) !== "application/json") {
        return false;
    }

    return budgetOf(row) !== undefined && dispatchedFrom(c.env) === undefined;
};

/**
 * Bearer token authentication for SaaS API routes (/v1/*), checked against the
 * D1 `api_key_cache`.
 *
 * An unscoped, unbudgeted row behaves as it always did. A scoped token is admitted only where `route` declares its
 * scope (`isScopedTokenAdmitted`), and a row with a budget only where `route` is `metered`; `bearerAuth` below
 * declares neither, so every route that uses it refuses both with a 403. A budget that is set but is not a positive
 * safe integer is refused everywhere: it would otherwise read as no budget and run unmetered.
 *
 * `keyBudget` carries the budget the middleware admitted, so the chat route (`usage/key-budget.ts`) meters exactly
 * the keys that were admitted as budgeted, on every path that reaches it, `/v1/responses` included.
 */
export const scopedBearerAuth = (route?: ScopedRoute) =>
    createMiddleware<HonoEnv>(async (c, next) => {
        const authHeader = c.req.header("Authorization");

        if (!authHeader?.startsWith("Bearer ")) {
            return c.json({ error: "Missing or invalid Authorization header" }, 401);
        }

        const token = authHeader.slice(7);

        if (!token.startsWith("gk_")) {
            return c.json({ error: "Invalid API key format. Expected gk_..." }, 401);
        }

        // Hash the token — never store or compare raw keys
        const keyHash = await sha256Hex(new TextEncoder().encode(token).buffer as ArrayBuffer);

        try {
            const cached = await c.env.USAGE_DB.prepare("SELECT * FROM api_key_cache WHERE key_hash = ? AND is_active = 1 AND expires_at > datetime('now')")
                .bind(keyHash)
                .first<ApiKeyCacheRow>();

            if (!cached) {
                return c.json({ error: "Invalid API key" }, 401);
            }

            // `scope` is unset only as NULL (or absent, on a row from before the column): `""` is a scope that matches nothing.
            const isScoped = cached.scope !== null && cached.scope !== undefined;
            const budget = budgetOf(cached);
            const hasBudgetColumn = cached.budget !== null && cached.budget !== undefined;
            const isBudgetUsable = route?.metered === true && budget !== undefined;
            const isBudgetRefused = hasBudgetColumn && !isBudgetUsable;

            if (isBudgetRefused || (isScoped && !isScopedTokenAdmitted(c, cached, route))) {
                return c.json({ error: "This token's scope does not permit this request" }, 403);
            }

            c.set("userId", cached.user_id);
            c.set("userTier", cached.tier);
            c.set("orgId", cached.org_id ?? undefined);
            c.set("apiKeyId", keyHash);
            c.set("usesOwnKeys", cached.uses_own_keys === 1);
            c.set("keyBudget", budget);
            c.set("tokenRef", budget === undefined ? undefined : (cached.session_id ?? undefined));
            await next();

            return undefined;
        } catch {
            return c.json({ error: "Authentication service unavailable" }, 503);
        }
    });

/** Bearer authentication for a route that declares no scope and is not metered: a scoped token and a budgeted key are refused on it. */
export const bearerAuth = scopedBearerAuth();
