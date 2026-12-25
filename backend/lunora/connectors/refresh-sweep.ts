/**
 * Background renewal of connector sign-ins, so a token is fresh before a run needs it.
 *
 * A grant is renewed only when a run touches it today: one idle for weeks with a rotating refresh token dies on its first use.
 * Every shard's housekeeping pass (`sweepConnectorRefresh`, `lib/shard-housekeeping.ts`) picks up the grants about to expire
 * and queues one job per pass; the job (`refreshDueGrants`) calls the SAME `obtainAccessToken` a run calls. Whoever sends a
 * grant's refresh token first holds its lease (`claimRefreshLease`): a run and the sweep never both send it, so a provider that
 * rotates the token, or revokes the grant for a reused one, cannot be raced. The other caller takes the stored pair, or uses its
 * own token while that lives. What remains is a holder that dies between the provider's answer and the write that stores it,
 * which a run suffers equally.
 *
 * Cadence: an active shard is swept every ten minutes, an idle one daily for 30 days. The aim is to keep the REFRESH token
 * alive for a person who has gone quiet (a pass finds an expired access token as readily as an expiring one), not to keep every
 * access token fresh between passes: a run renews its own on use.
 *
 * - **Which grants** (`isDueForBackgroundRefresh`): connected, holding a refresh token, expiring within 30 minutes (or already
 *   expired), used by a run (or connected) in the last 14 days, not picked up in the last 15 minutes. At most 50 a pass.
 * - **Picked up** means `refreshAttemptedAt` is stamped in the sweep's own transaction, before the job is queued: the stamp is
 *   the claim, so a redelivered job, a second pass or a failed attempt waits. The job re-reads every grant first and does
 *   nothing for one a run has since renewed.
 * - **A grant the provider says is over** (`lib/mcp-oauth.ts#refusalOf`: `invalid_grant` and what others call it), or refuses to renew for a day
 *   (`lib/refresh-timing.ts#isRefusedForGood`), marks the grant `expired` and writes one inbox notice (`connector_sign_in`; the title is the connector's
 *   own name, never a chat title; the dedupe key holds the grant and its connection time, so a grant signed in again can be
 *   told about again). A transient failure changes nothing: the old token is used while it lives.
 * - Behind the PostHog flag `connector-refresh-sweep` (off unless it is on for the person). A mutation cannot read the flag, so
 *   the job does: with the flag off it defers the grants it was handed for six hours (`deferGrants`), which is all an off flag
 *   costs a person with a due grant. No token, URL or provider error text is logged, stored or sent; logs carry counts.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { notify } from "../notifications/notify";
import { isFeatureFlagEnabled } from "../lib/feature-flag";
import { enqueueJob } from "../lib/job-queue";
import { toolsLogger } from "../lib/logger";
import { patchRow } from "../lib/patch";
import { currentUserShard } from "../lib/shard-context";
import type { DroppedPair, GrantRecord } from "./lib/grant-runtime";
import { needsRefresh, NOT_REVOKED, NOT_SAVED, obtainAccessToken, retryLater, revokeStoredGrant, saveRenewedPair } from "./lib/grant-runtime";
import type { OAuthFetch } from "./lib/mcp-oauth";
import { defaultOAuthFetch } from "./lib/mcp-oauth";
import { deferredAttemptAt, isDueForBackgroundRefresh, isRefreshableStatus, REFRESH_AHEAD_MS, REFRESH_BATCH } from "./lib/refresh-timing";
import type { GrantRef } from "./lib/validators";
import { vConnectorStatus, vGrantRef, vGrantServer, vOAuthClientRecord } from "./lib/validators";

export const CONNECTOR_REFRESH_FLAG = "connector-refresh-sweep";

/** Fixed, so no provider text is stored with the grant. */
const SIGNED_OUT_ERROR = "The provider revoked this connection; reconnect it";

/** Grants refreshed side by side in one job. */
const JOB_CONCURRENCY = 5;

const CONNECTOR_SETTINGS_LINK = "/dashboard/settings/connectors";
const MCP_SETTINGS_LINK = "/dashboard/settings/chat/mcp";

type Pickup = { ref: GrantRef; row: Doc<"mcpServerGrants"> | Doc<"userConnectors"> };

/**
 * Housekeeping sweep (`shardSweeps()`): stamps and queues the grants of this shard's user that are due. Reads this user's own
 * grant rows only; the network work is the queued job.
 */
export const sweepConnectorRefresh = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (!userId) {
            return null;
        }

        const [connectors, servers] = await Promise.all([
            ctx.db
                .query("userConnectors")
                .withIndex("by_user_and_definition", (q) => q.eq("userId", userId))
                .collect(),
            ctx.db
                .query("mcpServerGrants")
                .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
                .collect(),
        ]);
        const due: Pickup[] = [
            ...connectors
                .filter((row) => isDueForBackgroundRefresh(row, ctx.now))
                .map((row): Pickup => {
                    return { ref: { id: row._id, table: "userConnectors" }, row };
                }),
            ...servers
                .filter((row) => isDueForBackgroundRefresh(row, ctx.now))
                .map((row): Pickup => {
                    return { ref: { id: row._id, table: "mcpServerGrants" }, row };
                }),
        ]
            .toSorted((a, b) => (a.row.tokenExpiresAt ?? 0) - (b.row.tokenExpiresAt ?? 0))
            .slice(0, REFRESH_BATCH);

        if (due.length === 0) {
            return null;
        }

        for (const pickup of due) {
            await patchRow(ctx.db, pickup.ref.table, pickup.row, { refreshAttemptedAt: ctx.now });
        }

        try {
            await enqueueJob(
                internal.connectors.refresh_sweep.refreshDueGrants,
                { grants: due.map((pickup) => pickup.ref), pickedAt: ctx.now, userId },
                { once: { jobId: `connector-refresh:${userId}:${ctx.now}`, userId } },
            );
        } catch (error) {
            // The stamps hold the grants back for one retry interval; the next pass queues them again.
            toolsLogger.warn(`[connectors] the refresh job could not be queued: ${error instanceof Error ? error.message : String(error)}`);
        }

        return null;
    });

const vRefreshRecord = v.object({
    encryptedTokens: v.string(),
    hasRefreshToken: v.boolean(),
    oauthClient: vOAuthClientRecord,
    ref: vGrantRef,
    status: vConnectorStatus,
    tokenExpiresAt: v.optional(v.number()),
});

/** The grant as it is stored now, for the job to refresh from; `null` once it is gone or has no credentials. */
export const getGrantForRefresh = internalQuery
    .input({ grant: vGrantRef })
    .output(v.union(vRefreshRecord, v.null()))
    .query(async ({ args: { grant }, ctx }) => {
        const row = await ctx.db.get(grant.table, grant.id as Id<typeof grant.table>);

        if (!row?.encryptedTokens || !row.oauthClient) {
            return null;
        }

        return {
            encryptedTokens: row.encryptedTokens,
            hasRefreshToken: row.hasRefreshToken === true,
            oauthClient: row.oauthClient,
            ref: grant,
            status: row.status,
            ...(row.tokenExpiresAt !== undefined && { tokenExpiresAt: row.tokenExpiresAt }),
        };
    });

/** The connector's catalog name for its notice. The catalog is global storage: a failed read costs the notice its name, never the sign-out. */
const connectorName = async (ctx: { db: MutationCtx["db"] }, row: Doc<"userConnectors">): Promise<string> => {
    try {
        const definition = await ctx.db.connectorDefinitions.findFirst({ where: { _id: row.connectorDefinitionId } });

        return definition?.name ?? "A connector";
    } catch {
        return "A connector";
    }
};

/**
 * The provider refused the refresh token: mark the grant expired and tell the person once. Only while the row still holds the
 * ciphertext the refresh failed from, so a grant a run has renewed, or the person has signed in again, is left alone. A run
 * that marked it expired first changes nothing here, and the person is still told (the dedupe key makes it once).
 */
export const markGrantSignedOut = internalMutation
    .input({ expectedEncryptedTokens: v.string(), grant: vGrantRef })
    .output(v.boolean())
    .mutation(async ({ args: { expectedEncryptedTokens, grant }, ctx }) => {
        const row = await ctx.db.get(grant.table, grant.id as Id<typeof grant.table>);

        if (!row || row.status === "disconnected" || row.encryptedTokens !== expectedEncryptedTokens) {
            return false;
        }

        if (row.status !== "expired") {
            await patchRow(ctx.db, grant.table, row, { lastError: SIGNED_OUT_ERROR, status: "expired" });
        }

        const name = "serverName" in row ? row.serverName : await connectorName(ctx, row);

        await notify(ctx, {
            dedupeKey: `connector-sign-in:${grant.table}:${grant.id}:${row.connectedAt}`,
            link: grant.table === "userConnectors" ? CONNECTOR_SETTINGS_LINK : MCP_SETTINGS_LINK,
            title: name,
            type: "connector_sign_in",
            userId: row.userId,
        });

        return true;
    });

/**
 * Saves a renewed pair whose save failed where it was renewed (`lib/grant-runtime.ts#keepRefreshed`), and queues the next try itself: the queue's own
 * few redeliveries end too soon. A second delivery finds the pair stored and changes nothing. Carries ciphertext only.
 */
export const saveRenewedPairLater = internalAction
    .input({
        attempt: v.number(),
        encryptedTokens: v.string(),
        expectedEncryptedTokens: v.string(),
        grant: vGrantRef,
        oauthClient: vOAuthClientRecord,
        server: v.optional(vGrantServer),
        tokenExpiresAt: v.optional(v.number()),
    })
    .output(v.null())
    .action(async ({ args: { attempt, ...pair }, ctx }) => {
        try {
            await saveRenewedPair(ctx, pair);
        } catch {
            await retryLater(NOT_SAVED, attempt, async (next, delayMs) => {
                await enqueueJob(internal.connectors.refresh_sweep.saveRenewedPairLater, { ...pair, attempt: next }, { delayMs });
            });
        }

        return null;
    });

/**
 * Revokes a pair that was dropped without being revoked, and queues the next try when the provider did not take it. Not once the person has signed in
 * again: that can be minutes after the drop, and a provider may end the new sign-in with the old pair. Carries ciphertext only.
 */
export const revokePairLater = internalAction
    .input({ attempt: v.number(), encryptedTokens: v.string(), grant: vGrantRef, oauthClient: vOAuthClientRecord, server: v.optional(vGrantServer) })
    .output(v.null())
    .action(async ({ args: { attempt, ...pair }, ctx }) => {
        await revokeDropped(ctx, pair, attempt);

        return null;
    });

/** The body of {@link revokePairLater}; a test hands it a fetch of its own. */
export const revokeDropped = async (ctx: Pick<ActionCtx, "runQuery">, pair: DroppedPair, attempt: number, fetchImpl?: OAuthFetch): Promise<void> => {
    const { encryptedTokens, grant, oauthClient, server } = pair;

    if (await ctx.runQuery(internal.connectors.store.grantIsSignedInAgain, { grant, ...(server && { server }) })) {
        toolsLogger.info("[connectors] a dropped pair is left to expire: the person has signed in again");

        return;
    }

    if (!(await revokeStoredGrant(encryptedTokens, oauthClient, fetchImpl))) {
        await retryLater(NOT_REVOKED, attempt, async (next, delayMs) => {
            await enqueueJob(internal.connectors.refresh_sweep.revokePairLater, { ...pair, attempt: next }, { delayMs });
        });
    }
};

export type BackgroundRefreshResult = "refreshed" | "signed_out" | "skipped" | "transient";

type RefreshCtx = Parameters<typeof obtainAccessToken>[0];

interface BackgroundRefreshOptions {
    fetchImpl?: OAuthFetch;
    /** The pause while another caller's exchange finishes (a test passes its own, so nothing really waits). */
    sleep?: (ms: number) => Promise<void>;
}

/**
 * Renews one grant the way a run would, if it still needs it. `refreshed` includes a grant a run renewed first (this takes its
 * pair); `transient` changes nothing, as when a run holds the exchange and the grant's own token still lives.
 */
export const refreshGrantInBackground = async (ctx: RefreshCtx, grant: GrantRef, options: BackgroundRefreshOptions = {}): Promise<BackgroundRefreshResult> => {
    const fetchImpl = options.fetchImpl ?? defaultOAuthFetch;
    const stored = await ctx.runQuery(internal.connectors.refresh_sweep.getGrantForRefresh, { grant });

    if (!stored || !isRefreshableStatus(stored.status) || !stored.hasRefreshToken || !needsRefresh(stored.tokenExpiresAt, Date.now(), REFRESH_AHEAD_MS)) {
        return "skipped";
    }

    const record: GrantRecord = {
        encryptedTokens: stored.encryptedTokens,
        oauthClient: stored.oauthClient,
        ref: stored.ref,
        ...(stored.tokenExpiresAt !== undefined && { tokenExpiresAt: stored.tokenExpiresAt }),
    };
    const outcome = await obtainAccessToken(ctx, record, fetchImpl, { skewMs: REFRESH_AHEAD_MS, ...(options.sleep && { sleep: options.sleep }) });

    if ("accessToken" in outcome) {
        return outcome.stale ? "transient" : "refreshed";
    }

    // Only the provider's refusal signs a person out; credentials we cannot read (a bad key on this deploy) are not theirs to fix.
    if (!outcome.revoked) {
        return "transient";
    }

    // The refusal came from the one exchange the lease allowed, so it is the provider's. The write applies only while the row
    // still holds the ciphertext this refresh failed from.
    return (await ctx.runMutation(internal.connectors.refresh_sweep.markGrantSignedOut, { expectedEncryptedTokens: stored.encryptedTokens, grant }))
        ? "signed_out"
        : "skipped";
};

/**
 * The flag is off: keep these grants out of the sweep for a while. Only a grant still carrying the stamp the sweep put on it
 * (`pickedAt`) is touched, so one signed in again since, which starts over, is not held back.
 */
export const deferGrants = internalMutation
    .input({ grants: v.array(vGrantRef), pickedAt: v.number() })
    .output(v.null())
    .mutation(async ({ args: { grants, pickedAt }, ctx }) => {
        for (const grant of grants) {
            const row = await ctx.db.get(grant.table, grant.id as Id<typeof grant.table>);

            if (row && isRefreshableStatus(row.status) && row.refreshAttemptedAt === pickedAt) {
                await patchRow(ctx.db, grant.table, row, { refreshAttemptedAt: deferredAttemptAt(ctx.now) });
            }
        }

        return null;
    });

/** One delivery of the queued job: the flag first, then each grant, a few at a time. Safe to deliver twice: every grant is re-read first. */
export const runRefreshJob = async (
    ctx: RefreshCtx,
    { grants, pickedAt, userId }: { grants: GrantRef[]; pickedAt: number; userId: string },
    options: { flagEnabled?: (flag: string, userId: string) => Promise<boolean> } & BackgroundRefreshOptions = {},
): Promise<{ refreshed: number; signedOut: number; skipped: number; transient: number }> => {
    const counts = { refreshed: 0, signedOut: 0, skipped: 0, transient: 0 };

    if (!(await (options.flagEnabled ?? isFeatureFlagEnabled)(CONNECTOR_REFRESH_FLAG, userId))) {
        await ctx.runMutation(internal.connectors.refresh_sweep.deferGrants, { grants, pickedAt });
        counts.skipped = grants.length;

        return counts;
    }

    for (let index = 0; index < grants.length; index += JOB_CONCURRENCY) {
        const results = await Promise.all(
            grants.slice(index, index + JOB_CONCURRENCY).map(async (grant): Promise<BackgroundRefreshResult> => {
                try {
                    return await refreshGrantInBackground(ctx, grant, options);
                } catch {
                    // A failure here is one grant's: the stamp already holds it back, and the others go on.
                    return "transient";
                }
            }),
        );

        for (const result of results) {
            if (result === "signed_out") {
                counts.signedOut += 1;
            } else {
                counts[result] += 1;
            }
        }
    }

    toolsLogger.info(
        `[connectors] background refresh: ${counts.refreshed} renewed, ${counts.signedOut} signed out, ${counts.transient} failed, ${counts.skipped} skipped`,
    );

    return counts;
};

export const refreshDueGrants = internalAction
    .input({ grants: v.array(vGrantRef), pickedAt: v.number(), userId: v.string() })
    .output(v.object({ refreshed: v.number(), signedOut: v.number(), skipped: v.number(), transient: v.number() }))
    .action(async ({ args, ctx }) => await runRefreshJob(ctx, args));
