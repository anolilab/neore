/**
 * Scoped, budgeted tokens (binding-only: `internalAuth`, so the internet gets a 404).
 *
 * POST /internal/keys              — store a token the backend generated: its hash, owner, scope, session, budget and expiry
 * POST /internal/keys/revoke       — set `is_active = 0` on a token, a session's tokens, or a user's tokens
 * POST /internal/keys/delete-user  — erase a page of everything the gateway holds for a user; repeat until `complete` (`lib/erase-user.ts`)
 *
 * The gateway never sees a raw token here and never mints one: the backend generates it, hashes it with SHA-256,
 * and sends the hash. A revoked row stays, inactive, until its user is erased.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import type { HonoEnv } from "../../env.js";
import { eraseUser } from "../../lib/erase-user.js";
import { logger } from "../../lib/logger.js";
import { sqliteTime } from "../../lib/sqlite-time.js";
import { internalAuth, TOKEN_SCOPES } from "../../middleware/auth.js";

const keysRouter = new OpenAPIHono<HonoEnv>();

/** The longest a token may live from the moment it is stored (a host session's token lasts 8 hours). */
export const MAX_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const issueSchema = z
    .object({
        budget: z.int().positive().refine(Number.isSafeInteger, "budget must be a safe integer"),
        expiresAtMs: z.int(),
        keyHash: z.string().regex(/^[0-9a-f]{64}$/u, "keyHash must be a lowercase SHA-256 hex digest"),
        orgId: z.string().min(1),
        scope: z.enum(TOKEN_SCOPES),
        sessionId: z.string().min(1),
        tier: z.enum(["free", "pro", "enterprise"]),
        userId: z.string().min(1),
    })
    .strict();

const revokeSchema = z.union([
    z.object({ keyHash: z.string().min(1) }).strict(),
    z.object({ sessionId: z.string().min(1) }).strict(),
    z.object({ userId: z.string().min(1) }).strict(),
]);

const deleteUserSchema = z.object({ userId: z.string().min(1) }).strict();

const readJson = async (request: Request): Promise<unknown> => {
    try {
        return await request.json();
    } catch {
        return undefined;
    }
};

const UNIQUE_VIOLATION = /UNIQUE|constraint/iu;

const isUniqueViolation = (error: unknown): boolean => error instanceof Error && UNIQUE_VIOLATION.test(error.message);

keysRouter.post("/internal/keys", internalAuth, async (c) => {
    const parsed = issueSchema.safeParse(await readJson(c.req.raw));

    if (!parsed.success) {
        return c.json({ error: "Invalid token", issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) }, 400);
    }

    const token = parsed.data;
    const now = Date.now();

    if (token.expiresAtMs <= now || token.expiresAtMs > now + MAX_TOKEN_TTL_MS) {
        return c.json({ error: `expiresAtMs must be in the future and within ${MAX_TOKEN_TTL_MS} ms` }, 400);
    }

    try {
        // A plain INSERT: a hash that is already stored is a 409, never a replacement of its budget or scope.
        await c.env.USAGE_DB.prepare(
            "INSERT INTO api_key_cache (key_hash, user_id, org_id, tier, is_active, uses_own_keys, expires_at, scope, session_id, budget, spent) VALUES (?1, ?2, ?3, ?4, 1, 0, ?5, ?6, ?7, ?8, 0)",
        )
            .bind(token.keyHash, token.userId, token.orgId, token.tier, sqliteTime(token.expiresAtMs), token.scope, token.sessionId, token.budget)
            .run();
    } catch (error) {
        if (isUniqueViolation(error)) {
            return c.json({ error: "A token with this hash already exists" }, 409);
        }

        throw error;
    }

    return c.json({ ok: true }, 201);
});

keysRouter.post("/internal/keys/revoke", internalAuth, async (c) => {
    const parsed = revokeSchema.safeParse(await readJson(c.req.raw));

    if (!parsed.success) {
        return c.json({ error: "Name exactly one of keyHash, sessionId or userId" }, 400);
    }

    const target = parsed.data;
    let column = "user_id";
    let value: string;

    if ("keyHash" in target) {
        column = "key_hash";
        value = target.keyHash;
    } else if ("sessionId" in target) {
        column = "session_id";
        value = target.sessionId;
    } else {
        value = target.userId;
    }

    // Scoped tokens only: this is the host-token revoker, and an unscoped key has its own lifecycle.
    const result = await c.env.USAGE_DB.prepare(`UPDATE api_key_cache SET is_active = 0 WHERE ${column} = ?1 AND scope IS NOT NULL AND is_active = 1`)
        .bind(value)
        .run();

    return c.json({ revoked: result.meta?.changes ?? 0 });
});

keysRouter.post("/internal/keys/delete-user", internalAuth, async (c) => {
    const parsed = deleteUserSchema.safeParse(await readJson(c.req.raw));

    if (!parsed.success) {
        return c.json({ error: "userId is required" }, 400);
    }

    const result = await eraseUser(c.env, parsed.data.userId);

    logger.info(`[Erasure] A page of a user's gateway data erased; ${result.complete ? "complete" : "more to do"}`);

    return c.json(result);
});

export { keysRouter };
