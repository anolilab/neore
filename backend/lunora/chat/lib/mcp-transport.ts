/**
 * The transport of every `@ai-sdk/mcp` client. Build it here, never by hand: without `fetch` the package fails on each request
 * in a Worker, and only there, so no unit test with a fake client shows it.
 */
import type { MCPServerConfig } from "./mcp-tools";

/**
 * `fetch` for the package. It calls the global one as a method of its own object ("Illegal invocation" in a Worker) and asks for
 * `redirect: "error"`, which a Worker does not know. A redirect is refused here instead: only the saved address was checked, and the
 * request can carry the person's token.
 */
const mcpFetch: typeof fetch = async (input, init) => {
    if (init?.redirect !== "error") {
        return await fetch(input, init);
    }

    const response = await fetch(input, { ...init, redirect: "manual" });

    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();

        throw new Error("The MCP server redirects to another address. Save the address it redirects to.");
    }

    return response;
};

export const mcpTransport = (config: Pick<MCPServerConfig, "protocol" | "url">, headers: Record<string, string> | undefined) => {
    return { fetch: mcpFetch, type: config.protocol, url: config.url, ...(headers && { headers }) };
};
