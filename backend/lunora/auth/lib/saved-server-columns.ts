/** What else of `aiUserPreferences` is kept per saved MCP server, by the server's name and address, and so goes when a save renames, moves or removes one. */
import { liveTrustedServers } from "../../chat/lib/low-risk-trust";
import { boundToolName, savedServerKeys } from "../../chat/lib/mcp-tool-key";
import type { Doc } from "../../_generated/dataModel";
import type { McpServerHeaders } from "./mcp-secret-headers";
import { pruneMcpSecretHeaders } from "./mcp-secret-headers";

type ServerColumns = Pick<Doc<"aiUserPreferences">, "lowRiskTrustedServers" | "mcpSecretHeaders" | "toolPermissionGrants" | "toolPermissions">;

/**
 * The columns to save with the list `servers`, and the tools whose "Always allow" ends with it (by the server's own names): an unattended run goes
 * without a tool that asks, so the person is told. `preferences` is the row as it will be stored but for these columns. `previous` is the list
 * the save replaces: only a tool of a server in it that this list no longer has by name and address is named, once, so an allow an earlier edit
 * ended is never told again by a later edit of another server.
 */
export const columnsFollowingServers = async (
    preferences: Partial<ServerColumns>,
    servers: McpServerHeaders[],
    previous: ReadonlyArray<{ name: string; url: string }> = [],
): Promise<{ columns: Partial<ServerColumns>; endedAllows: string[] }> => {
    const { lowRiskTrustedServers, mcpSecretHeaders, toolPermissionGrants, toolPermissions } = preferences;
    const isSaved = await savedServerKeys(servers);
    const wasSaved = await savedServerKeys(previous);
    const isEnded = ([key, mode]: [string, string]): boolean => mode === "auto" && !isSaved(key);
    // Every orphaned allow is dropped; only one of a server this save moved, renamed or removed is told.
    const isMoved = ([key, mode]: [string, string]): boolean => isEnded([key, mode]) && wasSaved(key) && key.startsWith("mcp:");
    const modes = Object.entries(toolPermissions ?? {});

    return {
        columns: {
            mcpSecretHeaders: pruneMcpSecretHeaders(mcpSecretHeaders ?? [], servers),
            // Adding the same name and address again does not start trusted or allowed.
            ...(lowRiskTrustedServers?.some((entry) => entry.startsWith("mcp:")) && {
                lowRiskTrustedServers: liveTrustedServers(lowRiskTrustedServers, servers),
            }),
            ...(toolPermissions && { toolPermissions: Object.fromEntries(modes.filter((entry) => !isEnded(entry))) }),
            ...(toolPermissionGrants && { toolPermissionGrants: Object.fromEntries(Object.entries(toolPermissionGrants).filter(([key]) => isSaved(key))) }),
        },
        endedAllows: [...new Set(modes.filter((entry) => isMoved(entry)).flatMap(([key]) => boundToolName(key) ?? []))],
    };
};
