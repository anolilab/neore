/**
 * How a coding agent on a paired computer names the person's MCP servers and connected apps (`acp/mcp-proxy.ts`), and which it may use.
 *
 * The person allows each server by its key (`bots/tool-selectors.ts`: `mcp=<address>`, `connector=<slug>`), so an edited address or another server
 * under the same name is not allowed by itself. The computer is told an id made of the kind and the name, never the key, which holds the address.
 */
import type { MCPServerConfig } from "../../chat/lib/mcp-tools";

/** At most this many servers allowed at once: each is a program of its own beside the agent. */
export const MAX_CODING_AGENT_SERVERS = 20;

type NamedServer = Pick<MCPServerConfig, "connectorSlug" | "name">;

/** The id a computer names a server by. */
export const hostServerId = (server: NamedServer): string =>
    server.connectorSlug === undefined ? `server:${server.name}` : `connector:${server.connectorSlug}`;

/** The servers whose id names one server alone: two saved servers under one name are both left out, since a call could not say which it means. */
export const uniquelyNamed = <Server extends NamedServer>(servers: ReadonlyArray<Server>): Server[] => {
    const counts = new Map<string, number>();

    for (const server of servers) {
        const id = hostServerId(server);

        counts.set(id, (counts.get(id) ?? 0) + 1);
    }

    return servers.filter((server) => counts.get(hostServerId(server)) === 1);
};
