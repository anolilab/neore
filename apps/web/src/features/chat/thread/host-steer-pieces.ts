import { splitAtSteers } from "@neore/backend/acp/host-steers";

import type { UIMessage } from "@/lib/agent";

export type Piece = { kind: "message"; message: UIMessage } | { kind: "steer"; words: string };

/**
 * The reply as pieces to draw when the person added words to its turn: the agent's text cut at the places they were taken, a divider holding the words at each.
 * What is not the first text (reasoning before it, files and notes after it) stays with the pieces around it. A reply with no text of its own (a turn that only used
 * tools) keeps its parts whole and the dividers follow them. `undefined` for a reply nobody added words to.
 */
export const piecesOf = (message: UIMessage): Piece[] | undefined => {
    const { hostSteers, parts } = message;

    if (hostSteers === undefined || hostSteers.length === 0) {
        return undefined;
    }

    const at = parts.findIndex((part) => part.type === "text");

    if (at === -1) {
        return [
            { kind: "message", message },
            ...hostSteers.map((steer): Piece => {
                return { kind: "steer", words: steer.words };
            }),
        ];
    }

    const text = parts[at] as Extract<UIMessage["parts"][number], { type: "text" }>;
    const head = parts.slice(0, at);
    const tail = parts.slice(at + 1);
    const pieces: Piece[] = splitAtSteers(text.text, hostSteers).map((piece) =>
        piece.kind === "steer" ? { kind: "steer", words: piece.words } : { kind: "message", message: { ...message, parts: [{ ...text, text: piece.text }] } },
    );

    // Reasoning goes in front of the first thing drawn; files and notes behind the last.
    if (head.length > 0) {
        pieces.unshift({ kind: "message", message: { ...message, parts: head } });
    }

    if (tail.length > 0) {
        pieces.push({ kind: "message", message: { ...message, parts: tail } });
    }

    // Only the last piece of a reply still being written can be streaming: the ones before it are finished, and must not animate.
    const last = pieces.findLastIndex((piece) => piece.kind === "message");

    return pieces.map((piece, index): Piece =>
        piece.kind === "message" && index < last && piece.message.status === "streaming"
            ? { kind: "message", message: { ...piece.message, status: "success" } }
            : piece,
    );
};
