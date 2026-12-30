/**
 * The ledger of the gateway tokens host sessions are given (`acpGatewayTokens`; the first-party host agent's gateway route).
 *
 * A host session may use the gateway as its model route. The gateway meters each call against a budget held on the token
 * (`services/llm-gateway/src/usage/key-budget.ts`); this ledger is what caps the SUM of those budgets for one member in one
 * organization, so concurrent sessions cannot together be given more than the credits left there. What each token holds is {@link holdOf}; why,
 * and what a re-mint waits for, is in `docs/agents/backend-acp.md`.
 *
 * The token itself is never here and never reaches a mutation, a query result or a log: the route generates it, hashes it and passes the
 * hash on (`newGatewayToken`). The row keeps the hash, which is also how the gateway revokes it.
 */
import type { GatewayTokenSpend } from "@neore/ai/gateway";
import { MICRODOLLARS_PER_CREDIT } from "@neore/ai/gateway";

import type { Doc, Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { addCredits } from "../../auth/lib/gateway-credits";
import { bytesToHex, sha256Hex } from "../../lib/crypto";
import { enqueueJob } from "../../lib/job-queue";
import { logger } from "../../lib/logger";
import { patchRow } from "../../lib/patch";
import { noteShardDueOrRetry } from "../../lib/shard-housekeeping";

export const gatewayTokenLogger = logger.scope("acp-gateway-token");

/** The scope the gateway admits on its chat route only (`TOKEN_SCOPES` in the gateway's `middleware/auth.ts`). */
export const HOST_TOKEN_SCOPE = "host-agent";

/** How long a token lives from the mint; there is no refresh (decision 11.3). */
export const HOST_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * What one model call reserves at the gateway at most: the forced output cap of 16,384 tokens plus a conservative input
 * estimate, about $0.6 at a 60k-token context and $3 / $15 per million tokens (S5a as built), in microdollars.
 */
const HOST_TOKEN_RESERVE_MICRODOLLARS = 600_000;

/** The model calls a session is expected to make in its 8 hours: a proposal of this plan, not a measurement (decision 11.2). */
const HOST_TOKEN_EXPECTED_CALLS = 100;

/** The most one session's token is given: the reserve size times the expected calls (decision 11.2), still capped by the balance. */
export const HOST_TOKEN_CEILING_MICRODOLLARS = HOST_TOKEN_RESERVE_MICRODOLLARS * HOST_TOKEN_EXPECTED_CALLS;

/** A mint that was recorded but never confirmed stops holding budget after this, as if the action that made it had died. */
export const PENDING_MINT_MS = 2 * 60 * 1000;

/**
 * How long after a token's last possible use a call it started can still report its cost: the gateway's hold lifetime (15 minutes, decision
 * 11.6, after which a sweep releases it) and a minute.
 */
export const SETTLE_WINDOW_MS = 16 * 60 * 1000;

/** The rows that may hold budget for one member at once; the budget sum reads them all, so a member with this many gets no further token. */
export const MAX_HELD_TOKENS_PER_USER = 200;

/** The live rows one session, device or member-in-an-organization has: far above what a mint allows, so a read of this many is every one. */
const MAX_LIVE_ROWS = 50;

/** Expired rows older than this are deleted by the next mint of the same member, so the ledger does not grow without bound. */
const LEDGER_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Rows one mint prunes. */
const PRUNE_PER_MINT = 20;

/** A revoke the gateway has not acknowledged is queued again by the shard sweep this long after it was queued last (that job is still being retried before). */
export const REDRIVE_AFTER_MS = 5 * 60 * 1000;

/** Owed revokes one sweep queues again. */
const REDRIVE_PER_SWEEP = 50;

type Token = Doc<"acpGatewayTokens">;

/** What the gateway says of one token it knows (`POST /internal/keys/spend`), in microdollars, with the hash it was asked about. */
export type SpendRead = Extract<GatewayTokenSpend, { status: "known" }> & { keyHash: string };

/** A new token (`gk_` and 64 hex digits, the gateway's format) and the SHA-256 hex digest the gateway and the ledger know it by. */
export const newGatewayToken = async (): Promise<{ keyHash: string; token: string }> => {
    const token = `gk_${bytesToHex(crypto.getRandomValues(new Uint8Array(32)))}`;

    return { keyHash: await sha256Hex(token), token };
};

/**
 * The budget a new token is given, in microdollars: the per-session ceiling, or what the member's free credits leave after the
 * budgets already held, whichever is smaller. Zero or less means no token.
 */
export const budgetFor = (creditsLeft: number, committedMicrodollars: number): number => {
    const available = Math.round(creditsLeft * MICRODOLLARS_PER_CREDIT) - committedMicrodollars;

    return Math.max(0, Math.min(HOST_TOKEN_CEILING_MICRODOLLARS, available));
};

/**
 * What a row holds against its member's credits now, in microdollars. Only a row with `heldUntil` in the future holds anything. With `b` the row's
 * own budget (never the gateway's), `s` what the gateway has settled for the token, `o` what it holds open (`s + o` is its `spent`), and `r` what the
 * backend has already deducted for its calls (`reportedCredits` credits, times 1,000 to microdollars: that part is in `usedCredits`, which the balance
 * already excludes):
 * - a token that can still start calls: `b - min(s, r)`. Its future cost is at most `b - s` (the open holds are inside it: a hold settles to at
 *   most its amount) and what it has settled but not yet reported, `s - r`, is not in `usedCredits` yet;
 * - a token that was dead when the gateway was read, the read itself saying so (`isActive` false, or its expiry before `readAt`): `o + max(0, s - r)`,
 *   the calls in flight and the cost not yet reported. Nothing that happened after `readAt` counts: a token the read found alive may have started
 *   calls since, so the row's state and the clock now are never used to call it dead;
 * - a row with no numbers (the gateway call failed, it does not know the hash, or the row is newer than the read): the full budget, until `heldUntil`
 *   (a live token's expiry plus {@link SETTLE_WINDOW_MS}, or once revoked the gateway's refusal plus the window), and nothing for a token that was
 *   never given to anyone (revoked while pending: `heldUntil` is then already past).
 * `readAt` is the moment before the action's first call to the gateway for this mint.
 */
export const holdOf = (row: Token, spend: SpendRead | undefined, now: number, readAt: number): number => {
    if (row.heldUntil <= now) {
        return 0;
    }

    if (spend === undefined) {
        return row.budget;
    }

    const reported = Math.round((row.reportedCredits ?? 0) * MICRODOLLARS_PER_CREDIT);
    const wasDead = !spend.isActive || row.expiresAt <= readAt;
    const hold = wasDead ? spend.openReservations + Math.max(0, spend.settledSpend - reported) : row.budget - Math.min(spend.settledSpend, reported);

    return Math.max(0, Math.min(row.budget, hold));
};

/**
 * The member's rows in one organization whose budget still counts, read in full: the read stops one past {@link MAX_HELD_TOKENS_PER_USER},
 * which a caller treats as "too many". The bounds are in the query, not applied to a page after it: a row that no longer counts must not push
 * one that does past the limit.
 */
export const heldTokensOf = async (ctx: Pick<QueryCtx, "db">, userId: string, organizationId: string, now: number): Promise<Token[]> => {
    const { page } = await ctx.db.acpGatewayTokens.findMany({
        limit: MAX_HELD_TOKENS_PER_USER + 1,
        where: { heldUntil: { gt: now }, organizationId, userId },
    });

    return page;
};

/**
 * Queues the call that tells the gateway to refuse a revoked token, which a mutation cannot make itself. It never throws: the row is already
 * marked, so a rejected send must not undo an unpair or a session end; the shard sweep ({@link redriveOwedRevokes}) queues it again.
 */
const queueGatewayRevoke = async (row: Pick<Token, "_id" | "userId">): Promise<void> => {
    try {
        await enqueueJob(internal.acp.gateway_token.revokeGatewayToken, { tokenId: row._id }, { shardKey: row.userId });
    } catch (error) {
        gatewayTokenLogger.error("Queueing a gateway token revoke failed; the shard sweep queues it again", { error });
    }
};

/** Wakes the shard once the jobs just queued have had their time: an idle one, as a suspended person's is, has nothing else to look again. */
const noteOwedRevoke = async (ctx: Pick<MutationCtx, "db">, userId: string, now: number): Promise<void> => {
    await noteShardDueOrRetry(ctx, now + REDRIVE_AFTER_MS, userId);
};

/**
 * From `now` on the gateway owes a refusal of these tokens of one person: marks each row, with what else `change` writes to it, queues the call
 * (a gateway call cannot run inside a mutation) and wakes the shard to look again. The one way for a caller outside this file, so none
 * goes without the wake; the sweep ({@link redriveOwedRevokes}) queues again and arms a wake of its own.
 */
export const oweGatewayRevoke = async (
    ctx: Pick<MutationCtx, "db">,
    rows: ReadonlyArray<Token>,
    now: number,
    change?: (row: Token) => Partial<Pick<Token, "heldUntil" | "revokedAt" | "state">>,
): Promise<void> => {
    for (const row of rows) {
        await patchRow(ctx.db, "acpGatewayTokens", row, { ...change?.(row), revokePendingSince: now });
        await queueGatewayRevoke(row);
    }

    if (rows[0]) {
        await noteOwedRevoke(ctx, rows[0].userId, now);
    }
};

/** The gateway has refused the token: its budget counts for the settle window more, never past what it already held. */
export const settleGatewayRevoke = async (ctx: Pick<MutationCtx, "db">, row: Token, now: number): Promise<void> => {
    await patchRow(ctx.db, "acpGatewayTokens", row, { heldUntil: Math.min(row.heldUntil, now + SETTLE_WINDOW_MS), revokePendingSince: undefined });
};

/**
 * Revokes rows of one person: the live ones a read returned, as those of whatever it was asked for. A row's budget stays held until the gateway
 * has been told (`markGatewayRevoked`) and the settle window has passed, except a token that was still pending: nobody was ever given it. If the
 * gateway stays down the token ends at its own expiry.
 */
export const revokeAll = async (ctx: Pick<MutationCtx, "db">, rows: Token[], now: number): Promise<number> => {
    await oweGatewayRevoke(
        ctx,
        rows.filter((row) => row.state !== "revoked"),
        now,
        (row) => {
            return { ...(row.state === "pending" && { heldUntil: now }), revokedAt: now, state: "revoked" };
        },
    );

    return rows.length;
};

/**
 * A session's identity is its device and the desktop's id for it (`acpSessions.by_deviceId_hostSessionId`): two computers may both name a
 * session `s1`, and one's end must not take the other's token. Revokes the session's live tokens.
 */
export const revokeTokensOfSession = async (
    ctx: Pick<MutationCtx, "db">,
    session: { deviceId: Id<"devices">; hostSessionId: string; userId: string },
    now: number,
): Promise<number> => {
    const { page } = await ctx.db.acpGatewayTokens.findMany({
        limit: MAX_LIVE_ROWS,
        where: {
            deviceId: session.deviceId,
            expiresAt: { gt: now },
            hostSessionId: session.hostSessionId,
            state: { in: ["active", "pending"] },
            userId: session.userId,
        },
    });

    return await revokeAll(ctx, page, now);
};

/** An expired token is refused anyway, so it is left as it is: the work is bounded by the tokens that are live. */
const revokeEvery = async (
    ctx: Pick<MutationCtx, "db">,
    whose: { deviceId: Id<"devices"> } | { organizationId?: string; userId: string },
    now: number,
): Promise<number> => {
    let revoked = 0;

    // Each pass revokes what it read, so the next one reads what is left: no cursor over a set that shrinks as it is walked.
    for (;;) {
        const { page } = await ctx.db.acpGatewayTokens.findMany({
            limit: MAX_LIVE_ROWS,
            where: { ...whose, expiresAt: { gt: now }, state: { in: ["active", "pending"] } },
        });

        if (page.length === 0) {
            return revoked;
        }

        revoked += await revokeAll(ctx, page, now);
    }
};

/** Every live token of one device (a computer, or a server), revoked: the device was unpaired or removed. */
export const revokeTokensOfDevice = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, now: number): Promise<number> =>
    await revokeEvery(ctx, { deviceId }, now);

/** Every live token a member holds in one organization, revoked: they are no longer allowed to run agents there. */
export const revokeTokensOfMember = async (ctx: Pick<MutationCtx, "db">, userId: string, organizationId: string, now: number): Promise<number> =>
    await revokeEvery(ctx, { organizationId, userId }, now);

/** Every live token a person holds, in any organization, revoked: the account was suspended. */
export const revokeTokensOfUser = async (ctx: Pick<MutationCtx, "db">, userId: string, now: number): Promise<number> => await revokeEvery(ctx, { userId }, now);

/**
 * The usage report of a call a token made was applied: adds what was deducted to that token's tally (`reportedCredits`). The reference comes from
 * the gateway's report, so it counts only for a row of the same member and organization the deduction was made for.
 */
export const addReportedCredits = async (
    ctx: Pick<MutationCtx, "db">,
    report: { credits: number; organizationId: string; tokenRef: string; userId: string },
): Promise<void> => {
    const id = ctx.db.normalizeId("acpGatewayTokens", report.tokenRef);
    const row = id === null ? null : await ctx.db.acpGatewayTokens.findFirst({ where: { _id: id } });

    if (row?.userId === report.userId && row.organizationId === report.organizationId) {
        await patchRow(ctx.db, "acpGatewayTokens", row, { reportedCredits: addCredits(row.reportedCredits, report.credits) });
    }
};

/** Deletes a few of the member's rows whose tokens expired more than {@link LEDGER_RETENTION_MS} ago: the gateway refuses them whatever its row says. */
export const pruneLedger = async (ctx: Pick<MutationCtx, "db">, userId: string, now: number): Promise<void> => {
    const { page } = await ctx.db.acpGatewayTokens.findMany({
        limit: PRUNE_PER_MINT,
        orderBy: [{ expiresAt: "asc" }],
        where: { expiresAt: { lt: now - LEDGER_RETENTION_MS }, userId },
    });

    for (const row of page) {
        await ctx.db.delete("acpGatewayTokens", row._id);
    }
};

/**
 * The shard sweep: queues the gateway's refusal again for each token whose revoke the gateway has not acknowledged {@link REDRIVE_AFTER_MS} after
 * it was queued last. The queue gives a job three deliveries, so a gateway that stays down longer would otherwise leave the token usable until
 * its expiry while the unpair reported success. Wakes the shard for the next look while anything is owed, so it ends with the gateway's
 * answer or the token's expiry (an expired token is refused anyway). `nextWakeAt` is that look, for the tick, whose own re-arming could
 * otherwise put a later time in its place.
 */
export const redriveOwedRevokes = async (ctx: Pick<MutationCtx, "db">, now: number): Promise<{ nextWakeAt?: number; queued: number }> => {
    const { page } = await ctx.db.acpGatewayTokens.findMany({
        limit: REDRIVE_PER_SWEEP,
        orderBy: [{ revokePendingSince: "asc" }],
        where: { expiresAt: { gt: now }, revokePendingSince: { lte: now - REDRIVE_AFTER_MS }, state: "revoked" },
    });

    for (const row of page) {
        await ctx.db.patch("acpGatewayTokens", row._id, { revokePendingSince: now });
        await queueGatewayRevoke(row);
    }

    const { page: owed } = await ctx.db.acpGatewayTokens.findMany({
        limit: 1,
        orderBy: [{ revokePendingSince: "asc" }],
        where: { expiresAt: { gt: now }, revokePendingSince: { gt: 0 }, state: "revoked" },
    });

    if (owed[0]?.revokePendingSince === undefined) {
        return { queued: page.length };
    }

    await noteOwedRevoke(ctx, owed[0].userId, owed[0].revokePendingSince);

    return { nextWakeAt: owed[0].revokePendingSince + REDRIVE_AFTER_MS, queued: page.length };
};
