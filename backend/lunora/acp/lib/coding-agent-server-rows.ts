/**
 * Forgetting that coding agents may use a server (`userSettings.codingAgentServers`) once the server is gone: called in the write that removes it, by the
 * settings save for a server the person added and by the disconnect of a connected app. A server that comes back is asked about again.
 */
import type { MutationCtx } from "../../_generated/server";
import { saveUserSettings } from "../../auth/lib/preference-writes";
import { connectorServerKey, mcpServerKey } from "../../bots/tool-selectors";

const forgetCodingAgentServers = async (ctx: Pick<MutationCtx, "db">, userId: string, isGone: (key: string) => boolean): Promise<void> => {
    const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
    const allowed = settings?.codingAgentServers ?? [];
    const kept = allowed.filter((key) => !isGone(key));

    if (kept.length < allowed.length) {
        await saveUserSettings(ctx.db, settings, userId, { codingAgentServers: kept }, null);
    }
};

/** The person saved their list of servers: those no longer in it are forgotten. */
export const forgetGoneServers = async (ctx: Pick<MutationCtx, "db">, userId: string, servers: ReadonlyArray<{ url: string }>): Promise<void> => {
    const saved = new Set(servers.map((server) => mcpServerKey(server.url)));

    await forgetCodingAgentServers(ctx, userId, (key) => key.startsWith("mcp=") && !saved.has(key));
};

/** The person disconnected an app. */
export const forgetConnector = async (ctx: Pick<MutationCtx, "db">, userId: string, slug: string): Promise<void> => {
    await forgetCodingAgentServers(ctx, userId, (key) => key === connectorServerKey(slug));
};
