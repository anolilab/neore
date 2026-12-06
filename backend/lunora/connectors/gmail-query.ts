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
const BARE_VALUE = /^[^\s()"]*/u;
/** What Gmail splits an address or a name on, as far as is known: a value matches when its parts are a run of the sender's parts. */
const SENDER_PART_BREAK = /[\s<>"',@.-]+/u;

const ADDRESS_IN_BRACKETS = /<([^<>]+)>\s*$/u;
const BARE_ADDRESS = /^[^\s<>"',;()@]+@[^\s<>"',;()@]+$/u;
const ADDRESS_OR_DOMAIN = /[.@]/u;

/** The address of a sender written `Name <address>` or as a bare address; nothing when it is written any other way, which an address filter then does not match. */
const addressOf = (sender: string): string | undefined => {
    const candidate = (ADDRESS_IN_BRACKETS.exec(sender)?.[1] ?? sender).trim();

    return BARE_ADDRESS.test(candidate) ? candidate : undefined;
};

const inDomain = (domain: string, wanted: string): boolean => domain === wanted || domain.endsWith(`.${wanted}`);

/** Whether the address `address` is what an address or domain `value` names (both in lower case). */
const addressMatches = (value: string, address: string): boolean => {
    const at = address.lastIndexOf("@");
    const domain = address.slice(at + 1);

    if (value.startsWith("@")) {
        return inDomain(domain, value.slice(1));
    }

    if (value.includes("@")) {
        return address === value;
    }

    // A dotted value with no `@`: a domain (or a subdomain of it), or a run of the parts of the name before the `@`.
    const wanted = senderParts(value);
    const local = senderParts(address.slice(0, at));

    return inDomain(domain, value) || local.some((_, start) => wanted.every((part, offset) => local[start + offset] === part));
};

// Marks stay inside a word, so a script that writes with combining marks is not split into fragments.
const SUBJECT_WORD_BREAK = /[^\p{L}\p{M}\p{N}]+/u;

// Both sides are composed (NFC) first: `café` and `cafe` followed by an accent are one word.
const subjectWords = (text: string): string[] =>
    text
        .normalize("NFC")
        .toLowerCase()
        .split(SUBJECT_WORD_BREAK)
        .filter((word) => word !== "");

const senderParts = (text: string): string[] =>
    text
        .toLowerCase()
        .split(SENDER_PART_BREAK)
        .filter((part) => part !== "");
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
                if (
                    value === "" ||
                    (field === "from" && (value.toLowerCase() === "me" || senderParts(value).length === 0)) ||
                    (field === "subject" && subjectWords(value).length === 0)
                ) {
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

/** Whether any term of the filter is about the subject, which a message that did not give one cannot be checked against. */
export const asksSubject = (filter: MailFilter): boolean =>
    filter.kind === "term" ? filter.field === "subject" : filter.nodes.some((node) => asksSubject(node));

/** Whether one message matches: a sender contains the value; a subject has the value as whole words, in either case. */
export const matchesMailFilter = (filter: MailFilter, message: { sender: string; subject: string }): boolean => {
    if (filter.kind === "and") {
        return filter.nodes.every((node) => matchesMailFilter(node, message));
    }

    if (filter.kind === "or") {
        return filter.nodes.some((node) => matchesMailFilter(node, message));
    }

    // The sender is split the way Gmail splits it, and the value must be a run of its parts: `from:acme` finds `j@acme.com`, `from:john`
    // finds `john.smith@x.com`, `from:@acme.com` finds a subdomain's mail, and `from:alice` does not find `malice@other.com`. A check
    // stricter than the search would drop mail Gmail returned without a word.
    // A value that is an address or a domain (it has an `@` or a `.`) is matched against the address alone: a display name is whatever its sender
    // writes, so `"ada@example.com" <evil@x.com>` must not pass for `from:ada@example.com`. And it is matched as written, not as loose parts, so
    // `other-ada@example.com` is not `ada@example.com`: a full address must be the address, `@domain` its domain or a subdomain of it, and a
    // dotted value its domain or a subdomain, or a run of the parts before the `@`. A bare word may also be a word of the display name.
    if (filter.field === "from") {
        const value = filter.value.trim().toLowerCase();

        if (ADDRESS_OR_DOMAIN.test(value)) {
            const address = addressOf(message.sender)?.toLowerCase();

            return address !== undefined && addressMatches(value, address);
        }

        const wanted = senderParts(value);
        const parts = senderParts(message.sender);

        return parts.some((_, start) => wanted.every((part, offset) => parts[start + offset] === part));
    }

    // Gmail reads a subject by its words and ignores the spacing and punctuation between them: the value's words must be a run of the subject's.
    const wanted = subjectWords(filter.value);
    const words = subjectWords(message.subject);

    return wanted.length > 0 && words.some((_, start) => wanted.every((word, offset) => words[start + offset] === word));
};
