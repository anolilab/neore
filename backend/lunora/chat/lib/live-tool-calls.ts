/**
 * A tool call the model is still writing, or that runs now, shown while the reply streams.
 *
 * A step's tool calls are saved, and so shown, only when the whole step is over. Until then a long call (a document, a file
 * edit, a search that takes a minute) looked like nothing was happening. The call's name and how much of it is written go out
 * as a `toolProgress` chunk with a `phase` (`mcp-progress.ts` holds the channel, its throttle and its caps); the saved call
 * takes its place when the step ends.
 *
 * What it says of the arguments is their length and, for the few built-in tools named in `SUBJECT_FIELDS`, the one short field
 * that says what the call is about. Never the arguments themselves: they can hold text the save would cut
 * (`private-tool-results.ts`), and a key that is half written is one no detector knows yet.
 */
import { redactSecrets } from "@neore/ai/utils";

import type { ToolCallProgress, ToolProgressSink } from "./mcp-progress";
import { sanitizeProgressMessage } from "./mcp-progress";
import type { McpToolLabels } from "./mcp-tool-labels";

/** A call over within this time is not shown at all: it would only flash, and cost three writes. */
export const SHOW_CALL_AFTER_MS = 400;

/** How much of a call's arguments is kept to find its subject in. */
const HEAD_LENGTH = 4000;

/** The argument that says what a call is about, by built-in tool. Only fields whose text the chat shows with the saved call anyway. */
const SUBJECT_FIELDS: ReadonlyMap<string, string> = new Map([
    ["companySearch", "query"],
    ["createDesign", "title"],
    ["createDocument", "title"],
    ["createPresentation", "title"],
    ["deepResearch", "topic"],
    ["githubSearch", "query"],
    ["imageSearch", "query"],
    ["updateDocument", "title"],
    ["videoSearch", "query"],
    ["webSearch", "query"],
    ["youtubeSearch", "query"],
]);

/** A placeholder of one of the person's sensitive terms (`sensitive-terms.ts`), which means nothing to a reader. */
const TERM_PLACEHOLDER = "⟦";

/** The finished text of `field` in the start of a JSON object that is still being written, made safe to show. */
export const subjectOf = (head: string, field: string): string | undefined => {
    const literal = new RegExp(String.raw`[{,]\s*"${field}"\s*:\s*("(?:[^"\\]|\\.)*")`, "u").exec(head)?.[1];

    if (literal === undefined) {
        return undefined;
    }

    try {
        const text = JSON.parse(literal) as string;

        return text.includes(TERM_PLACEHOLDER) ? undefined : sanitizeProgressMessage(redactSecrets(text)) || undefined;
    } catch {
        return undefined;
    }
};

/** The parts of the AI SDK's `fullStream` a call is followed by. */
interface StreamPart {
    delta?: unknown;
    id?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
    type: string;
}

interface OpenCall {
    field: string | undefined;
    head: string;
    message: string | undefined;
    phase: "running" | "writing";
    progress: ToolCallProgress;
    timer: ReturnType<typeof setTimeout> | undefined;
    written: number;
}

export interface LiveToolCalls {
    /** Ends every call shown: the step is over and saved, or the run is. */
    close: () => Promise<void>;
    /** Takes one part of the stream; anything that is not about a tool call is ignored. */
    onPart: (part: StreamPart) => void;
}

export const createLiveToolCalls = (sink: ToolProgressSink, { labels = {} }: { labels?: McpToolLabels } = {}): LiveToolCalls => {
    const calls = new Map<string, OpenCall>();

    const show = (call: OpenCall): void => {
        // Still inside the time a call has to be over in to stay unseen.
        if (call.timer !== undefined) {
            return;
        }

        if (call.field !== undefined && call.message === undefined) {
            call.message = subjectOf(call.head, call.field);
        }

        const { message, phase, written } = call;

        call.progress.push({ ...(message !== undefined && { message }), phase, progress: written });
    };

    const open = (toolCallId: string, toolName: string): OpenCall => {
        const label = Object.hasOwn(labels, toolName) ? labels[toolName] : undefined;
        const call: OpenCall = {
            field: label === undefined ? SUBJECT_FIELDS.get(toolName) : undefined,
            head: "",
            message: undefined,
            phase: "writing",
            progress: sink({ serverName: label?.serverName ?? "", toolCallId, toolName: label?.toolName ?? toolName }),
            timer: undefined,
            written: 0,
        };

        call.timer = setTimeout(() => {
            call.timer = undefined;
            show(call);
        }, SHOW_CALL_AFTER_MS);
        calls.set(toolCallId, call);

        return call;
    };

    const finish = async (toolCallId: string, call: OpenCall): Promise<void> => {
        calls.delete(toolCallId);
        clearTimeout(call.timer);
        await call.progress.finish();
    };

    return {
        close: async () => {
            await Promise.all(Array.from(calls, async ([toolCallId, call]) => await finish(toolCallId, call)));
        },
        onPart: ({ delta, id, toolCallId, toolName, type }) => {
            switch (type) {
                case "tool-call": {
                    if (typeof toolCallId === "string" && typeof toolName === "string") {
                        // A provider that does not stream arguments sends the finished call alone.
                        const call = calls.get(toolCallId) ?? open(toolCallId, toolName);

                        call.phase = "running";
                        show(call);
                    }

                    break;
                }
                case "tool-input-delta": {
                    const call = typeof id === "string" ? calls.get(id) : undefined;

                    if (call && typeof delta === "string") {
                        call.written += delta.length;
                        call.head += delta.slice(0, Math.max(0, HEAD_LENGTH - call.head.length));
                        show(call);
                    }

                    break;
                }
                case "tool-input-start": {
                    if (typeof id === "string" && typeof toolName === "string" && !calls.has(id)) {
                        open(id, toolName);
                    }

                    break;
                }
                default: {
                    break;
                }
            }
        },
    };
};
