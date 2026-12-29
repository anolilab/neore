/**
 * The transport of every `@ai-sdk/mcp` client. Build it here, never by hand: without `fetch` the package fails on each request
 * in a Worker, and only there, so no unit test with a fake client shows it.
 */
import { MCPClientError } from "@ai-sdk/mcp";

import type { MCPServerConfig } from "./mcp-tools";

/** The most bytes one answer of a server may hold. An event stream stays open for a whole run, so there it is the most one event may. */
export const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

/** Passes an answer on until it is past {@link MAX_ANSWER_BYTES}, then fails it: the client would hold whatever the server sends. */
const limited = (response: Response): Response => {
    if (!response.body) {
        return response;
    }

    const isEventStream = response.headers.get("content-type")?.includes("text/event-stream") === true;
    let size = 0;
    let lineLength = 0;
    let wasCarriageReturn = false;

    const counted = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform: (chunk, controller) => {
                size += chunk.byteLength;

                if (isEventStream) {
                    for (let index = 0; index < chunk.byteLength; index += 1) {
                        const byte = chunk[index];
                        // A line ends at a line feed, a carriage return or both together; the line feed after a carriage return ends nothing more.
                        const isLineEnd = byte === CARRIAGE_RETURN || (byte === LINE_FEED && !wasCarriageReturn);

                        wasCarriageReturn = byte === CARRIAGE_RETURN;

                        if (!isLineEnd) {
                            lineLength += byte === LINE_FEED ? 0 : 1;
                            continue;
                        }

                        // An empty line ends an event.
                        size = lineLength === 0 ? chunk.byteLength - index - 1 : size;
                        lineLength = 0;
                    }
                }

                if (size > MAX_ANSWER_BYTES) {
                    controller.error(new Error("The MCP server's answer is too large"));
                } else {
                    controller.enqueue(chunk);
                }
            },
        }),
    );

    return new Response(counted, { headers: response.headers, status: response.status, statusText: response.statusText });
};

/**
 * `fetch` for the package. It calls the global one as a method of its own object ("Illegal invocation" in a Worker) and asks for
 * `redirect: "error"`, which a Worker does not know. A redirect is refused here instead: only the saved address was checked, and the
 * request can carry the person's token.
 */
export const mcpFetch: typeof fetch = async (input, init) => {
    if (init?.redirect !== "error") {
        return limited(await fetch(input, init));
    }

    const response = await fetch(input, { ...init, redirect: "manual" });

    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();

        throw new Error("The MCP server redirects to another address. Save the address it redirects to.");
    }

    return limited(response);
};

/**
 * The package reads a refused request's body first: when that is a JSON-RPC error it hands on the error alone, and nothing tells the
 * refusal from an error of a tool that ran. A 401 is raised here with its status, the one thing a call may be sent again for.
 */
const refusingFetch: typeof fetch = async (input, init) => {
    const response = await mcpFetch(input, init);

    if (response.status !== 401 || init?.method !== "POST") {
        return response;
    }

    const responseBody = await response.text().catch(() => "");

    throw new MCPClientError({ message: `The MCP server refused the request (HTTP 401): ${responseBody}`, responseBody, statusCode: 401 });
};

export const mcpTransport = (config: Pick<MCPServerConfig, "protocol" | "url">, headers: Record<string, string> | undefined) => {
    return { fetch: refusingFetch, type: config.protocol, url: config.url, ...(headers && { headers }) };
};
