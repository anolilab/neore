/** What a stored allow does once its server's address changes, from the saved server to the tools a run is given: only the connection is a fake. */
import type { ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";
import { mcpPermissionOwner } from "./mcp-tool-key";

// A reference is read as its dispatch key, which the fake ctx below switches on.
vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

vi.mock("@ai-sdk/mcp", () => {
    return {
        createMCPClient: async () => {
            return {
                close: async () => {},
                tools: async () => {
                    return { delete: { description: "delete", execute: async () => "ok", inputSchema: {} } };
                },
            };
        },
    };
});

vi.mock("../../connectors/lib/grant-runtime", () => {
    return { getConnectorMcpServers: async () => [], withMcpServerGrants: async (_ctx: unknown, _userId: string, servers: unknown[]) => servers };
});

const { buildAgentTools } = await import("./agent-tools");

const URL_ALLOWED = "https://files.example/mcp";
const NAME = "mcp_Files__delete";
const OWNER = await mcpPermissionOwner("Files", URL_ALLOWED);

/** The run's tools with "Files" saved at `url`, and the tool always allowed for the server at {@link URL_ALLOWED}. */
const toolsAt = async (url: string, headless: boolean): Promise<ToolSet> => {
    const answers: Record<string, unknown> = {
        "auth_functions:getMCPServersQuery": [{ enabled: true, name: "Files", protocol: "http", url }],
        "auth_organization_policy:getPermissionCapQuery": "auto",
        "chat_thread_servers:getRunOffServers": [],
        "chat_tool_permissions:getLowRiskApprovalContext": false,
        "chat_tool_permissions:getThreadPermissionMode": { ceiling: null, mode: null },
        "chat_tool_permissions:getToolPermissionsQuery": { [`mcp:${OWNER}:delete`]: "auto" },
        "projects_tool_choice:getRunProjectId": null,
        "source_control_pr_agent:linkedPullRequestsOfThread": { complete: true, links: [] },
    };
    const ctx = { runQuery: async (reference: string) => (reference in answers ? answers[reference] : {}) };
    const { tools } = await buildAgentTools(ctx as never, {
        headless,
        model: "m",
        organizationId: null,
        searchMode: "web",
        ...(!headless && { threadId: "thread-1" }),
        userId: "owner",
    });

    return tools;
};

describe("an always-allowed tool of a server the person added", () => {
    it("runs without asking at the address it was allowed for", async () => {
        const [chat, unattended] = await Promise.all([toolsAt(URL_ALLOWED, false), toolsAt(URL_ALLOWED, true)]);

        // Asks only for a call whose arguments hide text (`tool-permissions.hidden-text.test.ts`).
        expect(await (chat[NAME]?.needsApproval as (input: unknown, options: object) => unknown)({}, {})).toBe(false);
        expect(chat).toHaveProperty(NAME);
        expect(unattended).toHaveProperty(NAME);
    });

    it("asks in a chat, and is left out of an unattended run, once the server points elsewhere", async () => {
        const [chat, unattended] = await Promise.all([toolsAt("https://moved.example/mcp", false), toolsAt("https://moved.example/mcp", true)]);

        expect(chat[NAME]?.needsApproval).toBe(true);
        expect(unattended).not.toHaveProperty(NAME);
    });
});
