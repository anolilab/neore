/**
 * What stands in a saved tool call for the name of an MCP server whose person deleted their account: the backend writes these
 * (`chat/lib/removed-server-labels.ts`), and the clients word them in the reader's language.
 */

/** The stamped server name (`providerOptions.neore.mcpServerName`), beside `mcpServerRemoved: true`. */
export const REMOVED_SERVER_LABEL = "Tool";

/** Starts the runtime name of such a call and of its result, in the server's place; the tool's own part follows. */
export const REMOVED_SERVER_PREFIX = "mcp_removed__";

/** The runtime name where the tool's own part cannot stay either. */
export const REMOVED_SERVER_TOOL_NAME = `${REMOVED_SERVER_PREFIX}tool`;
