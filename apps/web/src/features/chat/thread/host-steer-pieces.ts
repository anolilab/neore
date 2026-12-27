import { splitAtSteers } from "@neore/backend/acp/host-steers";

import type { UIMessage } from "@/lib/agent";

export type Piece = { kind: "message"; message: UIMessage } | { kind: "steer"; words: string };

/**
 * The reply as pieces to draw when the person added words to its turn: the agent's text cut at the places they were taken, a divider holding the words at each.
 * What is not the first text (reasoning before it, files and notes after it) stays with the pieces around it. `undefined` for any other reply.
 */
export const piecesOf = (message: UIMessage): Piece[] | undefined => {
    const { hostSteers, parts } = message;
    const at = parts.findIndex((part) => part.type === "text");

    if (hostSteers === undefined || hostSteers.length === 0 || at === -1) {
        return undefined;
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

    return pieces;
};
