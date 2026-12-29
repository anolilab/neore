/**
 * What else of `aiUserPreferences` is kept per saved MCP server, and what becomes of it when a save renames, moves or removes one: what lets
 * something happen (an allow, trust, a header secret) belongs to the server's name and address and goes, the person's Ask and Off stay.
 */
import { LunoraError } from "lunorash/server";

import { liveTrustedServers } from "../../chat/lib/low-risk-trust";
import { describeToolKey, savedServerKeys } from "../../chat/lib/mcp-tool-key";
import { isSendOrPayKey } from "../../chat/lib/send-pay-tools";
import type { Doc } from "../../_generated/dataModel";
import type { McpServerHeaders } from "./mcp-secret-headers";
import { pruneMcpSecretHeaders } from "./mcp-secret-headers";
import { newCredentialedMcpServerNames } from "./mcp-url-credentials";

type Preferences = Partial<Doc<"aiUserPreferences">>;
type ToolModes = NonNullable<Preferences["toolPermissions"]>;

/** `modes` with each Ask and Off of a renamed server under its new name: they are kept by name, and losing one could let the tool run. */
const followRenames = (modes: ToolModes, before: McpServerHeaders[], servers: McpServerHeaders[]): ToolModes => {
    const names = servers.map((server) => server.name);
    // The settings page edits a server in its place in the list.
    const renames = before.flatMap(({ name }, index) => {
        const next = before.length === servers.length ? names[index] : undefined;

        return next === undefined || names.includes(name) ? [] : [{ from: `mcp:${name}:`, to: `mcp:${next}:` }];
    });
    const followed = { ...modes };

    for (const [key, mode] of Object.entries(modes)) {
        const rename = mode === "auto" ? undefined : renames.find(({ from }) => key.startsWith(from));

        if (rename) {
            const nextKey = `${rename.to}${key.slice(rename.from.length)}`;

            followed[nextKey] = modes[nextKey] === "off" ? "off" : mode;

            // A name can start with another one and a colon: then the key may be the other server's.
            if (names.every((name) => !key.startsWith(`mcp:${name}:`))) {
                delete followed[key];
            }
        }
    }

    return followed;
};

/**
 * The columns to save with `input`'s list of servers, and the tools whose "Always allow" ends with it (by the server's own names): an unattended
 * run goes without a tool that asks, so the person is told. Refuses a new address with a login in it. Nothing for a save without a list. Only an allow
 * of a server in the list this save replaces is told, so an edit of one server never names what an earlier one ended.
 */
export const columnsFollowingServers = async (
    stored: Preferences | null,
    input: Pick<Preferences, "mcpServers" | "toolPermissions">,
): Promise<{ columns: Preferences; endedAllows: string[] }> => {
    const { mcpServers: servers } = input;

    if (!servers) {
        return { columns: {}, endedAllows: [] };
    }

    const credentialed = newCredentialedMcpServerNames(servers, stored?.mcpServers);

    if (credentialed.length > 0) {
        throw new LunoraError("BAD_REQUEST", `Put credentials in a header, not in the address of an MCP server: ${credentialed.join(", ")}`);
    }

    const { lowRiskTrustedServers, mcpSecretHeaders, toolPermissionGrants, toolPermissions } = { ...stored, ...input };
    const isSaved = await savedServerKeys(servers);
    const wasSaved = await savedServerKeys(stored?.mcpServers);
    const isEnded = ([key, mode]: [string, string]): boolean => mode === "auto" && !isSaved(key);
    // Every orphaned allow is dropped. One for a tool that sends or pays never counted, so its end is not told.
    const isTold = (entry: [string, string]): boolean => isEnded(entry) && wasSaved(entry[0]) && !isSendOrPayKey(entry[0]);
    const modes = Object.entries(followRenames(toolPermissions ?? {}, stored?.mcpServers ?? [], servers));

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
        endedAllows: [...new Set(modes.filter((entry) => isTold(entry)).map(([key]) => describeToolKey(key).tool))],
    };
};
