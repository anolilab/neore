import { REMOVED_SERVER_LABEL, REMOVED_SERVER_PREFIX, REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";

import type { ToolPart } from "../types/message";

export interface McpToolName {
    serverName: string;
    /** The server's name went with its person's account: the app words both names itself (`REMOVED_SERVER_TOOL_NAME` stands for a tool name that went too). */
    serverRemoved?: true;
    toolName: string;
}

const TOOL_PREFIX_RE = /^tool-/;

/**
 * Guess server and tool from a runtime name such as `mcp_My_Server__list_files`.
 * Lossy — spaces come back from underscores and a `_2` collision suffix stays on
 * the tool — so only for parts saved before the backend labelled MCP calls.
 */
const parseMcpRuntimeName = (runtimeName: string): McpToolName | null => {
    if (!runtimeName.startsWith("mcp_")) {
        return null;
    }

    const separator = runtimeName.indexOf("__", 4);

    if (separator === -1) {
        return null;
    }

    const serverName = runtimeName.slice(4, separator).replaceAll("_", " ").trim();
    const toolName = runtimeName.slice(separator + 2);

    return serverName && toolName ? { serverName, toolName } : null;
};

/**
 * The real server and tool behind an MCP tool part, or `null` for any other
 * tool. Prefers the names the backend stamped on the call
 * (`callProviderMetadata.neore`); falls back to parsing the runtime name.
 */
export const resolveMcpToolName = (part: Pick<ToolPart, "callProviderMetadata" | "type">): McpToolName | null => {
    const label = part.callProviderMetadata?.neore;
    const runtimeName = part.type.replace(TOOL_PREFIX_RE, "");

    const isRemovedName = runtimeName.startsWith(REMOVED_SERVER_PREFIX);

    if (label?.mcpServerRemoved === true || (typeof label?.mcpServerName !== "string" && isRemovedName)) {
        // `REMOVED_SERVER_TOOL_NAME` where no name of the tool's own is left.
        const fromName = isRemovedName && runtimeName !== REMOVED_SERVER_TOOL_NAME ? runtimeName.slice(REMOVED_SERVER_PREFIX.length) : REMOVED_SERVER_TOOL_NAME;
        const toolName = typeof label?.mcpToolName === "string" ? label.mcpToolName : fromName;

        return { serverName: REMOVED_SERVER_LABEL, serverRemoved: true, toolName };
    }

    if (typeof label?.mcpServerName === "string" && typeof label.mcpToolName === "string") {
        return { serverName: label.mcpServerName, toolName: label.mcpToolName };
    }

    return parseMcpRuntimeName(runtimeName);
};

/** Key for MCP tool metadata by real server and tool name — immune to runtime-name collisions. */
export const mcpToolMetaKey = (serverName: string, toolName: string): string => `${serverName}\u{0}${toolName}`;
