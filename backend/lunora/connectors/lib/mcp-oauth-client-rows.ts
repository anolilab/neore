/**
 * The rows of the person's own OAuth clients (`mcp-oauth-clients.ts`), as plain functions over `ctx.db` so other modules
 * (settings save, account export) reach the table through this surface. No builders here.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";

/** Clients one person may keep. Saving a server list drops the clients of servers no longer in it (`pruneMcpOAuthClients`), so a row counts only while its server is saved. */
export const MAX_MCP_OAUTH_CLIENTS = 100;

export const ownClients = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<Doc<"mcpOAuthClients">[]> =>
    await ctx.db
        .query("mcpOAuthClients")
        .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
        .take(MAX_MCP_OAUTH_CLIENTS + 1);

/** What a client row shows: never the secret or its ciphertext. */
export const toPublicClient = (row: Doc<"mcpOAuthClients">) => {
    return {
        clientId: row.clientId,
        hasSecret: row.encryptedClientSecret !== undefined,
        serverName: row.serverName,
        serverUrl: row.serverUrl,
        updatedAt: row.updatedAt,
    };
};

/**
 * Forgets the clients of servers that are no longer in the person's saved list (removed, renamed or re-pointed), so a
 * secret never outlives its server and adding the same server again does not start with the old client. Called where the
 * server list is saved.
 */
export const pruneMcpOAuthClients = async (ctx: Pick<MutationCtx, "db">, userId: string, servers: { name: string; url: string }[]): Promise<void> => {
    const saved = new Set(servers.map((server) => JSON.stringify([server.name, server.url])));

    const rows = await ownClients(ctx, userId);

    for (const row of rows) {
        if (!saved.has(JSON.stringify([row.serverName, row.serverUrl]))) {
            await ctx.db.delete("mcpOAuthClients", row._id);
        }
    }
};
