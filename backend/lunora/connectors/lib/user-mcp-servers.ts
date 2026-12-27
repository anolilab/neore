/**
 * Every MCP server a user can reach, as live configs: their own saved servers
 * (with a bearer token where they signed in) followed by their connected
 * connectors. Tokens stay server-side — callers connect with these configs and
 * never return them to the browser.
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import type { MCPServerConfig } from "../../chat/lib/mcp-tools";
import { sharedServerKeys } from "../../projects/tool-choice-rules";
import type { ConnectorGrant } from "./grant-runtime";
import { getConnectorMcpServers, withMcpServerGrants } from "./grant-runtime";

/** Which servers to set up: a server not kept gets no token read or refreshed (`withMcpServerGrants`, `getConnectorMcpServers`). */
export interface ServerKeep {
    connector?: (slug: string) => boolean;
    /**
     * `shared` holds the addresses more than one of the user's saved servers have, taken from the list THIS lookup resolves, never from an
     * earlier read: a server saved in between must not slip past the rule that a shared address names neither.
     */
    server?: (server: MCPServerConfig, shared: ReadonlySet<string>) => boolean;
}

const resolveWithSharedKeys = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    keep?: ServerKeep,
): Promise<{ servers: MCPServerConfig[]; shared: ReadonlySet<string> }> => {
    const saved = (await ctx.runQuery(internal.auth.functions.getMCPServersQuery, { userId })) as MCPServerConfig[];
    const shared = sharedServerKeys(saved.map((server) => server.url));
    const keepServer = keep?.server;
    const [signedIn, connectors] = await Promise.all([
        withMcpServerGrants(ctx, userId, saved, { keep: keepServer && ((server) => keepServer(server, shared)) }).catch(() => saved),
        getConnectorMcpServers(ctx, userId, keep?.connector).catch((): MCPServerConfig[] => []),
    ]);

    return { servers: [...signedIn, ...connectors], shared };
};

export const resolveUserMcpServers = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    keep?: ServerKeep,
): Promise<MCPServerConfig[]> => {
    const { servers } = await resolveWithSharedKeys(ctx, userId, keep);

    return servers;
};

/**
 * One server by the name the chat recorded for a tool (`mcpLabels.serverName`).
 * The user's own server wins a name clash, as it does in the agent's tool set.
 */
export const findUserMcpServer = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    userId: string,
    serverName: string,
    keep?: ServerKeep,
): Promise<MCPServerConfig | null> => {
    const { servers, shared } = await resolveWithSharedKeys(ctx, userId, keep);
    const found = servers.find((server) => server.name === serverName) ?? null;

    // The list was read again since the caller's own check: an address edited, or a server added, in between must not hand back a server the choice leaves out.
    if (found !== null && found.connectorSlug === undefined && keep?.server?.(found, shared) === false) {
        return null;
    }

    return found;
};

/**
 * Which server a name means, as {@link findUserMcpServer} would pick it, read from the stored lists alone: no sign-in
 * or connector token is resolved or refreshed. For a caller that only needs the tool's permission key.
 */
export const findUserMcpServerIdentity = async (
    ctx: Pick<ActionCtx, "runQuery">,
    userId: string,
    serverName: string,
): Promise<Pick<MCPServerConfig, "connectorSlug" | "name" | "url"> | null> => {
    const saved = (await ctx.runQuery(internal.auth.functions.getMCPServersQuery, { userId })) as MCPServerConfig[];

    const own = saved.find((server) => server.name === serverName);

    if (own) {
        return { name: own.name, url: own.url };
    }

    const grants = (await ctx.runQuery(internal.connectors.store.listConnectorGrants, { userId })) as ConnectorGrant[];
    const grant = grants.find((candidate) => candidate.name === serverName);

    return grant ? { connectorSlug: grant.slug, name: grant.name, url: grant.mcpUrl } : null;
};
