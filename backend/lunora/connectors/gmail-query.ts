/**
 * The owner's search terms for a mail watcher, checked against each message.
 *
 * A Gmail search matches a THREAD when any one of its messages matches, so the messages of a matching thread cannot be taken
 * for matches. What the read tools give of a message is its sender, subject, snippet and labels, so only terms about the sender
 * and the subject can be checked here: `from:` and `subject:`, joined by a space (and), `OR`, and parentheses, with a quoted value
 * when it has spaces. Anything else (a bare word, which Gmail matches in the body; a label; a date; an exclusion) cannot be verified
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

/** Reads `tokens` as: runs of terms and groups (and), separated by `OR`. */
const readAlternatives = (tokens: Token[], at: { index: number }): MailFilter => {
    const alternatives: MailFilter[] = [readRun(tokens, at)];

    while (tokens[at.index]?.kind === "or") {
        at.index += 1;
        alternatives.push(readRun(tokens, at));
    }

    return alternatives.length === 1 ? alternatives[0]! : { kind: "or", nodes: alternatives };
};

const readRun = (tokens: Token[], at: { index: number }): MailFilter => {
    const nodes: MailFilter[] = [];

    for (let token = tokens[at.index]; token !== undefined && token.kind !== "or" && token.kind !== "close"; token = tokens[at.index]) {
        at.index += 1;

        if (token.kind === "term") {
            nodes.push(token);
        } else {
            nodes.push(readAlternatives(tokens, at));

            if (tokens[at.index]?.kind !== "close") {
                throw new Unverifiable();
            }

            at.index += 1;
        }
    }

    if (nodes.length === 0) {
        throw new Unverifiable();
    }

    return nodes.length === 1 ? nodes[0]! : { kind: "and", nodes };
};

/** The terms as a filter a message can be checked against, or `undefined` when they use anything that cannot be verified per message. */
export const parseMailFilter = (terms: string): MailFilter | undefined => {
    try {
        const tokens = tokenize(terms);
        const at = { index: 0 };
        const filter = readAlternatives(tokens, at);

        return at.index === tokens.length ? filter : undefined;
    } catch (error) {
        if (error instanceof Unverifiable) {
            return undefined;
        }

        throw error;
    }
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
