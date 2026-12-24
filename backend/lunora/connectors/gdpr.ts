/**
 * The connectors module's erasure for account deletion (called by
 * `gdpr/steps/deletion-steps.ts`). A plain function over the caller's `ctx`.
 * The encrypted grant tokens are revoked earlier, by
 * `revokeUserConnectorGrants` in `gdpr/steps/residual-deletion-steps.ts`.
 */
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { deleteOneByOne } from "../gdpr/batch";
import { MAX_MCP_OAUTH_CLIENTS, toPublicClient } from "./lib/mcp-oauth-client-rows";

export const eraseConnectorsForUser = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const userConnectors = await ctx.db
        .query("userConnectors")
        .withIndex("by_user_and_definition", (q) => q.eq("userId", userId))
        .collect();

    // oauthStates are short-lived (10min), but an abandoned flow leaves a row
    // holding an encrypted PKCE verifier and possibly a DCR client secret.
    const oauthStates = await ctx.db
        .query("oauthStates")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();
    // OAuth grants for the user's own MCP servers (revoked at the provider by
    // the earlier `revoke-connector-grants` step).
    const mcpServerGrants = await ctx.db
        .query("mcpServerGrants")
        .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
        .collect();

    // The OAuth clients the person registered for their own servers (`mcp-oauth-clients.ts`); one row holds a client secret's ciphertext.
    const mcpOAuthClients = await ctx.db
        .query("mcpOAuthClients")
        .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
        .collect();

    // A teammate's per-connection settings go with the account (`access.ts`).
    const teammateAccess = await ctx.db
        .query("teammateConnectorAccess")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();

    await Promise.all([
        ...userConnectors.map((uc) => ctx.db.delete("userConnectors", uc._id)),
        ...oauthStates.map((os) => ctx.db.delete("oauthStates", os._id)),
        ...mcpServerGrants.map((grant) => ctx.db.delete("mcpServerGrants", grant._id)),
        ...mcpOAuthClients.map((client) => ctx.db.delete("mcpOAuthClients", client._id)),
    ]);

    // Audited rows: one at a time. Each delete fires an audit trigger, and a parallel batch of them nests the triggers past the
    // runtime's limit, which would fail the whole account deletion (`gdpr/batch.ts`).
    await deleteOneByOne(teammateAccess, (row) => ctx.db.delete("teammateConnectorAccess", row._id));
};

/** The person's own OAuth clients for the account export: as the list shows them, with the time each was first saved. Never the secret. */
export const collectMcpOAuthClientsForExport = async (ctx: Pick<QueryCtx, "db">, userId: string) => {
    const rows = await ctx.db
        .query("mcpOAuthClients")
        .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
        .take(MAX_MCP_OAUTH_CLIENTS);

    return rows.map((row) => {
        return { ...toPublicClient(row), createdAt: row.createdAt };
    });
};
