/**
 * The person's sensitive terms, anonymised before a model sees the text. Pure: no Lunora imports, so the rules are
 * unit-tested directly.
 *
 * `mask` replaces every occurrence of a term (case-insensitively, anywhere in the text, longest spelling first) with the
 * placeholder `⟦N<id>⟧`. The `id` is random and stored with the term (see `SensitiveTermEntry`), so a provider cannot work
 * it out from a guess at the term, and editing the list never points a saved placeholder at another term.
 *
 * A term also matches its other spellings: the decomposed and compatibility forms (`ﬁnance` finds `finance`), its upper
 * case (`STRASSE` finds `straße`), and its JSON-escaped form, so a term with quotes or backslashes is found inside a JSON
 * string the prompt was serialized to. The text is not normalized: characters outside a match come back as they were.
 *
 * `unmask` puts the terms back into the text the model writes. The marker characters are escaped on the way in
 * (`⟦` becomes `⟦L⟧`, `⟧` becomes `⟦R⟧`), so a `⟦…⟧` marker in the masked text only ever comes from a term.
 *
 * Matching is by substring, so "Ann" also masks inside "Annemarie". That over-masks on purpose: a term the model sees
 * is the failure this exists to stop.
 */

export const MIN_SENSITIVE_TERM_LENGTH = 2;
export const MAX_SENSITIVE_TERM_LENGTH = 100;
export const MAX_SENSITIVE_TERMS = 50;

const OPEN = "⟦";
const CLOSE = "⟧";
const ESCAPED_OPEN = "⟦L⟧";
const ESCAPED_CLOSE = "⟦R⟧";
const MARKER = /⟦(?:N([0-9a-f]{8})|([LR]))⟧/gu;

/**
 * Whether a text holds a marker (`⟦`): a term's placeholder, or an escaped literal one. Text that holds one was written with
 * the person's terms masked, so it is not shown outside the run that wrote it.
 */
export const holdsSensitiveMarker = (text: string): boolean => text.includes(OPEN);

/** A placeholder, captured, so `split` keeps each one as its own part. */
const PLACEHOLDER = /(⟦N[0-9a-f]{8}⟧)/u;
/** The longest marker a stream holds back while it waits for its closing character: `⟦N` + eight hex digits + `⟧`, with slack. */
const MAX_HELD_CHARACTERS = 16;

export type SensitiveTermsResult = { ok: true; terms: string[] } | { ok: false; problem: "too-many" | "too-short" | "too-long" | "marker-character" };

/**
 * Cleans a list of terms typed by the person: trims each, drops blank ones, drops a repeat (case-insensitively, first
 * spelling kept), and refuses a term that is too short or long, holds a marker character, or a list over the cap.
 */
export const normalizeSensitiveTerms = (input: ReadonlyArray<string>): SensitiveTermsResult => {
    const terms: string[] = [];
    const seen = new Set<string>();

    for (const raw of input) {
        const term = raw.trim().normalize("NFC");

        if (term === "") {
            continue;
        }

        const { length } = [...term];

        if (length < MIN_SENSITIVE_TERM_LENGTH) {
            return { ok: false, problem: "too-short" };
        }

        if (length > MAX_SENSITIVE_TERM_LENGTH) {
            return { ok: false, problem: "too-long" };
        }

        if (term.includes(OPEN) || term.includes(CLOSE)) {
            return { ok: false, problem: "marker-character" };
        }

        const key = term.toLowerCase();

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        terms.push(term);
    }

    if (terms.length > MAX_SENSITIVE_TERMS) {
        return { ok: false, problem: "too-many" };
    }

    return { ok: true, terms };
};

export interface SensitiveTermUnmaskStream {
    /** Restores what is still held, once the stream has ended. */
    flush: () => string;
    /** Restores the markers in a chunk; a marker still open at the chunk's end is held until the next chunk. */
    write: (chunk: string) => string;
}

/** How a restored term is written into the text around its placeholder. */
export type TermEncoder = (term: string) => string;

/** For text that is JSON: a term written inside a JSON string keeps the string valid when it holds quotes or backslashes. */
export const jsonStringContent: TermEncoder = (term) => JSON.stringify(term).slice(1, -1);

export interface SensitiveTermMask {
    /**
     * Counts the placeholders of this mask's own terms found in `text` as issued, so the model's echo of one is restored. For text the
     * mask did not write itself: a shared thread stores its author's rows masked, and the run that reads them back must still be able
     * to put the author's terms into the author's own reply. Another person's placeholders are not this mask's and stay as they are.
     */
    adopt: (text: string) => void;
    /**
     * A cut position for `text` at or past `limit` that no saved spelling straddles: a term that begins before `limit` and
     * ends after it is read whole, and a surrogate pair is kept together. Cut the raw text here, then mask it.
     */
    cutAt: (text: string, limit: number) => number;
    mask: (text: string) => string;
    /** Masks the terms in text the model already wrote, leaving its placeholders as they are (`mask` would escape them). */
    maskTerms: (text: string) => string;
    readonly size: number;
    unmask: (text: string, encode?: TermEncoder) => string;
    unmaskStream: (encode?: TermEncoder) => SensitiveTermUnmaskStream;
}

const escapeRegExp = (text: string): string => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);

/**
 * A saved term and the id its placeholder carries. The id is random and chosen once, when the term is saved: a provider
 * cannot derive it from the term, and a list edit cannot move it to another term.
 */
export interface SensitiveTermEntry {
    id: string;
    term: string;
}

const PLACEHOLDER_ID = /^[0-9a-f]{8}$/u;

/** A placeholder id no entry in `taken` has: eight random hex digits. */
export const newPlaceholderId = (taken: ReadonlySet<string>): string => {
    for (;;) {
        const [value = 0] = crypto.getRandomValues(new Uint32Array(1));
        const id = value.toString(16).padStart(8, "0");

        if (!taken.has(id)) {
            return id;
        }
    }
};

/**
 * The entries a saved list is stored as. A term that stays keeps its placeholder id, matched case-insensitively so a case-only
 * edit keeps it (the list is deduplicated on the same key, so one key is one term); a new term gets a fresh random id that
 * no kept term holds. The list's order is the order of `terms`.
 */
export const assignPlaceholderIds = (current: ReadonlyArray<SensitiveTermEntry>, terms: ReadonlyArray<string>): SensitiveTermEntry[] => {
    const kept = new Map(current.map((entry) => [entry.term.toLowerCase(), entry.id]));
    const taken = new Set(kept.values());

    return terms.map((term) => {
        const id = kept.get(term.toLowerCase()) ?? newPlaceholderId(taken);

        taken.add(id);

        return { id, term };
    });
};

/** The placeholder a term gets in a mask built from `entries`. */
export const placeholderFor = (entries: ReadonlyArray<SensitiveTermEntry>, term: string): string =>
    `⟦N${entries.find((entry) => entry.term === term)?.id ?? ""}⟧`;

/**
 * The ligatures whose compatibility form is letters (`ﬁ` is `fi`): a text can hold the ligature where the term has the letters.
 * Each is read from its own NFKC form, so the table cannot drift from the normalization the spellings use.
 */
const LIGATURES: ReadonlyArray<{ expansion: string; ligature: string }> = [0xfb_00, 0xfb_01, 0xfb_02, 0xfb_03, 0xfb_04, 0xfb_05, 0xfb_06, 0x01_32, 0x01_33].map(
    (code) => {
        const ligature = String.fromCodePoint(code);

        return { expansion: ligature.normalize("NFKC"), ligature };
    },
);

/**
 * The forms of one spelling that a text may hold: the spelling itself, with each ligature of its letters swapped for the
 * ligature (one at a time, and all together, longest first).
 */
const ligatureForms = (spelling: string): string[] => {
    const forms = new Set<string>([spelling]);
    const applicable = LIGATURES.filter(({ expansion }) => spelling.includes(expansion)).toSorted((a, b) => b.expansion.length - a.expansion.length);
    let all = spelling;

    for (const { expansion, ligature } of applicable) {
        forms.add(spelling.replaceAll(expansion, () => ligature));
        all = all.replaceAll(expansion, () => ligature);
    }

    forms.add(all);

    return [...forms];
};

/**
 * The spellings a term is found under: the term as typed and each of its normalization forms (decomposed, composed by
 * compatibility, and decomposed by compatibility), each in its own case and upper case, each of those with its ligature
 * forms, and each of those JSON-escaped.
 */
const spellingsOf = (term: string): string[] => {
    const spellings = new Set<string>();
    const forms = [term, term.normalize("NFD"), term.normalize("NFKC"), term.normalize("NFKD")];

    const bases = forms.flatMap((form) => [form, form.toUpperCase()]);

    for (const base of bases) {
        for (const form of ligatureForms(base)) {
            spellings.add(form);
            spellings.add(jsonStringContent(form));
        }
    }

    return [...spellings].filter((spelling) => spelling !== "");
};

/** What a viewer who may not read a term sees where its placeholder is. */
export const HIDDEN_TERM_LABEL = "[sensitive term]";

/**
 * The text a viewer reads from a masked message. `entitled` holds the entries whose placeholders the viewer may read: the
 * author of the run passes the entries it issued, anyone else passes none and sees the label. A placeholder no entitled entry
 * holds (another run's, or one the model made up) shows the label too, and an escaped marker reads as the character it stands for.
 */
export const viewText = (text: string, entitled: ReadonlyArray<SensitiveTermEntry> = []): string => {
    const termById = new Map(entitled.map((entry) => [entry.id, entry.term]));

    return text.replaceAll(MARKER, (_marker: string, id: string | undefined, escaped: string | undefined) => {
        if (id !== undefined) {
            return termById.get(id) ?? HIDDEN_TERM_LABEL;
        }

        return escaped === "L" ? OPEN : CLOSE;
    });
};

/** Every string in a stored JSON value, mapped; keys and other kinds of value are kept as they are. */
const mapStrings = (value: unknown, view: (text: string) => string): unknown => {
    if (typeof value === "string") {
        return view(value);
    }

    if (Array.isArray(value)) {
        return value.map((item) => mapStrings(item, view));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, view)]));
    }

    return value;
};

/**
 * A stored message as `viewer` reads it. A row with no `maskOwner` (a private thread's, or one written before the column) is returned
 * as it is. Otherwise its text, its reasoning and every string of its model message are read by `viewText`, with the entries of the
 * row's owner when the viewer is that owner, and none for anyone else.
 */
export const viewMessageRow = <ROW extends { maskOwner?: string; message?: unknown; reasoning?: string; text?: string }>(
    row: ROW,
    viewer: string,
    entitled: ReadonlyArray<SensitiveTermEntry>,
): ROW => {
    if (row.maskOwner === undefined) {
        return row;
    }

    const entries = row.maskOwner === viewer ? entitled : [];
    const view = (text: string) => viewText(text, entries);

    return {
        ...row,
        ...(row.text !== undefined && { text: view(row.text) }),
        ...(row.reasoning !== undefined && { reasoning: view(row.reasoning) }),
        ...(row.message !== undefined && { message: mapStrings(row.message, view) }),
    };
};

// One pass: a second replace would escape the closing character of the escape it had just written.
const escapeMarkers = (text: string): string => text.replaceAll(/[⟦⟧]/gu, (marker) => (marker === OPEN ? ESCAPED_OPEN : ESCAPED_CLOSE));

/**
 * Builds the mask for a list of terms. The list must be the output of `normalizeSensitiveTerms`; an empty list masks
 * nothing and still escapes the marker characters.
 */
export const createSensitiveTermMask = (entries: ReadonlyArray<SensitiveTermEntry>): SensitiveTermMask => {
    const terms = entries.map((entry) => entry.term);
    const ids = entries.map((entry) => entry.id);

    if (ids.some((id) => !PLACEHOLDER_ID.test(id)) || new Set(ids).size !== ids.length) {
        throw new Error("Sensitive-term placeholder ids must be unique, eight hex digits each");
    }

    const indexById = new Map(ids.map((id, index) => [id, index]));

    // One capture group per spelling, longest first, so the regex prefers "Anna Müller" over "Anna" at the same position.
    const order = terms
        .flatMap((term, index) =>
            spellingsOf(term).map((spelling) => {
                return { index, spelling };
            }),
        )
        .toSorted((a, b) => [...b.spelling].length - [...a.spelling].length);
    const pattern = order.length > 0 ? new RegExp(order.map(({ spelling }) => `(${escapeRegExp(spelling)})`).join("|"), "giu") : undefined;
    // A lookahead matches at every start, so a term that overlaps an earlier match is still found (`matchAll` would skip it).
    // The longest spelling, in code units: no match is longer, so a match that starts before a cut ends within this many units of it.
    const reach = Math.max(0, ...order.map(({ spelling }) => spelling.length));
    const overlapping = order.length > 0 ? new RegExp(`(?=(${order.map(({ spelling }) => escapeRegExp(spelling)).join("|")}))`, "giu") : undefined;

    // The placeholders this mask has written into the model's input. Only these are restored: a placeholder the model invents is no term the model was given.
    const issued = new Set<number>();

    const adopt = (text: string): void => {
        for (const [, id] of text.matchAll(MARKER)) {
            const position = id === undefined ? undefined : indexById.get(id);

            if (position !== undefined) {
                issued.add(position);
            }
        }
    };

    const restore = (text: string, encode: TermEncoder = (term) => term): string =>
        text.replaceAll(MARKER, (marker: string, id: string | undefined, escaped: string | undefined) => {
            if (id !== undefined) {
                const position = indexById.get(id);
                const term = position === undefined ? undefined : terms[position];

                return position !== undefined && issued.has(position) && term !== undefined ? encode(term) : marker;
            }

            return escaped === "L" ? OPEN : CLOSE;
        });

    // A term match becomes its placeholder. Shared by `mask` and `maskTerms`: each decides what else the text keeps.
    const replaceTerms = (text: string): string => {
        if (!pattern) {
            return text;
        }

        return text.replace(pattern, (...args: unknown[]) => {
            // The groups sit between the match and the offset: args[1 .. order.length].
            const groups = args.slice(1, 1 + order.length);
            const index = order[groups.findIndex((group) => group !== undefined)]?.index;
            const id = index === undefined ? undefined : ids[index];

            // Unreachable: a match always has one group set. Fail closed rather than emit a placeholder for no term.
            if (index === undefined || id === undefined) {
                throw new Error("sensitive-term match without a term");
            }

            issued.add(index);

            return `⟦N${id}⟧`;
        });
    };

    // A placeholder already in the text is kept as it is (odd split indexes), so masked text masked again is unchanged. Only the
    // plain text between placeholders is masked; a term never holds a marker character, so no term spans a placeholder.
    const mask = (text: string): string =>
        text
            .split(PLACEHOLDER)
            .map((part, index) => (index % 2 === 1 ? part : replaceTerms(escapeMarkers(part))))
            .join("");

    // The split keeps each placeholder as its own part (odd indexes), so a term inside one is never masked.
    const maskTerms = (text: string): string =>
        text
            .split(PLACEHOLDER)
            .map((part, index) => (index % 2 === 1 ? part : replaceTerms(part)))
            .join("");

    /** The spelling a cut at `cut` would split, if one does: a spelling that starts before the cut and ends after it. */
    const splitBy = (text: string, cut: number): { end: number; start: number } | undefined => {
        if (!overlapping) {
            return undefined;
        }

        // A spelling straddles the cut only if it starts within `reach` of it, so only that window is scanned: a long message
        // costs the same as a short one.
        const from = Math.max(0, cut - reach);

        const matches = text.slice(from, cut + reach).matchAll(overlapping);

        for (const match of matches) {
            const start = from + (match.index ?? 0);
            const end = start + (match[1] ?? "").length;

            if (start < cut && cut < end) {
                return { end, start };
            }
        }

        return undefined;
    };

    const cutAt = (text: string, limit: number): number => {
        if (!overlapping || limit >= text.length) {
            return Math.min(limit, text.length);
        }

        // Forward first: a spelling the cut splits is taken whole, so the piece runs up to `reach` past the limit. A chain of
        // overlapping spellings that would run further is not followed.
        let cut = limit;
        let split = splitBy(text, cut);
        let backward = false;

        while (split && split.end <= limit + reach) {
            cut = split.end;
            split = splitBy(text, cut);
        }

        if (split) {
            // Back up instead: to the start of the spelling the cut splits, again and again, so the piece stays within the limit.
            backward = true;
            cut = limit;
            split = splitBy(text, cut);

            while (split) {
                cut = split.start;
                split = splitBy(text, cut);
            }
        }

        // Only a cut between a high and a low surrogate reads back as one code point, above the BMP: take the whole pair, or
        // drop it when backing up, so the piece still stays within the limit.
        if ((text.codePointAt(cut - 1) ?? 0) >= 0x1_00_00) {
            cut += backward ? -1 : 1;
        }

        return Math.min(cut, text.length);
    };

    return {
        adopt,
        cutAt,
        mask,
        maskTerms,
        size: terms.length,
        unmask: restore,
        unmaskStream: (encode?: TermEncoder) => {
            let held = "";

            return {
                flush: (): string => {
                    const rest = held;

                    held = "";

                    return restore(rest, encode);
                },
                write: (chunk: string): string => {
                    const text = held + chunk;
                    const open = text.lastIndexOf(OPEN);

                    held = "";

                    // A marker still open at the chunk's end could complete in the next chunk: hold it back.
                    if (open !== -1 && !text.includes(CLOSE, open) && text.length - open <= MAX_HELD_CHARACTERS) {
                        held = text.slice(open);

                        return restore(text.slice(0, open), encode);
                    }

                    return restore(text, encode);
                },
            };
        },
    };
};

/** The keys of a stored message that hold what a person or a model said or read. Tool inputs (`input`) hold placeholders only and are left alone. */
const STORED_TEXT_KEYS: ReadonlySet<string> = new Set(["content", "reasoning", "text", "value"]);

/** A stored value with every text string masked (`mask`); other keys and values are kept as they are. */
const maskStoredValue = (value: unknown, mask: SensitiveTermMask): unknown => {
    if (Array.isArray(value)) {
        return value.map((item) => maskStoredValue(item, mask));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
                key,
                typeof item === "string" && STORED_TEXT_KEYS.has(key) ? mask.mask(item) : maskStoredValue(item, mask),
            ]),
        );
    }

    return value;
};

/**
 * A message row to store in a shared thread, masked with its author's terms. Only the text fields (`text`, `reasoning`,
 * `typedText`, and the text, reasoning and tool output strings of `message`) are masked; the batch that carries the row stamps
 * `maskOwner`.
 */
export const maskStoredRow = <ROW extends { message?: unknown; reasoning?: string; text?: string; typedText?: string }>(
    row: ROW,
    mask: SensitiveTermMask,
): ROW => {
    return {
        ...row,
        ...(row.text !== undefined && { text: mask.mask(row.text) }),
        ...(row.reasoning !== undefined && { reasoning: mask.mask(row.reasoning) }),
        ...(row.typedText !== undefined && { typedText: mask.mask(row.typedText) }),
        ...(row.message !== undefined && { message: maskStoredValue(row.message, mask) }),
    };
};
