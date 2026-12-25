/**
 * Turning stored connector grants into live MCP server configs.
 *
 * Runs in actions only (it decrypts, and it may call a token endpoint). The
 * agent's tool builder calls {@link getConnectorMcpServers}; each connected
 * connector becomes an `MCPServerConfig` carrying a bearer token and its slug,
 * and from there it takes the ordinary MCP path — descriptors, permission keys
 * (`connector:<slug>:<tool>`), approval — with nothing connector-specific.
 */
import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import type { MCPServerConfig, MCPServerOAuth } from "../../chat/lib/mcp-tools";
import { enqueueJob } from "../../lib/job-queue";
import { toolsLogger } from "../../lib/logger";
import { readEnvOAuthClient } from "./client-config";
import type { OAuthClient, OAuthFetch } from "./mcp-oauth";
import { canRevokeGrant, defaultOAuthFetch, OAuthError, refreshAccessToken, refusalOf, revokeGrant } from "./mcp-oauth";
import type { ConnectorTokens } from "./token-crypto";
import { decryptConnectorSecret, decryptConnectorTokens, encryptConnectorTokens } from "./token-crypto";
import { LAST_USED_WRITE_INTERVAL_MS, LATE_RETRY_MS, LEASE_POLL_MS, LEASE_POLLS, SAVE_RETRY_MS } from "./refresh-timing";
import type { GrantRef, GrantServer, StoredOAuthClient } from "./validators";

export type { StoredOAuthClient } from "./validators";

/** Refresh this long before expiry, so a token does not lapse mid-run. */
export const REFRESH_SKEW_MS = 5 * 60 * 1000;

/** The client to authenticate a token request with. An env client's secret is read fresh, so rotating it needs no migration. */
export const resolveOAuthClient = async (record: StoredOAuthClient): Promise<OAuthClient> => {
    if (record.clientSource === "env") {
        const env = record.clientEnvPrefix ? readEnvOAuthClient(record.clientEnvPrefix) : null;

        return {
            clientId: record.clientId,
            ...(env?.clientSecret && { clientSecret: env.clientSecret }),
            tokenEndpointAuthMethod: record.tokenEndpointAuthMethod,
        };
    }

    const clientSecret = record.encryptedClientSecret ? await decryptConnectorSecret(record.encryptedClientSecret) : undefined;

    return { clientId: record.clientId, ...(clientSecret && { clientSecret }), tokenEndpointAuthMethod: record.tokenEndpointAuthMethod };
};

export const needsRefresh = (tokenExpiresAt: number | undefined, now: number, skewMs: number = REFRESH_SKEW_MS): boolean =>
    tokenExpiresAt !== undefined && tokenExpiresAt - now < skewMs;

/** What refreshing needs: which row (in either grant table) and its token columns. */
export interface GrantRecord {
    encryptedTokens: string;
    lastUsedAt?: number;
    oauthClient: StoredOAuthClient;
    ref: GrantRef;
    tokenExpiresAt?: number;
}

export interface ConnectorGrant extends GrantRecord {
    hasRefreshToken: boolean;
    mcpProtocol: "http" | "sse";
    mcpUrl: string;
    name: string;
    slug: string;
}

/**
 * A token comes with the ciphertext of the pair that produced it (`encryptedTokens`): what a later refusal of that token is a
 * verdict about, so a status write for it applies only while the row still holds exactly that pair. `stale` marks the token of a
 * grant whose refresh failed for a transient reason: usable while it lives, but not renewed.
 */
export type RefreshOutcome = { accessToken: string; encryptedTokens: string; stale?: true } | { error: string; expired: boolean; revoked?: true };

export interface ObtainOptions {
    force?: boolean;
    /** Refresh when the token expires within this long (default {@link REFRESH_SKEW_MS}); the background refresh passes a wider window. */
    skewMs?: number;
    /** The pause while another caller's exchange finishes (a test passes its own, so nothing really waits). */
    sleep?: (ms: number) => Promise<void>;
    /** Record that a run took this grant's token (`lastUsedAt`). Set by the paths a run uses, never by the background refresh. */
    touch?: boolean;
}

/**
 * A usable access token for `grant`, refreshing it first when it is about to
 * expire. The refreshed pair is written through a compare-and-set, and when the
 * provider says the grant is over (`refusalOf`, or refused for a day: `isRefusedForGood`)
 * the row is re-read before the grant is declared expired —
 * with a rotating provider, a concurrent run may have refreshed first and
 * invalidated the refresh token this run held.
 *
 * `force` refreshes whatever the clock says — the server just refused the
 * token — and never falls back to the token it refused.
 *
 * The background refresh (`connectors/refresh-sweep.ts`) calls this same function. Before the refresh token is sent, the caller
 * claims the grant's lease (`claimRefreshLease`): a caller that does not get it never sends the token, so a run and the sweep
 * cannot both spend one rotating refresh token. It takes the pair the holder stores, or, while its own token lives, uses that.
 */
export const obtainAccessToken = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    grant: GrantRecord,
    fetchImpl: OAuthFetch = defaultOAuthFetch,
    options: ObtainOptions = {},
): Promise<RefreshOutcome> => {
    const outcome = await refreshOrReuse(ctx, grant, fetchImpl, options);

    if (options.touch === true && "accessToken" in outcome) {
        await recordUse(ctx, grant);
    }

    return outcome;
};

/** Best effort: a failed stamp must never fail the run that took the token. */
const recordUse = async (ctx: Pick<ActionCtx, "runMutation">, grant: GrantRecord): Promise<void> => {
    const now = Date.now();

    if (grant.lastUsedAt !== undefined && now - grant.lastUsedAt < LAST_USED_WRITE_INTERVAL_MS) {
        return;
    }

    try {
        await ctx.runMutation(internal.connectors.store.touchGrantUsed, { grant: grant.ref });
    } catch (error) {
        toolsLogger.warn(`[connectors] could not record the use of a grant: ${error instanceof Error ? error.message : String(error)}`);
    }
};

const refreshOrReuse = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    grant: GrantRecord,
    fetchImpl: OAuthFetch,
    options: ObtainOptions,
): Promise<RefreshOutcome> => {
    const force = options.force === true;
    let tokens: ConnectorTokens;

    try {
        tokens = await decryptConnectorTokens(grant.encryptedTokens);
    } catch {
        return { error: "Stored credentials could not be decrypted; reconnect this connector", expired: true };
    }

    const now = Date.now();

    if (!force && !needsRefresh(grant.tokenExpiresAt, now, options.skewMs)) {
        return { accessToken: tokens.accessToken, encryptedTokens: grant.encryptedTokens };
    }

    if (!tokens.refreshToken) {
        return force || (grant.tokenExpiresAt !== undefined && grant.tokenExpiresAt <= now)
            ? { error: "Access expired; reconnect this connector", expired: true }
            : { accessToken: tokens.accessToken, encryptedTokens: grant.encryptedTokens };
    }

    // Only an explicit refusal means another caller holds the exchange; anything else is the claim. A claim that cannot be made
    // at all is transient, and the refresh token is never sent without it.
    let claim: { claimed?: boolean; current?: string | null; leaseUntil?: number; server?: GrantServer } | null | undefined;

    try {
        claim = await ctx.runMutation(internal.connectors.store.claimRefreshLease, { expectedEncryptedTokens: grant.encryptedTokens, grant: grant.ref });
    } catch {
        return transientOutcome(grant, tokens, { force, message: "The refresh of this connection could not be started", now });
    }

    if (claim?.claimed === false) {
        return await takeWhoeverIsRefreshing(ctx, grant, { current: claim.current ?? null, force, now, sleep: options.sleep ?? pause, tokens });
    }

    let refreshed: Awaited<ReturnType<typeof refreshAccessToken>>;

    try {
        refreshed = await refreshAccessToken(
            {
                client: await resolveOAuthClient(grant.oauthClient),
                refreshToken: tokens.refreshToken,
                resource: grant.oauthClient.resource,
                tokenEndpoint: grant.oauthClient.tokenEndpoint,
            },
            fetchImpl,
        );
    } catch (error) {
        const refusal = refusalOf(error);
        const refusedForGood = await releaseLease(ctx, grant, claim?.leaseUntil, refusal === "refused" && !isOwnMisconfiguration(grant, error));

        if (refusal === "ended" || refusedForGood) {
            const current = await ctx.runQuery(internal.connectors.store.getCurrentEncryptedTokens, { grant: grant.ref });

            if (current && current !== grant.encryptedTokens) {
                const rotated = await decryptConnectorTokens(current);

                return { accessToken: rotated.accessToken, encryptedTokens: current };
            }

            // `revoked` is the provider's own refusal, as against credentials this deploy cannot read.
            return { error: "The provider revoked this connection; reconnect it", expired: true, revoked: true };
        }

        return transientOutcome(grant, tokens, { force, message: error instanceof Error ? error.message : String(error), now });
    }

    return await keepRefreshed(ctx, grant, refreshed, { fetchImpl, ...(claim?.server && { server: claim.server }), sleep: options.sleep ?? pause });
};

/**
 * Saves the pair the provider just gave. With a rotating provider the old refresh token is spent, so this pair is the only copy of the
 * connection: a save that fails is tried again, then handed to the jobs queue, and the lease is not given back, since whoever took it
 * would send the spent token. The run goes on with the new token meanwhile.
 */
const keepRefreshed = async (
    ctx: Pick<ActionCtx, "runMutation">,
    grant: GrantRecord,
    refreshed: Awaited<ReturnType<typeof refreshAccessToken>>,
    { fetchImpl, server, sleep }: { fetchImpl: OAuthFetch; server?: GrantServer; sleep: (ms: number) => Promise<void> },
): Promise<RefreshOutcome> => {
    let encryptedTokens: string;

    try {
        encryptedTokens = await encryptConnectorTokens({ accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken });
    } catch {
        // A deploy without a usable key: nothing can be stored, but this run can still use the token.
        toolsLogger.error("[connectors] a renewed pair could not be encrypted, so the connection may ask for a new sign-in");

        return { accessToken: refreshed.accessToken, encryptedTokens: grant.encryptedTokens };
    }

    const pair: RenewedPair = {
        encryptedTokens,
        expectedEncryptedTokens: grant.encryptedTokens,
        grant: grant.ref,
        oauthClient: grant.oauthClient,
        ...(server && { server }),
        ...(refreshed.expiresAt !== undefined && { tokenExpiresAt: refreshed.expiresAt }),
    };
    const saved = await saveOrQueue(ctx, pair, { fetchImpl, sleep });

    if (saved === null) {
        return { error: "This connection was removed", expired: false };
    }

    if (saved === encryptedTokens) {
        return { accessToken: refreshed.accessToken, encryptedTokens };
    }

    // Someone else refreshed first; theirs is the pair the provider now honours.
    try {
        const winner = await decryptConnectorTokens(saved);

        return { accessToken: winner.accessToken, encryptedTokens: saved };
    } catch {
        return { error: "Stored credentials could not be decrypted; reconnect this connector", expired: true };
    }
};

/** Saves the pair ({@link saveRenewedPair}), again after a failure, and queues it when no try gets through; the pair then counts as saved. */
const saveOrQueue = async (
    ctx: Pick<ActionCtx, "runMutation">,
    pair: RenewedPair,
    { fetchImpl, sleep }: { fetchImpl: OAuthFetch; sleep: (ms: number) => Promise<void> },
): Promise<string | null> => {
    for (const wait of [...SAVE_RETRY_MS, undefined]) {
        try {
            return await saveRenewedPair(ctx, pair, fetchImpl);
        } catch {
            if (wait !== undefined) {
                await sleep(wait);
            }
        }
    }

    await queueRetry(NOT_SAVED, 0, async (attempt, delayMs) => {
        await enqueueJob(internal.connectors.refresh_sweep.saveRenewedPairLater, { ...pair, attempt }, { delayMs });
    });

    return pair.encryptedTokens;
};

/** What saving a renewed pair takes, ciphertext only: it also travels in a queued job. */
export interface RenewedPair {
    encryptedTokens: string;
    expectedEncryptedTokens: string;
    grant: GrantRef;
    oauthClient: StoredOAuthClient;
    /** For a grant of the person's own server: tells a sign-out from a new sign-in, which gets a row of its own. */
    server?: GrantServer;
    tokenExpiresAt?: number;
}

/**
 * Saves a renewed pair and returns the ciphertext the grant holds now, or `null` when the connection was removed meanwhile. The removal revoked the
 * pair it knew, not this one, so this one is revoked here. Not when the person has signed in again since: some providers end every token of the
 * app for a revocation of one, the new sign-in's included, and the access is what the person has just asked for.
 */
export const saveRenewedPair = async (
    ctx: Pick<ActionCtx, "runMutation">,
    pair: RenewedPair,
    fetchImpl: OAuthFetch = defaultOAuthFetch,
): Promise<string | null> => {
    const { oauthClient, ...stored } = pair;
    const { applied, current, superseded } = await ctx.runMutation(internal.connectors.store.storeRefreshedTokens, { ...stored, hasRefreshToken: true });

    if (applied) {
        return pair.encryptedTokens;
    }

    if (superseded === true) {
        toolsLogger.info("[connectors] a renewed pair is left to expire: the person has signed in again");
    } else if (!current) {
        await revokePair({ encryptedTokens: pair.encryptedTokens, grant: pair.grant, oauthClient, ...(pair.server && { server: pair.server }) }, fetchImpl);
    }

    return current;
};

/** A pair nothing holds any more, ciphertext only: it also travels in a queued job. `grant` and `server` tell whether the person has signed in again since. */
export interface DroppedPair {
    encryptedTokens: string;
    grant: GrantRef;
    oauthClient: StoredOAuthClient;
    server?: GrantServer;
}

/** Revokes a pair nothing holds any more, and queues another try when the provider did not take it. Never throws. */
export const revokePair = async (pair: DroppedPair, fetchImpl: OAuthFetch = defaultOAuthFetch): Promise<void> => {
    if ((await revokeStoredGrant(pair.encryptedTokens, pair.oauthClient, fetchImpl)) || !canRevokeGrant(pair.oauthClient)) {
        return;
    }

    await queueRetry(NOT_REVOKED, 0, async (attempt, delayMs) => {
        await enqueueJob(internal.connectors.refresh_sweep.revokePairLater, { ...pair, attempt }, { delayMs });
    });
};

export const NOT_REVOKED = "a removed connection could not be revoked at its provider";
export const NOT_SAVED = "a renewed pair could not be saved";

/**
 * Queues the next try of what failed on try number `attempt`, or gives up when there is none left. Logs what failed, never a token or a provider's
 * words. Throws only when it cannot queue: a queued job lets that out, so that the queue delivers the job itself again.
 */
export const retryLater = async (what: string, attempt: number, enqueue: (next: number, delayMs: number) => Promise<void>): Promise<void> => {
    const delayMs = LATE_RETRY_MS[attempt];

    if (delayMs === undefined) {
        toolsLogger.error(`[connectors] ${what}; no try is left`);

        return;
    }

    await enqueue(attempt + 1, delayMs);
    toolsLogger.warn(`[connectors] ${what}; it is tried again`);
};

/** Queues the next try ({@link retryLater}) where nothing would deliver the work again. */
const queueRetry: typeof retryLater = async (what, attempt, enqueue) => {
    try {
        await retryLater(what, attempt, enqueue);
    } catch {
        toolsLogger.error(`[connectors] ${what}, and another try could not be queued`);
    }
};

/** Transient: keep the grant, and use the old token while it still lives (never one the server just refused). */
const transientOutcome = (grant: GrantRecord, tokens: ConnectorTokens, state: { force: boolean; message: string; now: number }): RefreshOutcome =>
    !state.force && grant.tokenExpiresAt !== undefined && grant.tokenExpiresAt > state.now
        ? { accessToken: tokens.accessToken, encryptedTokens: grant.encryptedTokens, stale: true }
        : { error: state.message, expired: false };

const pause = async (ms: number): Promise<void> => {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** The provider does not take the operator's own client (a secret changed there and not here): no new sign-in would mend that. */
const isOwnMisconfiguration = (grant: GrantRecord, error: unknown): boolean =>
    grant.oauthClient.clientSource === "env" && error instanceof OAuthError && (error.code === "invalid_client" || error.code === "unauthorized_client");

/**
 * Best effort, and only the lease this call claimed: one that is not given back lapses on its own. `refused` counts the exchange as one the
 * provider said no to; the answer is whether that is for good by now.
 */
const releaseLease = async (ctx: Pick<ActionCtx, "runMutation">, grant: GrantRecord, leaseUntil: number | undefined, refused: boolean): Promise<boolean> => {
    try {
        const forGood = await ctx.runMutation(internal.connectors.store.releaseRefreshLease, {
            expectedEncryptedTokens: grant.encryptedTokens,
            grant: grant.ref,
            ...(leaseUntil !== undefined && { leaseUntil }),
            ...(refused && { refused }),
        });

        return refused && forGood === true;
    } catch {
        // The lease ends by itself within `REFRESH_LEASE_MS`, and a later refusal is counted then.
        return false;
    }
};

/**
 * Another caller holds the exchange. Take the pair it stored; while it has not, use this caller's own token if that still
 * lives, else wait a few moments for the pair. Never sends the refresh token.
 */
const takeWhoeverIsRefreshing = async (
    ctx: Pick<ActionCtx, "runQuery">,
    grant: GrantRecord,
    state: { current: string | null; force: boolean; now: number; sleep: (ms: number) => Promise<void>; tokens: ConnectorTokens },
): Promise<RefreshOutcome> => {
    let { current } = state;

    for (let attempt = 0; ; attempt += 1) {
        if (current === null) {
            return { error: "The connection could not be read", expired: false };
        }

        if (current !== grant.encryptedTokens) {
            try {
                const rotated = await decryptConnectorTokens(current);

                return { accessToken: rotated.accessToken, encryptedTokens: current };
            } catch {
                return { error: "Stored credentials could not be decrypted; reconnect this connector", expired: true };
            }
        }

        if (!state.force && grant.tokenExpiresAt !== undefined && grant.tokenExpiresAt > state.now) {
            return { accessToken: state.tokens.accessToken, encryptedTokens: grant.encryptedTokens, stale: true };
        }

        if (attempt >= LEASE_POLLS) {
            return { error: "Another refresh of this connection is still running", expired: false };
        }

        await state.sleep(LEASE_POLL_MS);

        try {
            current = await ctx.runQuery(internal.connectors.store.getCurrentEncryptedTokens, { grant: grant.ref });
        } catch {
            return { error: "The connection could not be read", expired: false };
        }
    }
};

/**
 * Records that a grant is unusable, for the pair that failed. The provider's own refusal (`revoked`) goes through the sign-out that
 * also tells the person (`markGrantSignedOut`), so a run that learns of it first does not leave them unnotified.
 */
const markGrant = async (
    ctx: Pick<ActionCtx, "runMutation">,
    grant: GrantRef,
    outcome: { error: string; expired: boolean; revoked?: true },
    expectedEncryptedTokens?: string,
): Promise<void> => {
    if (outcome.revoked && expectedEncryptedTokens !== undefined) {
        await ctx.runMutation(internal.connectors.refresh_sweep.markGrantSignedOut, { expectedEncryptedTokens, grant });

        return;
    }

    await ctx.runMutation(internal.connectors.store.markConnectorStatus, {
        ...(expectedEncryptedTokens !== undefined && { expectedEncryptedTokens }),
        grant,
        lastError: outcome.error,
        status: outcome.expired ? "expired" : "error",
    });
};

/**
 * The 401 hooks `getMCPTools` uses (`MCPServerConfig.oauth`): a FORCED refresh
 * from the row's current ciphertext, and the way to declare the grant dead.
 */
export const oauthHooksFor = (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    grant: GrantRecord,
    reconnectHint: string,
    fetchImpl: OAuthFetch = defaultOAuthFetch,
): MCPServerOAuth & { pairUsed: (encryptedTokens: string) => void } => {
    // The ciphertext the grant held when this hook last used it: what a refusal is a verdict about. A person who signs in
    // again between the refusal and this write replaces it, and their new credentials must not be marked.
    let tried = grant.encryptedTokens;

    const markExpired = async (): Promise<void> => {
        await markGrant(ctx, grant.ref, { error: reconnectHint, expired: true }, tried);
    };

    return {
        markExpired,
        needsSignIn: async () => await ctx.runQuery(internal.connectors.store.grantNeedsSignIn, { grant: grant.ref }),
        // For a caller that obtained the bearer token before building the hooks: the pair that produced it.
        pairUsed: (encryptedTokens) => {
            tried = encryptedTokens;
        },
        reconnectHint,
        refresh: async () => {
            const current = await ctx.runQuery(internal.connectors.store.getCurrentEncryptedTokens, { grant: grant.ref });

            if (!current) {
                return null;
            }

            tried = current;

            const outcome = await obtainAccessToken(ctx, { ...grant, encryptedTokens: current }, fetchImpl, { force: true });

            if ("error" in outcome) {
                await markGrant(
                    ctx,
                    grant.ref,
                    outcome.expired ? { error: reconnectHint, expired: true, ...(outcome.revoked && { revoked: true as const }) } : outcome,
                    current,
                );

                return null;
            }

            // The pair that produced this token, never a later read of the row: a sign-in in between would be mistaken for it.
            tried = outcome.encryptedTokens;

            return outcome.accessToken;
        },
    };
};

/**
 * MCP server configs for every usable connector the user has connected, in slug order. With `keep`, only the connectors it
 * keeps (by slug) get a token: the others are skipped before any refresh.
 */
export const getConnectorMcpServers = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    keep?: (slug: string) => boolean,
): Promise<MCPServerConfig[]> => {
    const grants = (await ctx.runQuery(internal.connectors.store.listConnectorGrants, { userId })) as ConnectorGrant[];

    const servers = await Promise.all(
        grants
            .filter((grant) => keep === undefined || keep(grant.slug))
            .map(async (grant): Promise<MCPServerConfig | null> => {
                const outcome = await obtainAccessToken(ctx, grant, defaultOAuthFetch, { touch: true });

                if ("error" in outcome) {
                    toolsLogger.warn(`[connectors] "${grant.slug}" unavailable: ${outcome.error}`);

                    await markGrant(ctx, grant.ref, outcome, grant.encryptedTokens);

                    return null;
                }

                return {
                    connectorSlug: grant.slug,
                    enabled: true,
                    headers: [{ key: "Authorization", value: `Bearer ${outcome.accessToken}` }],
                    name: grant.name,
                    oauth: oauthHooksFor(ctx, { ...grant, encryptedTokens: outcome.encryptedTokens }, `Reconnect ${grant.name} in Settings → Connectors`),
                    protocol: grant.mcpProtocol,
                    url: grant.mcpUrl,
                };
            }),
    );

    return servers.filter((server) => server !== null);
};

/** Best-effort revocation of a stored grant. Never throws. */
export const revokeStoredGrant = async (
    encryptedTokens: string,
    oauthClient: StoredOAuthClient,
    fetchImpl: OAuthFetch = defaultOAuthFetch,
): Promise<boolean> => {
    try {
        const tokens = await decryptConnectorTokens(encryptedTokens);

        return await revokeGrant(
            {
                accessToken: tokens.accessToken,
                client: await resolveOAuthClient(oauthClient),
                issuer: oauthClient.issuer,
                ...(tokens.refreshToken && { refreshToken: tokens.refreshToken }),
                ...(oauthClient.revocationEndpoint && { revocationEndpoint: oauthClient.revocationEndpoint }),
            },
            fetchImpl,
        );
    } catch {
        return false;
    }
};

/**
 * Revokes a connector's grant and drops it. A refresh can renew the pair at any moment of this: one that stored its pair after `grant` was read has
 * that pair dropped here, and the drop itself queues its revocation (`clearConnectorGrant`), so a lost answer costs nothing; one still on its way
 * finds no grant to store in and revokes its own ({@link saveRenewedPair}). Returns whether the provider took the revocation; one it did not take is
 * tried again by a queued job.
 */
export const removeConnectorGrant = async (
    ctx: Pick<ActionCtx, "runMutation">,
    owner: { connectorId: Id<"userConnectors">; userId: string },
    grant: { encryptedTokens?: string; oauthClient?: StoredOAuthClient },
    fetchImpl: OAuthFetch = defaultOAuthFetch,
): Promise<boolean> => {
    const { encryptedTokens, oauthClient } = grant;
    // Before the drop: an action that dies in between leaves a connection the person can disconnect again, not a grant nobody holds.
    const revoked = encryptedTokens !== undefined && oauthClient !== undefined && (await revokeStoredGrant(encryptedTokens, oauthClient, fetchImpl));

    await ctx.runMutation(internal.connectors.store.clearConnectorGrant, {
        ...owner,
        ...(revoked && { revokedTokens: encryptedTokens }),
    });

    return revoked;
};

/** Revokes and drops a grant of the person's own server, as {@link removeConnectorGrant} does a connector's: `removed` is false when there was none. */
export const removeMcpServerGrant = async (
    ctx: Pick<ActionCtx, "runMutation">,
    owner: { serverName: string; userId: string },
    grant: { encryptedTokens: string; oauthClient: StoredOAuthClient },
    fetchImpl: OAuthFetch = defaultOAuthFetch,
): Promise<{ removed: boolean; revoked: boolean }> => {
    const revoked = await revokeStoredGrant(grant.encryptedTokens, grant.oauthClient, fetchImpl);
    const removed = await ctx.runMutation(internal.connectors.store.deleteMcpServerGrant, {
        ...owner,
        ...(revoked && { revokedTokens: grant.encryptedTokens }),
    });

    return { removed, revoked };
};

interface McpServerGrant {
    encryptedTokens: string;
    grantId: Id<"mcpServerGrants">;
    lastUsedAt?: number;
    oauthClient: StoredOAuthClient;
    serverName: string;
    serverUrl: string;
    status: "connected" | "disconnected" | "error" | "expired";
    tokenExpiresAt?: number;
}

/**
 * The user's own MCP servers, with a bearer token attached to each they signed
 * in to. A grant is used only for the server of the same name AND url — edit
 * the URL and the old grant is never sent to the new host.
 *
 * With `pruneOrphans` — pass it ONLY with the user's complete server list — a
 * grant whose server is gone (removed, or its URL changed) is revoked and
 * deleted, so removing a server in settings ends the third-party access too.
 *
 * With `keep`, a server it does not keep is returned as saved: no token is obtained or refreshed for it, and a failed refresh
 * is not recorded against its grant. Orphans are still judged by the whole list.
 */
export const withMcpServerGrants = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    servers: MCPServerConfig[],
    options: { fetchImpl?: OAuthFetch; keep?: (server: MCPServerConfig) => boolean; pruneOrphans?: boolean } = {},
): Promise<MCPServerConfig[]> => {
    const fetchImpl = options.fetchImpl ?? defaultOAuthFetch;
    const grants = (await ctx.runQuery(internal.connectors.store.listMcpServerGrants, { userId })) as McpServerGrant[];

    if (grants.length === 0) {
        return servers;
    }

    const byName = new Map(grants.map((grant) => [grant.serverName, grant]));
    const orphans = options.pruneOrphans
        ? grants.filter((grant) => servers.every((server) => !(server.name === grant.serverName && server.url === grant.serverUrl)))
        : [];

    await Promise.all(orphans.map(async (grant) => await removeMcpServerGrant(ctx, { serverName: grant.serverName, userId }, grant, fetchImpl)));

    return await Promise.all(
        servers.map(async (server) => {
            const grant = byName.get(server.name);

            if (!grant || grant.serverUrl !== server.url || grant.status === "disconnected" || options.keep?.(server) === false) {
                return server;
            }

            const record: GrantRecord = {
                encryptedTokens: grant.encryptedTokens,
                ...(grant.lastUsedAt !== undefined && { lastUsedAt: grant.lastUsedAt }),
                oauthClient: grant.oauthClient,
                ref: { id: grant.grantId, table: "mcpServerGrants" },
                ...(grant.tokenExpiresAt !== undefined && { tokenExpiresAt: grant.tokenExpiresAt }),
            };
            const reconnectHint = `Sign in to ${server.name} again in Settings → MCP Servers`;
            const outcome = await obtainAccessToken(ctx, record, fetchImpl, { touch: true });

            if ("error" in outcome) {
                await markGrant(
                    ctx,
                    record.ref,
                    outcome.expired ? { error: reconnectHint, expired: true, ...(outcome.revoked && { revoked: true as const }) } : outcome,
                    record.encryptedTokens,
                );

                return server;
            }

            return {
                ...server,
                headers: [
                    ...(server.headers ?? []).filter((header) => header.key.toLowerCase() !== "authorization"),
                    { key: "Authorization", value: `Bearer ${outcome.accessToken}` },
                ],
                oauth: oauthHooksFor(ctx, { ...record, encryptedTokens: outcome.encryptedTokens }, reconnectHint, fetchImpl),
            };
        }),
    );
};
