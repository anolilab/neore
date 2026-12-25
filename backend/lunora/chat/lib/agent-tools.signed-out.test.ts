/**
 * A connector the person signed in to that this run could not use is reported by `buildAgentTools` (so the run can tell the
 * model and leave a note on the reply), only for the run that asks, only with the rollout flag on, and only for a connector
 * with no server in the run. A failed read never fails the run.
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

vi.mock("./mcp-tools", () => {
    return {
        closeMCPClients: async () => undefined,
        getMCPTools: async () => {
            return { clients: [], descriptors: new Map(), errors: [], tools: {} };
        },
    };
});

const flag = vi.hoisted(() => {
    return { asked: 0, on: true };
});

vi.mock("../../lib/feature-flag", () => {
    return {
        isFeatureFlagEnabled: async () => {
            flag.asked += 1;

            return flag.on;
        },
    };
});

/** The servers `getConnectorMcpServers` built: a connector that revived by a refresh is one of them. */
let built: { connectorSlug: string; enabled: true; name: string; url: string }[];

vi.mock("../../connectors/lib/grant-runtime", () => {
    return {
        getConnectorMcpServers: async () => built,
        withMcpServerGrants: async (_ctx: unknown, _userId: string, servers: unknown[]) => servers,
    };
});

const { buildAgentTools } = await import("./agent-tools");

const NOTION = { kind: "signed_out" as const, name: "Notion", slug: "notion" };
const LINEAR = { kind: "error" as const, name: "Linear", slug: "linear" };

const WIKI = { kind: "signed_out" as const, name: "Our wiki", slug: "Our wiki", source: "server" as const };

let listed: unknown[] | "fail";
let listReads: number;
/** The servers the person added. One signed in to carries its grant (`oauth`). */
let own: { enabled: true; name: string; oauth?: unknown; url: string }[];
let serverReads: number;

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string) => {
            switch (reference) {
                case "auth_functions:getMCPServersQuery": {
                    return own;
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return "auto";
                }
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return {};
                }
                case "connectors_signed_out:listSignedOutConnectors": {
                    listReads += 1;

                    if (listed === "fail") {
                        throw new Error("read failed");
                    }

                    return listed;
                }
                case "connectors_signed_out:listSignedOutServers": {
                    serverReads += 1;

                    return [WIKI];
                }
                default: {
                    return null;
                }
            }
        }),
    }) as never;

const base = { model: "m", organizationId: null, searchMode: "chat" as const, userId: "owner" };

beforeEach(() => {
    built = [];
    flag.asked = 0;
    flag.on = true;
    listed = [NOTION, LINEAR];
    listReads = 0;
    own = [];
    serverReads = 0;
});

describe("the connectors a run could not use", () => {
    it("names each one with no server in the run", async () => {
        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result.signedOutConnectors).toStrictEqual([NOTION, LINEAR]);
    });

    it("leaves out a connector that has a server in this run, because a refresh revived it", async () => {
        built = [{ connectorSlug: "notion", enabled: true, name: "Notion", url: "https://mcp.example.com" }];

        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result.signedOutConnectors).toStrictEqual([LINEAR]);
    });

    it("reports nothing, and reads nothing, for a run that did not ask", async () => {
        const result = await buildAgentTools(ctx(), base);

        expect(result).not.toHaveProperty("signedOutConnectors");
        expect(listReads).toBe(0);
        expect(flag.asked).toBe(0);
    });

    it("reports nothing while the rollout flag is off for the person", async () => {
        flag.on = false;

        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result).not.toHaveProperty("signedOutConnectors");
        expect(flag.asked).toBe(1);
    });

    it("reports nothing when every connector is usable, and never waits for the rollout flag then", async () => {
        listed = [];

        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result).not.toHaveProperty("signedOutConnectors");
        expect(flag.asked).toBe(0);
    });

    it("builds the run all the same when the read fails", async () => {
        listed = "fail";

        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result).not.toHaveProperty("signedOutConnectors");
        expect(result.tools).toStrictEqual({});
    });

    it("names a server the person added too, when the run has it without a sign-in", async () => {
        own = [{ enabled: true, name: "Our wiki", url: "https://notes.example.com/mcp" }];

        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result.signedOutConnectors).toStrictEqual([NOTION, LINEAR, WIKI]);
    });

    it("reads no server's grant when each has its sign-in, or the run has none", async () => {
        own = [{ enabled: true, name: "Our wiki", oauth: {}, url: "https://notes.example.com/mcp" }];

        const result = await buildAgentTools(ctx(), { ...base, reportSignedOutConnectors: true });

        expect(result.signedOutConnectors).toStrictEqual([NOTION, LINEAR]);
        expect(serverReads).toBe(0);
    });
});
