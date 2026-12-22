/**
 * Background renewal of connector sign-ins, so a token is fresh before a run needs it.
 *
 * A grant is renewed only when a run touches it today: one idle for weeks with a rotating refresh token dies on its first use.
 * Every shard's housekeeping pass (`sweepConnectorRefresh`, `lib/shard-housekeeping.ts`) picks up the grants about to expire
 * and queues one job per pass; the job (`refreshDueGrants`) calls the SAME `obtainAccessToken` a run calls, so the
 * compare-and-set on the stored ciphertext is shared: when a run and the sweep refresh one grant at once, the exchange that
 * loses re-reads the row and takes the winner's pair, and the refresh token is never spent twice.
 *
 * - **Which grants** (`isDueForBackgroundRefresh`): connected, holding a refresh token, expiring within 30 minutes (or already
 *   expired), used by a run (or connected) in the last 14 days, not picked up in the last 15 minutes. At most 50 a pass.
 * - **Picked up** means `refreshAttemptedAt` is stamped in the sweep's own transaction, before the job is queued: the stamp is
 *   the claim, so a redelivered job, a second pass or a failed attempt waits. The job re-reads every grant first and does
 *   nothing for one a run has since renewed.
 * - **`invalid_grant`** marks the grant `expired` and writes one inbox notice (`connector_sign_in`; the title is the connector's
 *   own name, never a chat title; the dedupe key holds the grant and its connection time, so a grant signed in again can be
 *   told about again). A transient failure changes nothing: the old token is used while it lives.
 * - Behind the PostHog flag `connector-refresh-sweep` (off unless it is on for the person). A mutation cannot read the flag, so
 *   the job does: with the flag off it defers the grants it was handed for six hours (`deferGrants`), which is all an off flag
 *   costs a person with a due grant. No token, URL or provider error text is logged, stored or sent; logs carry counts.
 */
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { notify } from "../notifications/notify";
import { isFeatureFlagEnabled } from "../lib/feature-flag";
import { enqueueJob } from "../lib/job-queue";
import { toolsLogger } from "../lib/logger";
import { patchRow } from "../lib/patch";
import { currentUserShard } from "../lib/shard-context";
import type { GrantRecord } from "./lib/grant-runtime";
import { needsRefresh, obtainAccessToken } from "./lib/grant-runtime";
import type { OAuthFetch } from "./lib/mcp-oauth";
import { defaultOAuthFetch } from "./lib/mcp-oauth";
import { deferredAttemptAt, isDueForBackgroundRefresh, REFRESH_AHEAD_MS, REFRESH_BATCH } from "./lib/refresh-timing";
import type { GrantRef } from "./lib/validators";
import { vConnectorStatus, vGrantRef, vOAuthClientRecord } from "./lib/validators";

export const CONNECTOR_REFRESH_FLAG = "connector-refresh-sweep";

/** Fixed, so no provider text is stored with the grant. */
const SIGNED_OUT_ERROR = "The provider revoked this connection; reconnect it";

/**
 * After the provider refuses a refresh token, how long to wait before believing it. A run that exchanged the same token a
 * moment earlier has the provider's new pair but may not have written it yet, and its stored ciphertext is what the loser
 * re-reads; this lets that write land first.
 */
const SETTLE_MS = 3000;

/** Grants refreshed side by side in one job. */
const JOB_CONCURRENCY = 5;

const CONNECTOR_SETTINGS_LINK = "/dashboard/settings/connectors";
const MCP_SETTINGS_LINK = "/dashboard/settings/chat/mcp";

type Pickup = { ref: GrantRef; sortKey: number } & (
    | { row: Doc<"userConnectors">; table: "userConnectors" }
    | { row: Doc<"mcpServerGrants">; table: "mcpServerGrants" }
);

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
                    return { ref: { id: row._id, table: "userConnectors" }, row, sortKey: row.tokenExpiresAt ?? 0, table: "userConnectors" };
                }),
            ...servers
                .filter((row) => isDueForBackgroundRefresh(row, ctx.now))
                .map((row): Pickup => {
                    return { ref: { id: row._id, table: "mcpServerGrants" }, row, sortKey: row.tokenExpiresAt ?? 0, table: "mcpServerGrants" };
                }),
        ]
            .toSorted((a, b) => a.sortKey - b.sortKey)
            .slice(0, REFRESH_BATCH);

        if (due.length === 0) {
            return null;
        }

        for (const pickup of due) {
            if (pickup.table === "userConnectors") {
                await patchRow(ctx.db, "userConnectors", pickup.row, { refreshAttemptedAt: ctx.now });
            } else {
                await patchRow(ctx.db, "mcpServerGrants", pickup.row, { refreshAttemptedAt: ctx.now });
            }
        }

        try {
            await enqueueJob(
                internal.connectors.refresh_sweep.refreshDueGrants,
                { grants: due.map((pickup) => pickup.ref), userId },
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
    lastUsedAt: v.optional(v.number()),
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
            ...(row.lastUsedAt !== undefined && { lastUsedAt: row.lastUsedAt }),
            oauthClient: row.oauthClient,
            ref: grant,
            status: row.status,
            ...(row.tokenExpiresAt !== undefined && { tokenExpiresAt: row.tokenExpiresAt }),
        };
    });

/**
 * The provider refused the refresh token: mark the grant expired and tell the person once. Only while the row still holds the
 * ciphertext the refresh failed from, so a grant a run has renewed, or the person has signed in again, is left alone.
 */
export const markGrantSignedOut = internalMutation
    .input({ expectedEncryptedTokens: v.string(), grant: vGrantRef })
    .output(v.boolean())
    .mutation(async ({ args: { expectedEncryptedTokens, grant }, ctx }) => {
        const row = await ctx.db.get(grant.table, grant.id as Id<typeof grant.table>);

        if (!row || row.status !== "connected" || row.encryptedTokens !== expectedEncryptedTokens) {
            return false;
        }

        let name: string;

        if (grant.table === "userConnectors") {
            const connector = row as Doc<"userConnectors">;
            let definition: { name: string } | null = null;

            try {
                definition = await ctx.db.connectorDefinitions.findFirst({ where: { _id: connector.connectorDefinitionId } });
            } catch {
                // The catalog is global storage; a failed read costs the notice its name, never the sign-out.
            }

            name = definition?.name ?? "A connector";
            await patchRow(ctx.db, "userConnectors", connector, { lastError: SIGNED_OUT_ERROR, status: "expired" });
        } else {
            const server = row as Doc<"mcpServerGrants">;

            name = server.serverName;
            await patchRow(ctx.db, "mcpServerGrants", server, { lastError: SIGNED_OUT_ERROR, status: "expired" });
        }

        await notify(ctx, {
            dedupeKey: `connector-sign-in:${grant.table}:${grant.id}:${row.connectedAt}`,
            link: grant.table === "userConnectors" ? CONNECTOR_SETTINGS_LINK : MCP_SETTINGS_LINK,
            title: name,
            type: "connector_sign_in",
            userId: row.userId,
        });

        return true;
    });

export type BackgroundRefreshResult = "refreshed" | "signed_out" | "skipped" | "transient";

type RefreshCtx = Parameters<typeof obtainAccessToken>[0];

interface BackgroundRefreshOptions {
    fetchImpl?: OAuthFetch;
    /** The pause before a refusal is believed (a test passes its own, so nothing really waits). */
    settle?: () => Promise<void>;
}

const settleForInFlightWrite = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, SETTLE_MS);
    });
};

/**
 * Renews one grant the way a run would, if it still needs it. `refreshed` includes a grant a run renewed while this waited
 * (the loser of the compare-and-set takes the winner's pair); `transient` changes nothing.
 */
export const refreshGrantInBackground = async (ctx: RefreshCtx, grant: GrantRef, options: BackgroundRefreshOptions = {}): Promise<BackgroundRefreshResult> => {
    const fetchImpl = options.fetchImpl ?? defaultOAuthFetch;
    const stored = await ctx.runQuery(internal.connectors.refresh_sweep.getGrantForRefresh, { grant });

    if (!stored || stored.status !== "connected" || !stored.hasRefreshToken || !needsRefresh(stored.tokenExpiresAt, Date.now(), REFRESH_AHEAD_MS)) {
        return "skipped";
    }

    const record: GrantRecord = {
        encryptedTokens: stored.encryptedTokens,
        ...(stored.lastUsedAt !== undefined && { lastUsedAt: stored.lastUsedAt }),
        oauthClient: stored.oauthClient,
        ref: stored.ref,
        ...(stored.tokenExpiresAt !== undefined && { tokenExpiresAt: stored.tokenExpiresAt }),
    };
    const outcome = await obtainAccessToken(ctx, record, fetchImpl, { skewMs: REFRESH_AHEAD_MS });

    if ("accessToken" in outcome) {
        return outcome.stale ? "transient" : "refreshed";
    }

    // Only the provider's refusal signs a person out; credentials we cannot read (a bad key on this deploy) are not theirs to fix.
    if (!outcome.expired || !outcome.revoked) {
        return "transient";
    }

    // A refusal is believed only once the stored pair has had time to change under it (see SETTLE_MS); the write below
    // then applies only if the row still holds the ciphertext this refresh failed from.
    await (options.settle ?? settleForInFlightWrite)();

    return (await ctx.runMutation(internal.connectors.refresh_sweep.markGrantSignedOut, { expectedEncryptedTokens: stored.encryptedTokens, grant }))
        ? "signed_out"
        : "skipped";
};

/** The flag is off: keep these grants out of the sweep for a while. Only a grant that still waits on the sweep is touched. */
export const deferGrants = internalMutation
    .input({ grants: v.array(vGrantRef) })
    .output(v.null())
    .mutation(async ({ args: { grants }, ctx }) => {
        for (const grant of grants) {
            const row = await ctx.db.get(grant.table, grant.id as Id<typeof grant.table>);

            if (row?.status === "connected") {
                if (grant.table === "userConnectors") {
                    await patchRow(ctx.db, "userConnectors", row as Doc<"userConnectors">, { refreshAttemptedAt: deferredAttemptAt(ctx.now) });
                } else {
                    await patchRow(ctx.db, "mcpServerGrants", row as Doc<"mcpServerGrants">, { refreshAttemptedAt: deferredAttemptAt(ctx.now) });
                }
            }
        }

        return null;
    });

/** One delivery of the queued job: the flag first, then each grant, a few at a time. Safe to deliver twice: every grant is re-read first. */
export const runRefreshJob = async (
    ctx: RefreshCtx,
    { grants, userId }: { grants: GrantRef[]; userId: string },
    options: { flagEnabled?: (flag: string, userId: string) => Promise<boolean> } & BackgroundRefreshOptions = {},
): Promise<{ refreshed: number; signedOut: number; skipped: number; transient: number }> => {
    const counts = { refreshed: 0, signedOut: 0, skipped: 0, transient: 0 };

    if (!(await (options.flagEnabled ?? isFeatureFlagEnabled)(CONNECTOR_REFRESH_FLAG, userId))) {
        await ctx.runMutation(internal.connectors.refresh_sweep.deferGrants, { grants });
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
    .input({ grants: v.array(vGrantRef), userId: v.string() })
    .output(v.object({ refreshed: v.number(), signedOut: v.number(), skipped: v.number(), transient: v.number() }))
    .action(async ({ args, ctx }) => await runRefreshJob(ctx, args));
