/**
 * What "Make my own copy" takes from a chat someone else owns (`chat/copy-shared-chat.ts`).
 *
 * A copy is TEXT turns only, taken from the same allow-list the public share page shows (`public-thread.ts`): text stays, a tool
 * call and its output, reasoning, sources and data parts are left out, and anything that is a file (what a person attached, what the
 * assistant generated) becomes one placeholder line, because a file belongs to its owner's storage and a reader may not hold it.
 * Whatever a reader could not see on the share page is therefore never copied, whichever way the chat was shared with them.
 */
import type { PublicThreadMessage, PublicThreadSourceMessage } from "./public-thread";

/** The most stored rows of a chat's active path a copy reads (a reply that ran tools spans several rows). A longer chat is refused, not cut. */
export const COPY_MAX_ROWS = 300;

/**
 * The most UTF-8 bytes of text a copy carries. A turn is stored twice in its row (`text` and the message content) and all turns travel
 * as one call argument, so this stays well under a row's 2 MB (700 KB twice, with the content wrapper) and a transaction's limits. A longer chat is refused, not cut.
 */
export const COPY_MAX_BYTES = 700_000;

/** Stands in for a file the copy did not take. */
export const COPY_FILE_PLACEHOLDER = "[A file in the original chat was not copied.]";

export interface CopyTurn {
    createdAt: number;
    role: "assistant" | "user";
    text: string;
}

/** `messages` with each file part replaced by the placeholder text, so a file never reaches the projection (which would drop an assistant's unsigned one silently). */
export const withFilesAsPlaceholders = <T extends PublicThreadSourceMessage>(messages: ReadonlyArray<T>): T[] =>
    messages.map((message) => {
        return {
            ...message,
            parts: message.parts.map((part) => ((part as { type?: unknown } | null)?.type === "file" ? { text: COPY_FILE_PLACEHOLDER, type: "text" } : part)),
        };
    });

/** The text turns of `messages` (oldest first), a run of placeholders as one line; a message left with nothing is dropped. */
export const copyTurnsOf = (messages: ReadonlyArray<PublicThreadMessage>): CopyTurn[] => {
    const turns: CopyTurn[] = [];

    for (const message of messages) {
        const lines: string[] = [];

        for (const part of message.parts) {
            if (part.type === "text" && !(part.text === COPY_FILE_PLACEHOLDER && lines.at(-1) === COPY_FILE_PLACEHOLDER)) {
                lines.push(part.text);
            }
        }

        if (lines.length > 0) {
            turns.push({ createdAt: message.createdAt, role: message.role, text: lines.join("\n\n") });
        }
    }

    return turns;
};

const encoder = new TextEncoder();

export const copyBytes = (turns: ReadonlyArray<CopyTurn>): number => turns.reduce((sum, turn) => sum + encoder.encode(turn.text).length, 0);
