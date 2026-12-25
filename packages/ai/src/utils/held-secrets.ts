import { containsSecret, PRIVATE_KEY_BLOCK, SECRET_TOKEN } from "./secret-redaction";
import type { SecretSpan } from "./secret-spans";
import { secretValues } from "./secret-spans";

/**
 * The rules a composer keeps a pasted secret out of its draft with, shared by the web and the phone. A secret's value is taken out of
 * the text before the text becomes a draft, a file or a message, and a token (`[secret-k3f9]`) stands in its place. The client holds
 * the value in memory only, shows the token as a chip, and settles every token before a send: saved (the token becomes a plain line
 * about it), left out, or put back as typed. Nothing here stores, sends or logs a value.
 */

/** A secret taken out of a text. `id` names it in the draft; `value` stays in the client's memory. */
export interface HeldSecret {
    id: string;
    value: string;
}

/** Random, not counted, so a token left in an old draft does not come to name another secret. No `l`, `o`, `i`, `0` or `1`. */
const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const ID_LENGTH = 4;
const TOKEN = new RegExp(SECRET_TOKEN, "gu");
const TOKEN_START = "[secret-".length;
const TOKEN_LENGTH = TOKEN_START + ID_LENGTH + 1;
const WHITESPACE = /\s+/u;
const ENDS_IN_SPACE = /\s$/u;

export const secretToken = (id: string): string => `[secret-${id}]`;

/** The ids of the tokens in `text`, each once, in order. */
export const secretTokenIds = (text: string): string[] => [...new Set(Array.from(text.matchAll(TOKEN), (match) => match[0].slice(TOKEN_START, -1)))];

/** `text` cut at its tokens, in order: `[["", "ab2c"], [" and ", undefined]]` for a token and a text after it. Read once, however many there are. */
export const secretTokenParts = (text: string): [text: string, id: string | undefined][] => {
    const parts: [string, string | undefined][] = [];
    let at = 0;

    for (const token of text.matchAll(TOKEN)) {
        parts.push([text.slice(at, token.index), token[0].slice(TOKEN_START, -1)]);
        at = token.index + token[0].length;
    }

    return at < text.length ? [...parts, [text.slice(at), undefined]] : parts;
};

/** `text` with every token of `id` replaced; an empty `replacement` takes one of the two spaces around it along. */
export const settleSecretToken = (text: string, id: string, replacement: string): string => {
    const [first = "", ...rest] = text.split(secretToken(id));

    let result = first;

    for (const after of rest) {
        const isDoubled = replacement === "" && after.startsWith(" ") && (result === "" || ENDS_IN_SPACE.test(result));

        result += replacement + (isDoubled ? after.slice(1) : after);
    }

    return result;
};

/** An id none of `taken` is. `random` gives a number from 0 up to 1. */
const freshId = (taken: ReadonlySet<string>, random: () => number): string => {
    for (;;) {
        const id = Array.from({ length: ID_LENGTH }, () => ID_ALPHABET[Math.floor(random() * ID_ALPHABET.length)] ?? "a").join("");

        if (!taken.has(id)) {
            return id;
        }
    }
};

/** One value can only show once another is gone, so the text is read again until it is clean; past this, all that is left is held. */
const MAX_ROUNDS = 10;
/** A held value this long is taken out wherever else it stands: the password that is also in a connection address. */
const MIN_COPY_LENGTH = 6;
/** The rest of a list or an object after a value in it: `","api_key":"…`, which the detector reads as part of a password before it. */
const NEXT_MEMBER = /^["'`]?\s*[,}\]]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** So many symbols beside a token are a password of symbols, not the punctuation around one. */
const SYMBOLS_OF_SECRET = /(?:[^\s"'`,;()[\]{}\\][\s"'`,;()[\]{}\\]*){4}/u;
/** `\n` in a line of JSON: its letter is no part of a value. */
const ESCAPE_SEQUENCE = /\\[nrt]/gu;
/** What may stand right beside a decided text for it to be a value of its own. Not a `.` or a `!`: those can be more of a password. */
const VALUE_EDGE = /^[\s"'`,;]?$/u;
/** The same before one, where its label can stand too. */
const VALUE_START = /^[\s"'`,;:=]?$/u;
/** What is left beside a decided text when nothing of a secret is. */
const ONLY_SEPARATORS = /^[\s"'`,;()[\]{}]*$/u;

/** `text` with `replace` applied to everything that is not a token. */
const besideTokens = (text: string, replace: (part: string) => string): string => {
    let result = "";
    let at = 0;

    for (const token of text.matchAll(TOKEN)) {
        result += replace(text.slice(at, token.index)) + token[0];
        at = token.index + token[0].length;
    }

    return result + replace(text.slice(at));
};

const mayBeSecret = (text: string): boolean => LETTER_OR_DIGIT.test(text) || SYMBOLS_OF_SECRET.test(text);

/** Where the token that `at` falls inside of stands, if there is one. */
const tokenAcross = (text: string, at: number): SecretSpan | undefined => {
    const from = Math.max(0, at - TOKEN_LENGTH);
    const around = text.slice(from, at + TOKEN_LENGTH);

    for (const token of around.matchAll(TOKEN)) {
        const start = from + token.index;
        const end = start + token[0].length;

        if (start < at && end > at) {
            return { end, start };
        }
    }

    return undefined;
};

/** `span` without half a token at either end: the detector can stop before a token's `]`, and half of one names no secret any more. */
const withWholeTokens = (text: string, { end, start }: SecretSpan): SecretSpan => {
    return { end: tokenAcross(text, end)?.end ?? end, start: tokenAcross(text, start)?.start ?? start };
};

/**
 * What to take out of `span`. A span without a token goes as it is. Beside a token (a value the detector reads on from) only what
 * still has a letter or digit does, or a run of symbols, all of it; in the rest of a list or an object, the secrets it has of its own.
 */
const piecesOf = (text: string, span: SecretSpan): SecretSpan[] => {
    const pieces: SecretSpan[] = [];
    let at = span.start;
    let hasToken = false;
    const take = (end: number): void => {
        const part = text.slice(at, end);
        const trimmed = part.trim();
        const start = at + part.indexOf(trimmed);

        if (trimmed === "" || (hasToken && !mayBeSecret(trimmed.replaceAll(ESCAPE_SEQUENCE, "")))) {
            return;
        }

        const own = hasToken && NEXT_MEMBER.test(trimmed) ? secretValues(trimmed) : [];

        pieces.push(
            ...(own.length > 0
                ? own.map((value) => {
                      return { end: start + value.end, start: start + value.start };
                  })
                : [{ end: start + trimmed.length, start }]),
        );
    };
    const tokens = Array.from(text.slice(span.start, span.end).matchAll(TOKEN), (token) => token);

    hasToken = tokens.length > 0;

    for (const token of tokens) {
        take(span.start + token.index);
        at = span.start + token.index + token[0].length;
    }

    take(span.end);

    return pieces;
};

/** Where each of `texts` stands in `text`. */
const occurrences = (text: string, texts: ReadonlyArray<string>): SecretSpan[] => {
    const found: SecretSpan[] = [];

    for (const wanted of texts) {
        for (let at = wanted === "" ? -1 : text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + wanted.length)) {
            found.push({ end: at + wanted.length, start: at });
        }
    }

    return found;
};

/**
 * What is left to hold of `piece` beside the texts the person decided about (`decided`, where they stand in `text`): nothing when it
 * lies inside one. One that stands apart inside it is cut out, and what is beside it is held, symbols too. One that is only a run of its
 * characters (a `1` in a key, `Summer2024` in `Summer2024!`) is not, so a decided text never lets part of another secret through.
 */
const undecided = (text: string, piece: SecretSpan, decided: ReadonlyArray<SecretSpan>): SecretSpan[] => {
    if (decided.some(({ end, start }) => start <= piece.start && end >= piece.end)) {
        return [];
    }

    const isEdge = (at: number): boolean => at < piece.start || at >= piece.end || VALUE_EDGE.test(text[at] ?? "");
    const inside = decided
        .filter((span) => span.start >= piece.start && span.end <= piece.end && isEdge(span.start - 1) && isEdge(span.end))
        .toSorted((a, b) => a.start - b.start);
    const left: SecretSpan[] = [];
    let at = piece.start;

    for (const { end, start } of [...inside, { end: piece.end, start: piece.end }]) {
        const part = text.slice(at, start);
        const trimmed = part.trim();

        if (trimmed !== "" && (inside.length === 0 || !ONLY_SEPARATORS.test(trimmed))) {
            const from = at + part.indexOf(trimmed);

            left.push({ end: from + trimmed.length, start: from });
        }

        at = Math.max(at, end);
    }

    return left;
};

/**
 * `text` with every copy of a value in `tokens` (long enough to be one) replaced, in one pass however many there are. A copy that is
 * part of a text the person decided about (`hunter22` in a decided `hunter22XYZ`) stays: that text was to be left as it is.
 */
const withoutCopies = (text: string, tokens: ReadonlyMap<string, string>, settled: ReadonlyArray<string>): string => {
    const byStart = new Map<string, string[]>();

    for (const value of tokens.keys()) {
        if (value.length < MIN_COPY_LENGTH) {
            continue;
        }

        const start = value.slice(0, MIN_COPY_LENGTH);

        byStart.set(start, [...(byStart.get(start) ?? []), value]);
    }

    if (byStart.size === 0) {
        return text;
    }

    return besideTokens(text, (part) => {
        const decided = occurrences(part, settled).filter((span) => VALUE_START.test(part[span.start - 1] ?? "") && VALUE_EDGE.test(part[span.end] ?? ""));
        const starts = decided.toSorted((a, b) => a.start - b.start);
        let seen = 0;
        let decidedUntil = 0;
        // Asked from left to right, so each span is looked at once: what counts is how far the ones begun by now reach.
        const isDecided = (start: number, end: number): boolean => {
            for (; seen < starts.length && (starts[seen]?.start ?? 0) <= start; seen += 1) {
                decidedUntil = Math.max(decidedUntil, starts[seen]?.end ?? 0);
            }

            return decidedUntil >= end;
        };
        let result = "";
        let at = 0;
        let index = 0;

        while (index < part.length) {
            const from = index;
            // The longest first, so a value that begins another one does not cut it.
            const [value] = (byStart.get(part.slice(from, from + MIN_COPY_LENGTH)) ?? [])
                .filter((candidate) => part.startsWith(candidate, from) && !isDecided(from, from + candidate.length))
                .toSorted((a, b) => b.length - a.length);

            if (value === undefined) {
                index += 1;
            } else {
                result += part.slice(at, from) + (tokens.get(value) ?? "");
                at = from + value.length;
                index = at;
            }
        }

        return result + part.slice(at);
    });
};

export interface HoldSecretsOptions {
    /**
     * The draft's text right before the place `text` goes to. A secret can be one only because of a label that is already there
     * (`password: ` typed, the value pasted); nothing of `before` itself is taken out.
     */
    before?: string;
    /** A number from 0 up to 1. */
    random: () => number;
    /** Texts the person has decided about already (a line that says a key was saved, a value put back as typed): never held again. */
    settled?: ReadonlyArray<string>;
    /** Ids in use. */
    takenIds?: ReadonlyArray<string>;
}

/**
 * `text` with a token in place of each secret, and the secrets taken out: whatever the detector still flags in what is left is made
 * of tokens alone. The same value is one secret wherever it stands, and a token already in `text` stays as it is. A private key block
 * is one secret, whose lines are no use apart.
 */
export const holdSecrets = (text: string, { before = "", random, settled = [], takenIds = [] }: HoldSecretsOptions): { held: HeldSecret[]; text: string } => {
    const idByValue = new Map<string, string>();
    const taken = new Set([...takenIds, ...secretTokenIds(before + text)]);
    const newId = (): string => {
        const id = freshId(taken, random);

        taken.add(id);

        return id;
    };
    const tokenFor = (value: string): string => {
        const id = idByValue.get(value) ?? newId();

        idByValue.set(value, id);

        return secretToken(id);
    };
    let result = text;

    result = result.replaceAll(PRIVATE_KEY_BLOCK, (block) => (settled.some((decided) => decided.includes(block)) ? block : tokenFor(block)));

    for (let round = 0; round <= MAX_ROUNDS; round += 1) {
        const current = before + result;
        const values = secretValues(current);
        const decided = occurrences(current, settled);
        const spans = round === MAX_ROUNDS && values.length > 0 ? [{ end: current.length, start: before.length }] : values;
        const pieces = spans
            .filter((span) => span.end > before.length)
            .flatMap((span) => piecesOf(current, withWholeTokens(current, { end: span.end, start: Math.max(span.start, before.length) })))
            .flatMap((piece) => undecided(current, piece, decided))
            // What is left beside a decided text can have been decided about too, where nothing marks it off (`;Database=prod`).
            .filter((piece) => !settled.includes(current.slice(piece.start, piece.end)));

        if (pieces.length === 0) {
            break;
        }

        let next = "";
        let at = before.length;

        for (const piece of pieces) {
            next += current.slice(at, piece.start) + tokenFor(current.slice(piece.start, piece.end));
            at = piece.end;
        }

        result = next + current.slice(at);
    }

    result = withoutCopies(result, new Map(Array.from(idByValue, ([value, id]) => [value, secretToken(id)])), settled);

    const valueById = new Map([...idByValue].map(([value, id]) => [id, value]));

    // In order of appearance, not the order the rounds found them in.
    return {
        held: secretTokenIds(result).flatMap((id) => {
            const value = valueById.get(id);

            return value === undefined ? [] : [{ id, value }];
        }),
        text: result,
    };
};

/**
 * The part of a flagged stretch to offer as the value to save: the first word that is a secret by itself (`password: hunter22secret`
 * offers the word, not the label), the whole stretch otherwise. Nothing longer than `max` is offered.
 */
export const offeredSecret = (flagged: string, max: number, isSecret: (word: string) => boolean = containsSecret): string => {
    const piece = flagged.trim();
    const offered = piece.split(WHITESPACE).find((candidate) => isSecret(candidate)) ?? piece;

    return offered.length > max ? "" : offered;
};

/** The destination a key's own prefix points at; only a hint the person confirms. The specific prefixes come before the bare `sk-`. */
const PROVIDER_PREFIXES = [
    ["sk-ant-", "anthropic"],
    ["sk-or-", "openrouter"],
    ["gsk_", "groq"],
    ["xai-", "xai"],
    ["sk-", "openai"],
] as const;

export type SecretProviderHint = (typeof PROVIDER_PREFIXES)[number][1];

export const guessSecretProvider = (value: string): SecretProviderHint | undefined => PROVIDER_PREFIXES.find(([prefix]) => value.startsWith(prefix))?.[1];

/** `draft` with every copy of each of `secrets` replaced by `line`; with none left in it, the line goes after the draft. */
export const withSecretLine = (draft: string, secrets: ReadonlyArray<string>, line: string): string => {
    const present = secrets.filter((secret) => secret.length > 0 && draft.includes(secret));

    if (present.length > 0) {
        let text = draft;

        for (const secret of present) {
            text = text.split(secret).join(line);
        }

        return text;
    }

    const gap = draft === "" || ENDS_IN_SPACE.test(draft) ? "" : " ";

    return draft + gap + line;
};
