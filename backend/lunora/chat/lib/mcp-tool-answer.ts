/**
 * The answer a server gives to a tool call. Both clients check it against a fixed form once it is there and fail the call when it does not
 * fit, although the tool has run: the caller would take a write for failed and make it again. A part they cannot take becomes text instead.
 */
import type { MCPClient } from "@ai-sdk/mcp";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { cutText } from "../../lib/cut-text";
import { isRecord } from "../../lib/storage-sign";

/**
 * A tool call that was sent and failed for any reason but a refused token. The tool may have run, so `isUnauthorizedError` never reads its
 * words: a tool's own error can say "401" too.
 */
export class CallFailedError extends Error {}

/** The most characters kept of a part that is shown as text: it can be a whole image. */
const MAX_PART_TEXT = 20_000;

const BASE64_RE = /^[\d+/a-z]*={0,2}$/iu;

/** One pattern for the groups of four overflows the stack on a large image. */
const isBase64 = (data: unknown): boolean => typeof data === "string" && data.length % 4 === 0 && BASE64_RE.test(data);

const asText = (part: unknown) => {
    return { text: cutText(typeof part === "string" ? part : JSON.stringify(part), MAX_PART_TEXT), type: "text" as const };
};

const givenParts = (content: unknown): unknown[] => {
    if (Array.isArray(content)) {
        return content;
    }

    return content === undefined || content === null ? [] : [content];
};

/** Reads an answer that a client's own form refused. `isPart` is the protocol's own test of one part of `content`. */
const readAnswer = (answer: Record<string, unknown>, isPart: (part: unknown) => part is CallToolResult["content"][number]): CallToolResult => {
    const { content, isError, structuredContent, ...rest } = answer;
    const parts = givenParts(content).map((part) => (isPart(part) ? part : asText(part)));
    const fields = isRecord(structuredContent) ? structuredContent : undefined;

    if (structuredContent !== undefined && structuredContent !== null && (fields === undefined || parts.length === 0)) {
        parts.push(asText(structuredContent));
    }

    return { ...rest, content: parts, ...(Boolean(isError) && { isError: true }), ...(fields && { structuredContent: fields }) };
};

/** The reader of {@link readAnswer} with the protocol's test, loaded when a client is there: the package is kept out of the start. */
export const loadAnswerReader = async (): Promise<(answer: Record<string, unknown>) => CallToolResult> => {
    const { ContentBlockSchema } = await import("@modelcontextprotocol/sdk/types.js");
    // A model provider refuses an image whose data is not plain base64, and would in every later message of the chat.
    const isPart = (part: unknown): part is CallToolResult["content"][number] =>
        ContentBlockSchema.safeParse(part).success && (!isRecord(part) || part["type"] !== "image" || isBase64(part["data"]));

    return (answer) => readAnswer(answer, isPart);
};

interface RequestArguments {
    request: { method: string };
    /** The client calls `parse` alone. */
    resultSchema: { parse: (value: unknown) => unknown; safeParse?: (value: unknown) => { data?: unknown; success: boolean } };
}

/** Makes an `@ai-sdk/mcp` client take every answer to a tool call. It has no setting for that, so this hooks the one method all its calls go through. */
export const takeEveryAnswer = async (client: MCPClient): Promise<void> => {
    const hooked = client as unknown as { request?: (options: RequestArguments) => Promise<unknown> };
    const { request } = hooked;

    if (typeof request !== "function") {
        return;
    }

    const read = await loadAnswerReader();

    hooked.request = async (options) => {
        if (options.request.method !== "tools/call") {
            return await request.call(client, options);
        }

        const parse = (value: unknown): unknown => {
            const checked = options.resultSchema.safeParse?.(value);

            return checked?.success ? checked.data : read(value as Record<string, unknown>);
        };

        return await request.call(client, { ...options, resultSchema: { parse } });
    };
};
