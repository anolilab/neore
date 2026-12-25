import type { HeldSecret } from "@neore/ai/utils";
import { holdSecrets, secretTokenIds, settleSecretToken } from "@neore/ai/utils";

/** The longest text read for secrets, as on the web: a second or so of work. */
const MAX_SECRET_SCAN_CHARS = 1_000_000;

/** How much of the draft before a paste is read for a label that makes the value a secret. */
const CONTEXT_CHARS = 500;

/** An insertion this long came from a paste, autofill or a keyboard's suggestion, not from one key. */
const PASTE_CHARS = 8;

/** Where a word can begin. A shorter insertion is read only there: in a word, a keyboard still completes or corrects it. */
const WORD_START = /(?:^|[\s"'`=:([{])$/u;

/** One ordinary word, as a keyboard suggests or a swipe writes it. After "my password is" it would read as the password; Send still asks. */
const PLAIN_WORD = /^\s*\p{L}{1,15}\s*$/u;

const WHITESPACE = /\s/u;

/** What becomes of a secret: put back as it was typed, or a line in its place. `place` is where it was saved (`destinationKey`), if it was. */
export type SecretDecision = "typed" | { line: string; place?: string };

/** The secrets kept out of one message box. */
export interface DraftSecrets {
    /** Forgets everything: the box is empty again, its chat was left, or its account signed out. */
    clear: () => void;
    /** The box holds `text` now: what was decided about words that are gone is forgotten, and everything once it is empty. */
    follow: (text: string) => void;

    /**
     * `text` as it may be written to disk: a token in place of every secret in it, a typed one and one the person chose to send as typed
     * included, and no value kept. `undefined` for a text too long to be read for secrets, which is not written at all.
     */
    forStorage: (text: string) => string | undefined;
    /** `text` with a token in place of each secret in it that the person has not decided about; the values stay here. */
    hold: (text: string) => string;
    /** What a change of the message box may put in the draft: a secret that came in with a paste is held before the draft has it. */
    holdChange: (next: string, previous: string) => string;
    /** Remembers a line the app wrote about a saved secret, so it is not taken for one, and where the secret went. */
    keep: (decision: { line: string; place?: string }) => void;
    /** The secrets behind the tokens of `text`, and the tokens whose value is gone. */
    read: (text: string) => { missing: string[]; secrets: HeldSecret[] };
    /** Where the message's saved secrets went: another one saved there would overwrite the first. */
    savedPlaces: () => string[];
    /** One secret is decided: its token in `text` becomes `line`, or the value again when it goes out as it was typed. */
    settle: (text: string, id: string, decision: SecretDecision) => string;
}

/** A number from 0 up to 1 from the phone's cryptographic source, so an id says nothing about the ones before it. */
type Random = () => number;

/** Where `next` differs from `previous`: the text put in, and where it starts. */
const insertionOf = (next: string, previous: string): { end: number; start: number } => {
    let start = 0;

    while (start < previous.length && start < next.length && next[start] === previous[start]) {
        start += 1;
    }

    let tail = 0;

    while (tail < previous.length - start && tail < next.length - start && next[next.length - 1 - tail] === previous[previous.length - 1 - tail]) {
        tail += 1;
    }

    return { end: next.length - tail, start };
};

/**
 * The whole words `insertion` lies in. One pasted over a similar text shares its first and last characters with it, which would be left out
 * of the secret; and a word is never cut in the middle of a character, nor of a token.
 */
const wordsAround = (text: string, insertion: { end: number; start: number }): { end: number; start: number } => {
    let { end, start } = insertion;

    while (start > 0 && !WHITESPACE.test(text[start - 1] ?? " ")) {
        start -= 1;
    }

    while (end < text.length && !WHITESPACE.test(text[end] ?? " ")) {
        end += 1;
    }

    return { end, start };
};

/** What a message box keeps out of its draft, in memory only: the draft and the sent message hold a token (`@neore/ai/utils`), never the value. */
export const createDraftSecrets = (random: Random): DraftSecrets => {
    let values: Readonly<Record<string, string>> = {};
    // Kept until the box is empty: a decided text may be part of what is still under a token, and dropped it would be asked about for ever.
    let settled: ReadonlyArray<{ line: string; place?: string }> = [];

    const holdPart = (part: string, before: string): string => {
        if (part.length > MAX_SECRET_SCAN_CHARS) {
            return part;
        }

        const { held, text } = holdSecrets(part, {
            before: before.slice(-CONTEXT_CHARS),
            random,
            settled: settled.map(({ line }) => line),
            takenIds: Object.keys(values),
        });

        values = { ...values, ...Object.fromEntries(held.map(({ id, value }) => [id, value])) };

        return text;
    };

    const clear = (): void => {
        values = {};
        settled = [];
    };

    return {
        clear,
        follow: (text) => {
            if (text === "") {
                clear();
            } else if (secretTokenIds(text).length === 0) {
                settled = settled.filter(({ line }) => text.includes(line));
            }
        },
        forStorage: (text) => {
            if (text.length > MAX_SECRET_SCAN_CHARS) {
                return undefined;
            }

            return holdSecrets(text, { random, takenIds: Object.keys(values) }).text;
        },
        hold: (text) => holdPart(text, ""),
        holdChange: (next, previous) => {
            const insertion = insertionOf(next, previous);
            const length = insertion.end - insertion.start;
            const isShortWord = length > 1 && WORD_START.test(next.slice(0, insertion.start));

            if ((!isShortWord && length < PASTE_CHARS) || PLAIN_WORD.test(next.slice(insertion.start, insertion.end))) {
                return next;
            }

            const { end, start } = wordsAround(next, insertion);
            const before = next.slice(0, start);

            return before + holdPart(next.slice(start, end), before) + next.slice(end);
        },
        keep: (decision) => {
            settled = [...settled, decision];
        },
        read: (text) => {
            const ids = secretTokenIds(text);

            return {
                missing: ids.filter((id) => values[id] === undefined),
                secrets: ids.flatMap((id) => {
                    const value = values[id];

                    return value === undefined ? [] : [{ id, value }];
                }),
            };
        },
        savedPlaces: () => settled.flatMap(({ place }) => place ?? []),
        settle: (text, id, decision) => {
            const kept = decision === "typed" ? { line: values[id] } : decision;

            // Its value is gone, so there is nothing to put back: the token stays, and the next review says so.
            if (kept.line === undefined) {
                return text;
            }

            const { line: replacement } = kept;

            if (replacement !== "") {
                settled = [...settled, { ...kept, line: replacement }];
            }

            values = Object.fromEntries(Object.entries(values).filter(([held]) => held !== id));

            return settleSecretToken(text, id, replacement);
        },
    };
};

/** Every open message box's secrets, so a sign-out reaches them all at once. */
export const createSecretStore = (random: Random) => {
    const boxes = new Set<DraftSecrets>();

    return {
        clear: (): void => {
            for (const box of boxes) {
                box.clear();
            }
        },
        create: (): DraftSecrets => createDraftSecrets(random),
        /** From when a box is on screen until the returned function runs: its chat was left, and its values go. */
        open: (box: DraftSecrets): () => void => {
            boxes.add(box);

            return () => {
                box.clear();
                boxes.delete(box);
            };
        },
    };
};
