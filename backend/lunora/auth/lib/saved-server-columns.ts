/** What else of `aiUserPreferences` is kept per saved MCP server, by the server's name and address, and so goes when a save renames, moves or removes one. */
import { liveTrustedServers } from "../../chat/lib/low-risk-trust";
import { boundToolName, savedServerKeys } from "../../chat/lib/mcp-tool-key";
import type { Doc } from "../../_generated/dataModel";
import type { McpServerHeaders } from "./mcp-secret-headers";
import { pruneMcpSecretHeaders } from "./mcp-secret-headers";

type Preferences = Doc<"aiUserPreferences">;

type ServerColumns = Pick<Preferences, "lowRiskTrustedServers" | "mcpSecretHeaders" | "toolPermissionGrants" | "toolPermissions">;

/**
 * The columns to save with the list `servers`, and the tools whose "Always allow" ends with it (by the server's own names): an unattended run goes
 * without a tool that asks, so the person is told. `preferences` is the row as it will be stored but for these columns.
 */
export const columnsFollowingServers = async (
    preferences: Partial<ServerColumns>,
    servers: McpServerHeaders[],
): Promise<{ columns: Partial<ServerColumns>; endedAllows: string[] }> => {
    const { lowRiskTrustedServers, mcpSecretHeaders, toolPermissionGrants, toolPermissions } = preferences;
    const isSaved = await savedServerKeys(servers);
    const isEnded = ([key, mode]: [string, string]): boolean => mode === "auto" && !isSaved(key);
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
        endedAllows: modes.filter((entry) => isEnded(entry)).flatMap(([key]) => boundToolName(key) ?? []),
    };
};
