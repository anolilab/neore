/**
 * The owner's search terms for a mail watcher, checked against each message.
 *
 * A Gmail search matches a THREAD when any one of its messages matches, so the messages of a matching thread cannot be taken
 * for matches. What the read tools give of a message is its sender, subject, snippet and labels, so only terms about the sender
 * and the subject can be checked here: `from:` and `subject:`, joined by a space (and), `OR`, and parentheses, with a quoted value
 * when it has spaces. An `OR` binds tighter than the space, as in Gmail. Anything else (a bare word, which Gmail matches in the body; a label; a date; an exclusion) cannot be verified
 * for a message, and is refused when the watcher is saved rather than taken as true.
 */

export type MailFilter =
    | { field: "from" | "subject"; kind: "term"; value: string }
    | { kind: "and"; nodes: MailFilter[] }
    | { kind: "or"; nodes: MailFilter[] };

type Token = { kind: "close" | "open" | "or" } | { field: "from" | "subject"; kind: "term"; value: string };

class Unverifiable extends Error {}

const WHITESPACE = /\s/u;
const WORD = /^[^\s()]+/u;
const BARE_VALUE = /^[^\s()]*/u;
const NEEDS_QUOTES = /[\s()"]/u;

const FIELDS = ["from", "subject"] as const;

const tokenize = (terms: string): Token[] => {
    const tokens: Token[] = [];
    let at = 0;

    while (at < terms.length) {
        const character = terms[at]!;

        if (WHITESPACE.test(character)) {
            at += 1;
        } else if (character === "(" || character === ")") {
            tokens.push({ kind: character === "(" ? "open" : "close" });
            at += 1;
        } else {
            const field = FIELDS.find((name) => terms.startsWith(`${name}:`, at));

            if (field === undefined) {
                // `OR`, and nothing else a bare word could be.
                const word = WORD.exec(terms.slice(at))![0];

                if (word !== "OR") {
                    throw new Unverifiable();
                }

                tokens.push({ kind: "or" });
                at += word.length;
            } else {
                const start = at + field.length + 1;
                const quoted = terms[start] === '"';
                const end = quoted ? terms.indexOf('"', start + 1) : start + BARE_VALUE.exec(terms.slice(start))![0].length;

                if (end === -1) {
                    throw new Unverifiable();
                }

                const value = terms.slice(quoted ? start + 1 : start, end).trim();

                // `from:me` is the owner's own alias: Gmail resolves it, and a message does not say it.
                if (value === "" || (field === "from" && value.toLowerCase() === "me")) {
                    throw new Unverifiable();
                }

                tokens.push({ field, kind: "term", value });
                at = quoted ? end + 1 : end;
            }
        }
    }

    return tokens;
};

/**
 * Reads `tokens` as Gmail does: an `OR` binds tighter than the space around it, so `from:a subject:b OR subject:c` is
 * `from:a` AND (`subject:b` OR `subject:c`). The filter is the AND of one or more alternatives.
 */
const readAll = (tokens: Token[], at: { index: number }): MailFilter => {
    const items: MailFilter[] = [readAlternatives(tokens, at)];

    for (let next = tokens[at.index]; next !== undefined && next.kind !== "close"; next = tokens[at.index]) {
        items.push(readAlternatives(tokens, at));
    }

    return items.length === 1 ? items[0]! : { kind: "and", nodes: items };
};

/** A term or a group, then any number of `OR` and another. */
const readAlternatives = (tokens: Token[], at: { index: number }): MailFilter => {
    const alternatives: MailFilter[] = [readAtom(tokens, at)];

    while (tokens[at.index]?.kind === "or") {
        at.index += 1;
        alternatives.push(readAtom(tokens, at));
    }

    return alternatives.length === 1 ? alternatives[0]! : { kind: "or", nodes: alternatives };
};

const readAtom = (tokens: Token[], at: { index: number }): MailFilter => {
    const token = tokens[at.index];

    // An OR with nothing before it, a group closed that was never opened, or the end of the terms: nothing to read.
    if (token === undefined || token.kind === "or" || token.kind === "close") {
        throw new Unverifiable();
    }

    at.index += 1;

    if (token.kind === "term") {
        return token;
    }

    const group = readAll(tokens, at);

    if (tokens[at.index]?.kind !== "close") {
        throw new Unverifiable();
    }

    at.index += 1;

    return group;
};

/** The terms as a filter a message can be checked against, or `undefined` when they use anything that cannot be verified per message. */
export const parseMailFilter = (terms: string): MailFilter | undefined => {
    try {
        const tokens = tokenize(terms);
        const at = { index: 0 };
        const filter = readAll(tokens, at);

        return at.index === tokens.length ? filter : undefined;
    } catch (error) {
        if (error instanceof Unverifiable) {
            return undefined;
        }

        throw error;
    }
};

const withQuotes = (value: string): string => (NEEDS_QUOTES.test(value) ? `"${value}"` : value);

/**
 * The filter written with every group explicit: a term as it is, an AND as `(a b)`, an OR as `(a OR b)`. This is what is saved and
 * what Gmail is asked, so the search and the check of each message read the terms the same way whatever precedence Gmail applies.
 */
export const formatMailFilter = (filter: MailFilter): string => {
    if (filter.kind === "term") {
        return `${filter.field}:${withQuotes(filter.value)}`;
    }

    return `(${filter.nodes.map((node) => formatMailFilter(node)).join(filter.kind === "or" ? " OR " : " ")})`;
};

const escaped = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** Whether one message matches: a sender contains the value; a subject has the value as whole words, in either case. */
export const matchesMailFilter = (filter: MailFilter, message: { sender: string; subject: string }): boolean => {
    if (filter.kind === "and") {
        return filter.nodes.every((node) => matchesMailFilter(node, message));
    }

    if (filter.kind === "or") {
        return filter.nodes.some((node) => matchesMailFilter(node, message));
    }

    // A whole address, its local part, its domain or a word of the display name: the value must not run on into more of an address or a
    // name (`from:alice` is not `malice@other.com`, `from:ada` not `notada@example.com`).
    if (filter.field === "from") {
        return new RegExp(String.raw`(?<![\p{L}\p{N}._%+-])${escaped(filter.value)}(?![\p{L}\p{N}._%+-])`, "iu").test(message.sender);
    }

    return new RegExp(String.raw`(?<![\p{L}\p{N}])${escaped(filter.value)}(?![\p{L}\p{N}])`, "iu").test(message.subject);
};
