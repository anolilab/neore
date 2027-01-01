/**
 * Internal persistence for the connector OAuth flow and stored grants.
 *
 * Everything here is `internal*`: the only callers are the actions in
 * `connectors/oauth.ts` / `connectors/user-connectors.ts`, the agent's tool
 * builder and GDPR deletion — each of which has already established WHO the
 * user is. Secrets arrive and leave encrypted; nothing in this module decrypts.
 */
import { forgetConnector } from "../acp/lib/coding-agent-server-rows";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { enqueueJob } from "../lib/job-queue";
import { toolsLogger } from "../lib/logger";
import { patchRow, withoutUndefined } from "../lib/patch";
import { canRevokeGrant } from "./lib/mcp-oauth";
import { checkOAuthState } from "./lib/oauth-state";
import { isRefusedForGood, LAST_USED_WRITE_INTERVAL_MS, REFRESH_LEASE_MS } from "./lib/refresh-timing";
import { needsSignInAgain } from "./lib/grant-status";
import type { GrantRef, GrantServer, OAuthTarget } from "./lib/validators";
import { vConnectorStatus, vGrantRef, vGrantServer, vOAuthClientRecord, vOAuthFlow, vOAuthTarget } from "./lib/validators";

/** Open flows one user may hold at once; starting more evicts the oldest. */
const MAX_OPEN_FLOWS_PER_USER = 10;

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export const getDefinitionForOAuth = internalQuery
    .input({ slug: v.string() })
    .output(
        v.union(
            v.object({
                authorizeParams: v.array(v.object({ key: v.string(), value: v.string() })),
                id: v.string(),
                mcpUrl: v.string(),
                name: v.string(),
                oauthClientEnvPrefix: v.optional(v.string()),
                requiresOAuth: v.boolean(),
                scopes: v.array(v.string()),
                status: v.union(v.literal("active"), v.literal("beta"), v.literal("deprecated")),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { slug }, ctx }) => {
        const definition = await ctx.db.connectorDefinitions.findUnique({ where: { slug } });

        if (!definition) {
            return null;
        }

        return {
            authorizeParams: definition.oauthAuthorizeParams ?? [],
            id: definition._id,
            mcpUrl: definition.mcpWorkerUrl,
            name: definition.name,
            ...(definition.oauthClientEnvPrefix && { oauthClientEnvPrefix: definition.oauthClientEnvPrefix }),
            requiresOAuth: definition.requiresOAuth,
            scopes: definition.oauthScopes,
            status: definition.status,
        };
    });

// ---------------------------------------------------------------------------
// Flow state
// ---------------------------------------------------------------------------

export const createOAuthState = internalMutation
    .input({
        authorizationResponseIssParameterSupported: v.optional(v.boolean()),
        expiresAt: v.number(),
        flow: vOAuthFlow,
        returnTo: v.optional(v.string()),
        stateHash: v.string(),
        target: vOAuthTarget,
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args: { authorizationResponseIssParameterSupported, expiresAt, flow, returnTo, stateHash, target, userId }, ctx }) => {
        const { now } = ctx;
        const open = await ctx.db
            .query("oauthStates")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .collect();

        // Expired rows go now; live ones beyond the cap go oldest-first, so a
        // user (or script) hammering "Connect" cannot grow the table unbounded.
        const live = open.filter((row) => row.expiresAt > now).toSorted((a, b) => a.expiresAt - b.expiresAt);
        const evict = [...open.filter((row) => row.expiresAt <= now), ...live.slice(0, Math.max(0, live.length - (MAX_OPEN_FLOWS_PER_USER - 1)))];

        await Promise.all(evict.map((row) => ctx.db.delete("oauthStates", row._id)));
        await ctx.db.insert("oauthStates", {
            ...(authorizationResponseIssParameterSupported !== undefined && { authorizationResponseIssParameterSupported }),
            expiresAt,
            flow,
            ...(returnTo !== undefined && { returnTo }),
            state: stateHash,
            target,
            userId,
        });

        return null;
    });

/** A row's target: `target`, else the legacy `connectorSlug` (+ `mcpServer`) encoding of rows written before it. */
const targetOf = (row: Doc<"oauthStates">): OAuthTarget | null => {
    if (row.target) {
        return row.target;
    }

    if (row.mcpServer) {
        return { kind: "mcp", name: row.mcpServer.name, url: row.mcpServer.url };
    }

    return row.connectorSlug ? { kind: "connector", slug: row.connectorSlug } : null;
};

/**
 * Consume a state for `userId`. Single-use: a valid row is deleted before its
 * flow is returned, so a replayed callback finds nothing. A row that belongs to
 * another user is left alone — refusing must not let a stranger burn someone
 * else's in-flight flow.
 */
export const consumeOAuthState = internalMutation
    .input({ stateHash: v.string(), userId: v.string() })
    .output(
        v.union(
            v.object({
                authorizationResponseIssParameterSupported: v.optional(v.boolean()),
                flow: vOAuthFlow,
                ok: v.literal(true),
                returnTo: v.optional(v.string()),
                target: vOAuthTarget,
            }),
            v.object({ ok: v.literal(false), reason: v.union(v.literal("expired"), v.literal("not_found"), v.literal("wrong_user")) }),
        ),
    )
    .mutation(async ({ args: { stateHash, userId }, ctx }) => {
        const row = await ctx.db
            .query("oauthStates")
            .withIndex("by_state", (q) => q.eq("state", stateHash))
            .first();
        const check = checkOAuthState(row, userId, ctx.now);

        if (!check.ok) {
            if (check.reason === "expired" && row) {
                await ctx.db.delete("oauthStates", row._id);
            }

            return check;
        }

        const stored = row as NonNullable<typeof row>;

        await ctx.db.delete("oauthStates", stored._id);

        const target = targetOf(stored);

        // A row written before `flow` existed cannot complete — treat it as gone.
        if (!stored.flow || !target) {
            return { ok: false as const, reason: "not_found" as const };
        }

        return {
            ...(stored.authorizationResponseIssParameterSupported !== undefined && {
                authorizationResponseIssParameterSupported: stored.authorizationResponseIssParameterSupported,
            }),
            flow: stored.flow,
            ok: true as const,
            ...(stored.returnTo !== undefined && { returnTo: stored.returnTo }),
            target,
        };
    });

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export const saveConnectorGrant = internalMutation
    .input({
        accountLabel: v.optional(v.string()),
        connectorSlug: v.string(),
        encryptedTokens: v.string(),
        hasRefreshToken: v.boolean(),
        oauthClient: vOAuthClientRecord,
        organizationId: v.optional(v.string()),
        scopes: v.array(v.string()),
        tokenExpiresAt: v.optional(v.number()),
        userId: v.string(),
    })
    .output(v.object({ connectorId: v.id("userConnectors") }))
    .mutation(async ({ args, ctx }) => {
        const definition = await ctx.db.connectorDefinitions.findUnique({ where: { slug: args.connectorSlug } });

        if (!definition) {
            throw new LunoraError("NOT_FOUND", `Connector "${args.connectorSlug}" not found`);
        }

        const grant = {
            accountLabel: args.accountLabel,
            encryptedTokens: args.encryptedTokens,
            hasRefreshToken: args.hasRefreshToken,
            lastError: undefined,
            oauthClient: args.oauthClient,
            // A new sign-in starts the background refresh's bookkeeping over.
            refreshAttemptedAt: undefined,
            refreshLeaseUntil: undefined,
            refreshRefusals: undefined,
            scopes: args.scopes,
            status: "connected" as const,
            tokenExpiresAt: args.tokenExpiresAt,
        };

        const existing = await ctx.db
            .query("userConnectors")
            .withIndex("by_user_and_definition", (q) => q.eq("userId", args.userId).eq("connectorDefinitionId", definition._id))
            .first();

        if (existing) {
            await patchRow(ctx.db, "userConnectors", existing, { ...grant, connectedAt: ctx.now });

            return { connectorId: existing._id };
        }

        const connectorId = await ctx.db.insert("userConnectors", {
            ...withoutUndefined(grant),
            connectedAt: ctx.now,
            connectorDefinitionId: definition._id,
            ...(args.organizationId && { organizationId: args.organizationId }),
            userId: args.userId,
        });

        return { connectorId };
    });

const vRuntimeConnector = v.object({
    encryptedTokens: v.string(),
    hasRefreshToken: v.boolean(),
    lastUsedAt: v.optional(v.number()),
    mcpProtocol: v.union(v.literal("sse"), v.literal("http")),
    mcpUrl: v.string(),
    name: v.string(),
    oauthClient: vOAuthClientRecord,
    ref: vGrantRef,
    slug: v.string(),
    status: vConnectorStatus,
    tokenExpiresAt: v.optional(v.number()),
});

/**
 * The user's usable grants, with their MCP endpoints, in slug order (the order
 * decides runtime-name suffixes, so a resumed run must see the same one).
 */
export const listConnectorGrants = internalQuery
    .input({ userId: v.string() })
    .output(v.array(vRuntimeConnector))
    .query(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("userConnectors")
            .withIndex("by_user_and_definition", (q) => q.eq("userId", userId))
            .collect();

        // `error` is transient (a failed refresh call), so it is retried; `expired`
        // only when a refresh token might still revive it.
        const usable = rows.filter(
            (row) =>
                row.encryptedTokens &&
                row.oauthClient &&
                (row.status === "connected" || row.status === "error" || (row.status === "expired" && row.hasRefreshToken)),
        );

        const ids = [...new Set(usable.map((row) => row.connectorDefinitionId))];
        const { page: definitions } =
            ids.length === 0 ? { page: [] } : await ctx.db.connectorDefinitions.findMany({ limit: ids.length, where: { _id: { in: ids } } });
        const definitionsById = new Map(definitions.map((definition) => [definition._id, definition]));

        const grants = usable.map((row) => {
            const definition = definitionsById.get(row.connectorDefinitionId);

            if (!definition || definition.status === "deprecated") {
                return null;
            }

            return {
                encryptedTokens: row.encryptedTokens as string,
                hasRefreshToken: row.hasRefreshToken === true,
                ...(row.lastUsedAt !== undefined && { lastUsedAt: row.lastUsedAt }),
                mcpProtocol: definition.mcpProtocol,
                mcpUrl: definition.mcpWorkerUrl,
                name: definition.name,
                oauthClient: row.oauthClient as NonNullable<typeof row.oauthClient>,
                ref: { id: row._id, table: "userConnectors" as const },
                slug: definition.slug,
                status: row.status,
                ...(row.tokenExpiresAt !== undefined && { tokenExpiresAt: row.tokenExpiresAt }),
            };
        });

        return grants.filter((grant) => grant !== null).toSorted((a, b) => a.slug.localeCompare(b.slug));
    });

/** One grant, only if `userId` owns it. */
export const getOwnedConnectorGrant = internalQuery
    .input({ connectorId: v.id("userConnectors"), userId: v.string() })
    .output(
        v.union(
            v.object({
                connectorSlug: v.optional(v.string()),
                encryptedTokens: v.optional(v.string()),
                oauthClient: v.optional(vOAuthClientRecord),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { connectorId, userId }, ctx }) => {
        const row = await ctx.db.get("userConnectors", connectorId);

        if (!row || row.userId !== userId) {
            return null;
        }

        // The slug only says which connector this is. The grant was verified above and clearing it needs no catalog, so a catalog that
        // cannot be read leaves the slug out (which a disconnect treats as possibly backing Develop) instead of keeping the credentials.
        let definition: { slug: string } | null = null;

        try {
            definition = await ctx.db.connectorDefinitions.findFirst({ where: { _id: row.connectorDefinitionId } });
        } catch {
            // The slug stays unknown, but a catalog that keeps failing must leave a trace: every disconnect over it treats the grant as
            // possibly backing Develop.
            ctx.log.event("connectors.grant_definition_read_failed", { connectorId, userId });
        }

        return {
            ...(definition && { connectorSlug: definition.slug }),
            ...(row.encryptedTokens && { encryptedTokens: row.encryptedTokens }),
            ...(row.oauthClient && { oauthClient: row.oauthClient }),
        };
    });

/** Every grant a user holds — connectors and their own MCP servers — for GDPR revocation. */
export const listGrantsForRevocation = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.object({ encryptedTokens: v.string(), oauthClient: vOAuthClientRecord })))
    .query(async ({ args: { userId }, ctx }) => {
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

        return [
            ...connectors.flatMap((row) =>
                row.encryptedTokens && row.oauthClient ? [{ encryptedTokens: row.encryptedTokens, oauthClient: row.oauthClient }] : [],
            ),
            ...servers.map((row) => {
                return { encryptedTokens: row.encryptedTokens, oauthClient: row.oauthClient };
            }),
        ];
    });

// ---------------------------------------------------------------------------
// Grants for the user's own MCP servers
// ---------------------------------------------------------------------------

export const saveMcpServerGrant = internalMutation
    .input({
        accountLabel: v.optional(v.string()),
        encryptedTokens: v.string(),
        hasRefreshToken: v.boolean(),
        oauthClient: vOAuthClientRecord,
        scopes: v.array(v.string()),
        serverName: v.string(),
        serverUrl: v.string(),
        tokenExpiresAt: v.optional(v.number()),
        trustedAuthorizationServerHosts: v.optional(v.array(v.string())),
        userId: v.string(),
    })
    .output(v.object({ grantId: v.id("mcpServerGrants") }))
    .mutation(async ({ args, ctx }) => {
        const grant = {
            accountLabel: args.accountLabel,
            connectedAt: ctx.now,
            encryptedTokens: args.encryptedTokens,
            hasRefreshToken: args.hasRefreshToken,
            lastError: undefined,
            oauthClient: args.oauthClient,
            // A new sign-in starts the background refresh's bookkeeping over.
            refreshAttemptedAt: undefined,
            refreshLeaseUntil: undefined,
            refreshRefusals: undefined,
            scopes: args.scopes,
            serverUrl: args.serverUrl,
            status: "connected" as const,
            tokenExpiresAt: args.tokenExpiresAt,
            trustedAuthorizationServerHosts: args.trustedAuthorizationServerHosts,
        };
        const existing = await ctx.db
            .query("mcpServerGrants")
            .withIndex("by_user_and_server", (q) => q.eq("userId", args.userId).eq("serverName", args.serverName))
            .first();

        if (existing) {
            await patchRow(ctx.db, "mcpServerGrants", existing, grant);

            return { grantId: existing._id };
        }

        const grantId = await ctx.db.insert("mcpServerGrants", {
            ...(args.accountLabel && { accountLabel: args.accountLabel }),
            connectedAt: grant.connectedAt,
            encryptedTokens: args.encryptedTokens,
            hasRefreshToken: args.hasRefreshToken,
            oauthClient: args.oauthClient,
            scopes: args.scopes,
            serverName: args.serverName,
            serverUrl: args.serverUrl,
            status: "connected",
            ...(args.tokenExpiresAt !== undefined && { tokenExpiresAt: args.tokenExpiresAt }),
            ...(args.trustedAuthorizationServerHosts && { trustedAuthorizationServerHosts: args.trustedAuthorizationServerHosts }),
            userId: args.userId,
        });

        return { grantId };
    });

const vMcpServerGrant = v.object({
    accountLabel: v.optional(v.string()),
    encryptedTokens: v.string(),
    grantId: v.id("mcpServerGrants"),
    hasRefreshToken: v.boolean(),
    lastError: v.optional(v.string()),
    lastUsedAt: v.optional(v.number()),
    oauthClient: vOAuthClientRecord,
    scopes: v.array(v.string()),
    serverName: v.string(),
    serverUrl: v.string(),
    status: vConnectorStatus,
    tokenExpiresAt: v.optional(v.number()),
    trustedAuthorizationServerHosts: v.optional(v.array(v.string())),
});

export const listMcpServerGrants = internalQuery
    .input({ userId: v.string() })
    .output(v.array(vMcpServerGrant))
    .query(async ({ args: { userId }, ctx }) => {
        const rows = await ctx.db
            .query("mcpServerGrants")
            .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
            .collect();

        return rows.map((row) => {
            return {
                ...(row.accountLabel && { accountLabel: row.accountLabel }),
                encryptedTokens: row.encryptedTokens,
                grantId: row._id,
                hasRefreshToken: row.hasRefreshToken,
                ...(row.lastError && { lastError: row.lastError }),
                ...(row.lastUsedAt !== undefined && { lastUsedAt: row.lastUsedAt }),
                oauthClient: row.oauthClient,
                scopes: row.scopes,
                serverName: row.serverName,
                serverUrl: row.serverUrl,
                status: row.status,
                ...(row.tokenExpiresAt !== undefined && { tokenExpiresAt: row.tokenExpiresAt }),
                ...(row.trustedAuthorizationServerHosts && { trustedAuthorizationServerHosts: row.trustedAuthorizationServerHosts }),
            };
        });
    });

/**
 * Delete one of `userId`'s MCP server grants by server name; `false` when there was none. `revokedTokens` is the pair the provider has revoked:
 * any other one, renewed since or not taken by the provider, is revoked by a queued job.
 */
export const deleteMcpServerGrant = internalMutation
    .input({ revokedTokens: v.optional(v.string()), serverName: v.string(), userId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args: { revokedTokens, serverName, userId }, ctx }) => {
        const row = await ctx.db
            .query("mcpServerGrants")
            .withIndex("by_user_and_server", (q) => q.eq("userId", userId).eq("serverName", serverName))
            .first();

        if (!row) {
            return false;
        }

        await queueRevocation({ id: row._id, table: "mcpServerGrants" }, row, revokedTokens === undefined ? [] : [revokedTokens]);
        await ctx.db.delete("mcpServerGrants", row._id);

        return true;
    });

// ---------------------------------------------------------------------------
// Shared by both grant tables, which carry the same token columns. A grant is
// addressed by a {@link GrantRef} naming its table.
// ---------------------------------------------------------------------------

const getGrantRow = async (ctx: Pick<MutationCtx | QueryCtx, "db">, grant: GrantRef): Promise<Doc<"mcpServerGrants"> | Doc<"userConnectors"> | null> =>
    await ctx.db.get(grant.table, grant.id as Id<typeof grant.table>);

/** The {@link vGrantServer} of a grant of the person's own server; a catalogue connector keeps its row, so it needs none. */
const serverOf = (row: Doc<"mcpServerGrants"> | Doc<"userConnectors">): GrantServer | undefined =>
    "serverName" in row ? { clientId: row.oauthClient.clientId, issuer: row.oauthClient.issuer, serverName: row.serverName, userId: row.userId } : undefined;

/**
 * Whether the person has signed in again where a dropped grant was: revoking what is left of the old one could end the new one too, since some
 * providers end every token of the app for a revocation of one. Not so for another address under the same name, or another app of the same server.
 */
const isSignedInAgain = async (ctx: Pick<MutationCtx | QueryCtx, "db">, grant: GrantRef, server: GrantServer | undefined): Promise<boolean> => {
    const row = await getGrantRow(ctx, grant);

    if (row !== null || server === undefined) {
        return row?.encryptedTokens !== undefined;
    }

    const next = await ctx.db
        .query("mcpServerGrants")
        .withIndex("by_user_and_server", (q) => q.eq("userId", server.userId).eq("serverName", server.serverName))
        .first();

    return next !== null && next.oauthClient.issuer === server.issuer && next.oauthClient.clientId === server.clientId;
};

/** Asks {@link isSignedInAgain} before each queued revocation: minutes can lie between two of them. */
export const grantIsSignedInAgain = internalQuery
    .input({ grant: vGrantRef, server: v.optional(vGrantServer) })
    .output(v.boolean())
    .query(async ({ args: { grant, server }, ctx }) => await isSignedInAgain(ctx, grant, server));

/** The stored ciphertext right now — for a refresher that lost a race to tell "revoked" from "rotated by someone else". */
export const getCurrentEncryptedTokens = internalQuery
    .input({ grant: vGrantRef })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { grant }, ctx }) => {
        const row = await getGrantRow(ctx, grant);

        return row?.encryptedTokens ?? null;
    });

/**
 * Whether this grant needs the person to sign in again right now (`needsSignInAgain`): a row read, no network call. A grant that
 * cannot be read counts as not needing it, so a failed read never holds a run.
 */
export const grantNeedsSignIn = internalQuery
    .input({ grant: vGrantRef })
    .output(v.boolean())
    .query(async ({ args: { grant }, ctx }) => {
        const row = await getGrantRow(ctx, grant);

        return row !== null && needsSignInAgain(row, Date.now());
    });

/**
 * Compare-and-set for a refreshed token pair. Two runs refreshing at once with
 * a rotating provider would otherwise race: the loser's write would store a
 * refresh token the winner's exchange already invalidated. When the stored
 * ciphertext is no longer the one the caller refreshed from, nothing is written
 * and the current value is returned for the caller to use instead.
 */
export const storeRefreshedTokens = internalMutation
    .input({
        encryptedTokens: v.string(),
        expectedEncryptedTokens: v.string(),
        grant: vGrantRef,
        hasRefreshToken: v.boolean(),
        server: v.optional(vGrantServer),
        tokenExpiresAt: v.optional(v.number()),
    })
    // `superseded`: the grant is gone and the person has signed in to the same server again, under another row.
    .output(v.object({ applied: v.boolean(), current: v.union(v.string(), v.null()), superseded: v.optional(v.boolean()) }))
    .mutation(async ({ args, ctx }) => {
        const row = await getGrantRow(ctx, args.grant);

        if (!row) {
            return { applied: false, current: null, ...((await isSignedInAgain(ctx, args.grant, args.server)) && { superseded: true }) };
        }

        if (row.encryptedTokens !== args.expectedEncryptedTokens) {
            return { applied: false, current: row.encryptedTokens ?? null };
        }

        await patchRow(ctx.db, args.grant.table, row, {
            encryptedTokens: args.encryptedTokens,
            hasRefreshToken: args.hasRefreshToken,
            lastError: undefined,
            refreshLeaseUntil: undefined,
            refreshRefusals: undefined,
            status: "connected",
            tokenExpiresAt: args.tokenExpiresAt,
        });

        return { applied: true, current: args.encryptedTokens };
    });

/**
 * The right to exchange this grant's refresh token. A rotating provider may refuse a token it has already honoured, or revoke the
 * whole grant for the reuse, so a run and the background refresh must not both send it. One caller claims; the rest take the pair it
 * stores (or, while their own token lives, wait for it). The claim lapses on its own, so a holder that died frees the grant.
 */
export const claimRefreshLease = internalMutation
    .input({ expectedEncryptedTokens: v.string(), grant: vGrantRef })
    .output(
        v.object({
            claimed: v.boolean(),
            current: v.union(v.string(), v.null()),
            leaseUntil: v.optional(v.number()),
            server: v.optional(vGrantServer),
        }),
    )
    .mutation(async ({ args: { expectedEncryptedTokens, grant }, ctx }) => {
        const row = await getGrantRow(ctx, grant);

        if (!row) {
            return { claimed: false, current: null };
        }

        const current = row.encryptedTokens ?? null;

        if (current !== expectedEncryptedTokens || (row.refreshLeaseUntil !== undefined && row.refreshLeaseUntil > ctx.now)) {
            return { claimed: false, current };
        }

        // The lease's end doubles as its owner's token: a later claim ends later, so one caller's release never matches another's.
        const leaseUntil = ctx.now + REFRESH_LEASE_MS;

        await patchRow(ctx.db, grant.table, row, { refreshLeaseUntil: leaseUntil });

        const server = serverOf(row);

        return { claimed: true, current, leaseUntil, ...(server && { server }) };
    });

/**
 * The exchange failed: give the grant back at once instead of at the lease's end. Only the lease this caller claimed, on the pair
 * it claimed it for: a sign-in that replaced the pair, or a later claim after this one lapsed, is left alone.
 *
 * `refused`: the provider answered and said no. Refusals in a row are counted on the row (a stored pair or a new sign-in ends the row of
 * them), and the answer is whether they are for good by now (`isRefusedForGood`), so a grant whose provider never says `invalid_grant` is
 * not tried for ever.
 */
export const releaseRefreshLease = internalMutation
    .input({ expectedEncryptedTokens: v.string(), grant: vGrantRef, leaseUntil: v.optional(v.number()), refused: v.optional(v.boolean()) })
    .output(v.boolean())
    .mutation(async ({ args: { expectedEncryptedTokens, grant, leaseUntil, refused }, ctx }) => {
        const row = await getGrantRow(ctx, grant);

        if (row?.refreshLeaseUntil === undefined || row.refreshLeaseUntil !== leaseUntil || row.encryptedTokens !== expectedEncryptedTokens) {
            return false;
        }

        if (refused !== true) {
            await patchRow(ctx.db, grant.table, row, { refreshLeaseUntil: undefined });

            return false;
        }

        const refusals = { count: (row.refreshRefusals?.count ?? 0) + 1, since: row.refreshRefusals?.since ?? ctx.now };

        await patchRow(ctx.db, grant.table, row, { refreshLeaseUntil: undefined, refreshRefusals: refusals });

        return isRefusedForGood(refusals, ctx.now);
    });

/**
 * Written by the callers that learned a grant is unusable. With `expectedEncryptedTokens`, only while the row still holds the
 * ciphertext that failed: a pair renewed in the meantime is never marked expired by a verdict about the old one.
 */
export const markConnectorStatus = internalMutation
    .input({ expectedEncryptedTokens: v.optional(v.string()), grant: vGrantRef, lastError: v.optional(v.string()), status: vConnectorStatus })
    .output(v.null())
    .mutation(async ({ args: { expectedEncryptedTokens, grant, lastError, status }, ctx }) => {
        const row = await getGrantRow(ctx, grant);

        if (row && (expectedEncryptedTokens === undefined || row.encryptedTokens === expectedEncryptedTokens)) {
            await patchRow(ctx.db, grant.table, row, { lastError: lastError?.slice(0, 500), status });
        }

        return null;
    });

/** A run took this grant's token: stamp `lastUsedAt`, at most once an hour whatever the caller believes. */
export const touchGrantUsed = internalMutation
    .input({ grant: vGrantRef })
    .output(v.null())
    .mutation(async ({ args: { grant }, ctx }) => {
        const row = await getGrantRow(ctx, grant);

        if (row && row.status !== "disconnected" && (row.lastUsedAt === undefined || ctx.now - row.lastUsedAt >= LAST_USED_WRITE_INTERVAL_MS)) {
            await patchRow(ctx.db, grant.table, row, { lastUsedAt: ctx.now });
        }

        return null;
    });

/** Queues the revocation of a pair a mutation is dropping and nobody has revoked: from the mutation itself, so no answer has to come back for it. */
const queueRevocation = async (grant: GrantRef, row: Doc<"mcpServerGrants"> | Doc<"userConnectors">, revokedTokens: ReadonlyArray<string>): Promise<void> => {
    const { encryptedTokens, oauthClient } = row;

    if (encryptedTokens === undefined || oauthClient === undefined || revokedTokens.includes(encryptedTokens) || !canRevokeGrant(oauthClient)) {
        return;
    }

    const server = serverOf(row);

    try {
        await enqueueJob(internal.connectors.refresh_sweep.revokePairLater, { attempt: 0, encryptedTokens, grant, oauthClient, ...(server && { server }) });
    } catch {
        // The person asked for the credentials to go from here: that never waits on the queue.
        toolsLogger.error("[connectors] a dropped pair was not revoked, and its revocation could not be queued");
    }
};

/** What a grant of the catalogue loses when it is disconnected. */
const NO_CREDENTIALS = {
    encryptedTokens: undefined,
    hasRefreshToken: undefined,
    kvTokenKey: undefined,
    lastError: undefined,
    oauthClient: undefined,
    refreshLeaseUntil: undefined,
    refreshRefusals: undefined,
    status: "disconnected" as const,
    tokenExpiresAt: undefined,
};

/**
 * Disconnect: drop every secret, keep the row (and its stats) as history. `revokedTokens` is the pair the caller has revoked: another one, renewed
 * since the caller read it, is revoked by a queued job.
 */
export const clearConnectorGrant = internalMutation
    .input({ connectorId: v.id("userConnectors"), revokedTokens: v.optional(v.string()), userId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args: { connectorId, revokedTokens, userId }, ctx }) => {
        const row = await ctx.db.get("userConnectors", connectorId);

        if (!row || row.userId !== userId) {
            return false;
        }

        await queueRevocation({ id: row._id, table: "userConnectors" }, row, revokedTokens === undefined ? [] : [revokedTokens]);
        await patchRow(ctx.db, "userConnectors", row, NO_CREDENTIALS);

        // The catalogue is another database: a read that fails must not keep the person from disconnecting. The allow then goes with their next change of it.

        const definition = await ctx.db.connectorDefinitions.findFirst({ where: { _id: row.connectorDefinitionId } }).catch(() => null);

        if (definition) {
            await forgetConnector(ctx, userId, definition.slug);
        }

        return true;
    });

/**
 * Account erasure, right after the providers were asked to revoke every grant (`revokedTokens`: those that did): the credentials go now, not with the rows many steps
 * later, so a refresh that ends meanwhile finds nothing to store in and revokes its own pair. One that stored in between, and one whose provider did not answer, is
 * revoked by a queued job.
 */
export const dropGrantsOfUser = internalMutation
    .input({ revokedTokens: v.array(v.string()), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args: { revokedTokens, userId }, ctx }) => {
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

        for (const row of connectors) {
            if (row.encryptedTokens === undefined) {
                continue;
            }

            await queueRevocation({ id: row._id, table: "userConnectors" }, row, revokedTokens);
            await patchRow(ctx.db, "userConnectors", row, NO_CREDENTIALS);
        }

        for (const row of servers) {
            await queueRevocation({ id: row._id, table: "mcpServerGrants" }, row, revokedTokens);
            await ctx.db.delete("mcpServerGrants", row._id);
        }

        return null;
    });
