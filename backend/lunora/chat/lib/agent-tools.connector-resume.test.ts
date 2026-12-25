/**
 * A run that resumes after the person signed a connector in again builds its tools anew: the MCP clients are connected from the grant
 * as it reads then, never carried over from the run that paused. Two builds over one grant that changed between them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";

vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

vi.mock("./tool-builder", () => {
    return {
        getToolsForModelAndMode: () => {
            return {};
        },
        listBuiltInTools: () => [],
        PULL_REQUEST_TOOLS: [],
    };
});

interface Server {
    connectorSlug?: string;
    headers?: { key: string; value: string }[];
}

/** What each `getMCPTools` call was handed, and the clients it opened. */
const connected = vi.hoisted(() => {
    return { opened: [] as unknown[], servers: [] as Server[][] };
});

vi.mock("./mcp-tools", () => {
    return {
        closeMCPClients: async () => undefined,
        getMCPTools: async (servers: Server[]) => {
            const client = { id: connected.opened.length };

            connected.servers.push(servers);
            connected.opened.push(client);

            return { clients: [client], descriptors: new Map(), errors: [], tools: {} };
        },
    };
});

vi.mock("../../lib/feature-flag", () => {
    return { isFeatureFlagEnabled: async () => true };
});

/** The grant's token as the row reads at each build. */
const grant = { token: "old-token" };

vi.mock("../../connectors/lib/grant-runtime", () => {
    return {
        getConnectorMcpServers: async () => [
            {
                connectorSlug: "notion",
                enabled: true,
                headers: [{ key: "Authorization", value: `Bearer ${grant.token}` }],
                name: "Notion",
                url: "https://mcp.example.com",
            },
        ],
        withMcpServerGrants: async (_ctx: unknown, _userId: string, servers: unknown[]) => servers,
    };
});

const { buildAgentTools } = await import("./agent-tools");

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string) => {
            switch (reference) {
                case "auth_functions:getMCPServersQuery": {
                    return [];
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return "auto";
                }
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return {};
                }
                default: {
                    return null;
                }
            }
        }),
    }) as never;

const options = { model: "m", organizationId: null, pauseForConnectorSignIn: true, searchMode: "chat" as const, userId: "owner" };

beforeEach(() => {
    connected.opened.length = 0;
    connected.servers.length = 0;
    grant.token = "old-token";
});

describe("the tools of a run that resumes after a sign-in", () => {
    it("connect the connector with the token the grant holds now, on a client of their own", async () => {
        const first = await buildAgentTools(ctx(), options);

        grant.token = "new-token";

        const resumed = await buildAgentTools(ctx(), options);

        const header = (servers: Server[]) => servers.find((server) => server.connectorSlug === "notion")?.headers?.[0]?.value;

        expect(header(connected.servers[0] ?? [])).toBe("Bearer old-token");
        expect(header(connected.servers[1] ?? [])).toBe("Bearer new-token");
        expect(connected.opened).toHaveLength(2);
        expect(resumed.mcpClients).not.toStrictEqual(first.mcpClients);
    });
});
