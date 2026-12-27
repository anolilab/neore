/**
 * Words the person added to a running turn of a coding agent on a computer, as a saved reply and a live turn show them (`apps/desktop/src/acp/session.ts#steer`,
 * the `steer` event). Pure and free of framework imports, so the backend, the web and the phone read them the same way. They are not text of the agent's: a reply
 * keeps them beside its text as places in it (`providerMetadata.neore.hostSteers`), drawn as a divider with the person's words, never as Markdown of the reply.
 */

/** What became of words added to a turn, as the computer reports it: `applied` at the agent's next safe point, `handed_back` (they start as the next message), `dropped`. */
export type SteerOutcome = "applied" | "dropped" | "handed_back";

/** A reply keeps at most this many added words, each cut to this many characters; the live turn the same. Beyond them one more place holds an ellipsis in the words' stead. */
export const MAX_REPLY_STEERS = 20;
export const MAX_REPLY_STEER_CHARS = 4000;

/** Where in a reply's text words were added: `at` is a position in the text (a UTF-16 offset), `words` what the person typed. */
export interface SavedHostSteer {
    at: number;
    words: string;
}

/** The saved places, as a reply's `providerMetadata` keeps them; anything that is not that shape is dropped, never guessed at. */
export const readHostSteers = (providerMetadata: unknown): SavedHostSteer[] | undefined => {
    const stored = (providerMetadata as { neore?: { hostSteers?: unknown } } | null | undefined)?.neore?.hostSteers;

    if (!Array.isArray(stored)) {
        return undefined;
    }

    const steers = stored.flatMap((entry: unknown) => {
        const { at, words } = (entry ?? {}) as { at?: unknown; words?: unknown };

        return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && typeof words === "string" ? [{ at, words }] : [];
    });

    return steers.length > 0 ? steers.slice(0, MAX_REPLY_STEERS + 1) : undefined;
};

/** One piece of a reply as it is drawn: the agent's text, or a divider holding what the person added. */
export type SteeredPiece = { kind: "steer"; words: string } | { kind: "text"; text: string };

/**
 * The reply's text cut at the places words were added, in order. A place past the text, or out of order, is put where it can be, never dropped: the person's words
 * are shown whatever the agent's text became. With no places the text is one piece.
 */
export const splitAtSteers = (text: string, steers: ReadonlyArray<SavedHostSteer> | undefined): SteeredPiece[] => {
    if (steers === undefined || steers.length === 0) {
        return text === "" ? [] : [{ kind: "text", text }];
    }

    const pieces: SteeredPiece[] = [];
    let from = 0;

    for (const { at, words } of steers) {
        const to = Math.min(Math.max(at, from), text.length);
        const before = text.slice(from, to);

        if (before !== "") {
            pieces.push({ kind: "text", text: before });
        }

        pieces.push({ kind: "steer", words });
        from = to;
    }

    const rest = text.slice(from);

    if (rest !== "") {
        pieces.push({ kind: "text", text: rest });
    }

    return pieces;
};
