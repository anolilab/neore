import { REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";
import { describe, expect, it } from "vitest";

import { toolDisplayName } from "../chat/turn-summary";
import type { ToolPart } from "../types/message";
import { resolveMcpToolName } from "./mcp-tool-name";

const part = (runtimeName: string, neore?: NonNullable<ToolPart["callProviderMetadata"]>["neore"]) => {
    return { type: `tool-${runtimeName}` as const, ...(neore && { callProviderMetadata: { neore } }) };
};

describe("a tool call of a server whose person deleted their account", () => {
    it("is marked, keeps the tool's own name, and never reads the server out of the label", () => {
        const stamped = part(REMOVED_SERVER_TOOL_NAME, { mcpServerName: "Tool", mcpServerRemoved: true, mcpToolName: "search_mail" });

        expect(resolveMcpToolName(stamped)).toStrictEqual({ serverName: "Tool", serverRemoved: true, toolName: "search_mail" });
        expect(toolDisplayName(stamped)).toBe("search_mail");
    });

    it("has no names at all without the label, as a public page and an organization reader see it", () => {
        expect(resolveMcpToolName(part(REMOVED_SERVER_TOOL_NAME))).toStrictEqual({
            serverName: "Tool",
            serverRemoved: true,
            toolName: REMOVED_SERVER_TOOL_NAME,
        });
        expect(toolDisplayName(part(REMOVED_SERVER_TOOL_NAME))).toBe(REMOVED_SERVER_TOOL_NAME);
    });

    it("keeps the tool's part of the runtime name where there is no label", () => {
        expect(resolveMcpToolName(part("mcp_removed__search_mail"))).toStrictEqual({ serverName: "Tool", serverRemoved: true, toolName: "search_mail" });
    });

    it("leaves a server of somebody else who called it Tool alone", () => {
        expect(resolveMcpToolName(part("mcp_Tool__list", { mcpServerName: "Tool", mcpToolName: "list" }))).toStrictEqual({
            serverName: "Tool",
            toolName: "list",
        });
    });
});
