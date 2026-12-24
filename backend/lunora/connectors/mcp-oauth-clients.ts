/**
 * The OAuth client a person registered themselves, at the authorization server of one of their own MCP servers, for servers
 * that offer no dynamic registration and no hosted client document.
 *
 * Only the client id and an optional client secret are kept, per server name AND url (as a grant is). The secret is
 * encrypted (`lib/token-crypto.ts`) and no procedure a client can call, export, log line or event returns it or its
 * ciphertext: the list says only `hasSecret`. The one reader of the ciphertext is the internal `getOwnClientForSignIn`. The server's address is read from the person's saved servers, never taken from the request.
 */
import { LunoraError, v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { hasAccountMove, isErasing } from "../lib/account-moves";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { onOwnShard } from "../lib/own-shard";
import { patchRow } from "../lib/patch";
import { MAX_MCP_OAUTH_CLIENTS, ownClients, toPublicClient } from "./lib/mcp-oauth-client-rows";
import { encryptConnectorSecret } from "./lib/token-crypto";

const CLIENT_ID_MAX = 512;
const CLIENT_SECRET_MAX = 2048;
const SERVER_NAME_MAX = 200;

const vServerName = v.string().check((value) => value.length > 0 && value.length <= SERVER_NAME_MAX, { message: "Invalid server name" });

const vMcpOAuthClient = v.object({
    clientId: v.string(),
    // Whether a secret is stored. The secret itself is never returned.
    hasSecret: v.boolean(),
    serverName: v.string(),
    serverUrl: v.string(),
    updatedAt: v.number(),
});

const refuseImpersonation = (impersonatedBy: string | null | undefined): void => {
    // An admin acting as the owner must not point the owner's sign-in at a client of the admin's choosing.
    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "OAuth clients cannot be changed while impersonating");
    }
};

const assertOwnShard = (userId: string): void => {
    if (!onOwnShard(userId)) {
        throw new LunoraError("FORBIDDEN", "OAuth clients are saved on your own account only");
    }
};

/** The caller's saved clients: server, client id, whether a secret is stored. Never the secret or its ciphertext. */
export const listMcpOAuthClients = authQuery
    .input({})
    .output(v.object({ clients: v.array(vMcpOAuthClient) }))
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;

        if (!onOwnShard(userId)) {
            return { clients: [] };
        }

        const rows = await ownClients(ctx, userId);

        return {
            clients: rows.slice(0, MAX_MCP_OAUTH_CLIENTS).map((row) => toPublicClient(row)),
        };
    });

/**
 * Saves the client for one of the caller's saved MCP servers, replacing the one kept for it. A secret left out keeps the
 * stored secret while the client id is unchanged, and none once the id changes (a secret belongs to its client id);
 * `clearSecret` removes it. The server's address comes from the saved server, so a client is never bound to an address the
 * request names.
 */
export const saveMcpOAuthClient = authMutation
    .use(rateLimit("connectors/oauth"))
    .input({
        clearSecret: v.optional(v.boolean()),
        clientId: v.string().check((value) => value.trim().length > 0 && value.length <= CLIENT_ID_MAX, { message: "Invalid client id" }),
        // Sensitive: the runtime keeps it out of request logs and validation errors.
        clientSecret: v.optional(
            v.sensitive(v.string().check((value) => value.length > 0 && value.length <= CLIENT_SECRET_MAX, { message: "Invalid client secret" })),
        ),
        serverName: vServerName,
    })
    .output(v.object({ hasSecret: v.boolean(), updatedAt: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        refuseImpersonation(impersonatedBy);
        assertOwnShard(userId);

        if (await isErasing(ctx, userId)) {
            throw new LunoraError("FORBIDDEN", "This account is being deleted, so no client can be saved.", { data: { code: "ACCOUNT_DELETING" } });
        }

        if (await hasAccountMove(ctx, userId, "merging")) {
            throw new LunoraError("FORBIDDEN", "This account is being merged, so no client can be saved.", { data: { code: "ACCOUNT_MERGING" } });
        }

        if (args.clearSecret === true && args.clientSecret !== undefined) {
            throw new LunoraError("BAD_REQUEST", "Send a new secret or ask to clear it, not both");
        }

        const preferences = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();
        const server = preferences?.mcpServers?.find((candidate) => candidate.name === args.serverName);

        if (!server) {
            throw new LunoraError("NOT_FOUND", `MCP server "${args.serverName}" not found — save it first`);
        }

        const clientId = args.clientId.trim();
        const saved = await ownClients(ctx, userId);
        const current = saved.find((row) => row.serverName === server.name && row.serverUrl === server.url);
        // A row for this name at another address belongs to the server before it was re-pointed: it never applies again.
        const stale = saved.filter((row) => row.serverName === server.name && row.serverUrl !== server.url);

        if (!current && saved.length - stale.length >= MAX_MCP_OAUTH_CLIENTS) {
            throw new LunoraError("BAD_REQUEST", `You can keep at most ${MAX_MCP_OAUTH_CLIENTS} OAuth clients`);
        }

        let encryptedClientSecret: string | undefined;

        if (args.clientSecret !== undefined) {
            encryptedClientSecret = await encryptConnectorSecret(args.clientSecret);
        } else if (current && current.clientId === clientId && args.clearSecret !== true) {
            encryptedClientSecret = current.encryptedClientSecret;
        }

        for (const row of stale) {
            await ctx.db.delete("mcpOAuthClients", row._id);
        }

        if (current) {
            // The version always moves forward, so two saves in one millisecond still tell apart.
            const updatedAt = Math.max(ctx.now, current.updatedAt + 1);

            await patchRow(ctx.db, "mcpOAuthClients", current, { clientId, encryptedClientSecret, updatedAt });
            ctx.log.event("connectors.mcp_oauth_client_saved", { created: false, hasSecret: encryptedClientSecret !== undefined });

            return { hasSecret: encryptedClientSecret !== undefined, updatedAt };
        }

        await ctx.db.insert("mcpOAuthClients", {
            clientId,
            createdAt: ctx.now,
            ...(encryptedClientSecret !== undefined && { encryptedClientSecret }),
            serverName: server.name,
            serverUrl: server.url,
            updatedAt: ctx.now,
            userId,
        });
        ctx.log.event("connectors.mcp_oauth_client_saved", { created: true, hasSecret: encryptedClientSecret !== undefined });

        return { hasSecret: encryptedClientSecret !== undefined, updatedAt: ctx.now };
    });

/**
 * The client one person saved for one server at one address, for starting a sign-in (`mcp-servers.ts`). Internal: it returns the
 * secret's ciphertext, which only the flow may copy into its own row and never a client may see.
 */
export const getOwnClientForSignIn = internalQuery
    .input({ serverName: vServerName, serverUrl: v.string(), userId: v.string() })
    .output(v.union(v.object({ clientId: v.string(), encryptedClientSecret: v.optional(v.string()) }), v.null()))
    .query(async ({ args, ctx }) => {
        const rows = await ownClients(ctx, args.userId);
        const row = rows.find((candidate) => candidate.serverName === args.serverName && candidate.serverUrl === args.serverUrl);

        if (!row) {
            return null;
        }

        return { clientId: row.clientId, ...(row.encryptedClientSecret !== undefined && { encryptedClientSecret: row.encryptedClientSecret }) };
    });

/** Forgets the caller's client for a server. A grant already issued keeps working: it holds its own copy of the client. */
export const deleteMcpOAuthClient = authMutation
    .use(rateLimit("connectors/oauth"))
    .input({ serverName: vServerName })
    .output(v.object({ deleted: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        refuseImpersonation(impersonatedBy);
        assertOwnShard(userId);

        const saved = await ownClients(ctx, userId);
        const rows = saved.filter((row) => row.serverName === args.serverName);

        for (const row of rows) {
            await ctx.db.delete("mcpOAuthClients", row._id);
        }

        ctx.log.event("connectors.mcp_oauth_client_deleted", { deleted: rows.length > 0 });

        return { deleted: rows.length > 0 };
    });
