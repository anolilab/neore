/**
 * What stands in a saved tool call for the name of an MCP server whose person deleted their account: the backend writes these
 * (`chat/lib/removed-server-labels.ts`), and the clients word them in the reader's language.
 */

/** The stamped server name (`providerOptions.neore.mcpServerName`), beside `mcpServerRemoved: true`. */
export const REMOVED_SERVER_LABEL = "Tool";

/** The runtime name of such a call and of its result: one constant, so the two still pair and neither says which server it was. */
export const REMOVED_SERVER_TOOL_NAME = "mcp_removed__tool";
