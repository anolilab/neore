import type { ReturnOf } from "@lunora/react";
import { REMOVED_SERVER_PREFIX, REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";
import type { api } from "@neore/backend/api";
import type { ChatMessage, MessagePart } from "@neore/chat-ui/types";

export type PublicThread = NonNullable<ReturnOf<typeof api.chat.sharing.getPublicThread>>;
export type PublicThreadMessage = PublicThread["messages"][number];

/** A snapshot link's page (`chat/snapshots.ts#getSnapshot`): frozen messages whose tool calls may carry redacted input and output. */
type SnapshotPage = NonNullable<ReturnOf<typeof api.chat.snapshots.getSnapshot>>;
export type SnapshotMessage = SnapshotPage["messages"][number];

/** What the read-only page draws: a live public thread or a snapshot, which has no `truncated` (it is refused past its cap, never cut). */
export interface ShownThread {
    createdAt: number;
    messages: ReadonlyArray<PublicThreadMessage | SnapshotMessage>;
    title?: string;
    truncated?: boolean;
}

export interface ToolDetail {
    input?: string;
    output?: string;
    toolName: string;
}

export interface PublicThreadRenderable {
    /** Media types of files the user attached — shown as placeholders, never fetched. */
    attachments: (string | undefined)[];
    /** What the shared chat-ui renderer draws: text, web sources, generated media. */
    message: ChatMessage;
    /** Group chat: the participant that wrote this reply. Its name only — never its instructions. */
    speakerName?: string;
    /** The tool calls that carry their redacted input or output: only a snapshot made with tool details has any. */
    toolDetails: ToolDetail[];
    /** Tool names in call order; a live public thread never sends their inputs and outputs. */
    tools: string[];
}

/**
 * Splits a public share message into what the chat-ui renderer can draw and the
 * placeholder-only parts (`tool`, `attachment`) the share page renders itself.
 */
export const toPublicThreadRenderable = (source: PublicThreadMessage | SnapshotMessage): PublicThreadRenderable => {
    const attachments: (string | undefined)[] = [];
    const toolDetails: ToolDetail[] = [];
    const tools: string[] = [];
    const parts: MessagePart[] = [];

    for (const [index, part] of source.parts.entries()) {
        switch (part.type) {
            case "attachment": {
                attachments.push(part.mediaType);
                break;
            }
            case "file": {
                parts.push({ filename: part.filename, mediaType: part.mediaType, type: "file", url: part.url });
                break;
            }
            case "source-url": {
                parts.push({ sourceId: `${source.id}-source-${String(index)}`, title: part.title, type: "source-url", url: part.url });
                break;
            }
            case "text": {
                parts.push({ text: part.text, type: "text" });
                break;
            }
            case "tool": {
                tools.push(part.toolName);

                // Only a snapshot made with tool details carries these; a live public thread's part is its name alone.
                const input = "input" in part && typeof part.input === "string" ? part.input : undefined;
                const output = "output" in part && typeof part.output === "string" ? part.output : undefined;

                if (input !== undefined || output !== undefined) {
                    toolDetails.push({ ...(input !== undefined && { input }), ...(output !== undefined && { output }), toolName: part.toolName });
                }

                break;
            }
            default: {
                break;
            }
        }
    }

    return {
        attachments,
        message: { _creationTime: source.createdAt, id: source.id, parts, role: source.role, status: "success" },
        ...(source.speakerName && { speakerName: source.speakerName }),
        toolDetails,
        tools,
    };
};

/** `web_search` → `web search`; MCP names keep their server prefix readable. */
export const formatToolName = (toolName: string): string => toolName.replaceAll(/[_-]+/g, " ").trim();

/** `formatToolName` of a tool without the part that stood for a deleted account's MCP server, or `removedLabel` where nothing else is left. */
export const toolLabel = (toolName: string, removedLabel: string): string => {
    if (toolName === REMOVED_SERVER_TOOL_NAME) {
        return removedLabel;
    }

    return formatToolName(toolName.startsWith(REMOVED_SERVER_PREFIX) ? toolName.slice(REMOVED_SERVER_PREFIX.length) : toolName);
};
