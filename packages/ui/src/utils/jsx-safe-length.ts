// Reads tags the way the JSX grammars of `@tanstack/highlight` do, to know before giving them text whether they can read it in a time that is
// linear in its length: one tag that does not close makes them read on from every tag inside it again.

/** How far a tag is looked at for its closing `>`. A tag that runs longer is read as not closed. */
const TAG_REACH = 2000;
/** Tags that may be left open before the JSX grammar stops. Each doubles its time over what follows it, and tidy JSX has none. */
const LOOSE_TAG_LIMIT = 2;
const TAG_OPENING = /<\/?[A-Za-z]/gu;
const TAG_NAME = /[A-Za-z][\w:.-]*/uy;
const LETTER = /[A-Za-z]/u;
const AFTER_TAG_START = /(?:[=([{,:;!&|?>]|\b(?:return|case|yield))$/u;
const AFTER_REGEX_START = /(?:[=([{,:;!&|?~+*%^<>-]|\b(?:case|delete|in|instanceof|of|return|throw|typeof|void|yield))$/u;

const textBefore = (code: string, index: number): string => code.slice(Math.max(0, index - 64), index);

/** Whether the grammar reads a `<` at `index` as the start of a tag: after an operator or a bracket, at the start of a line, or at the start of the text. */
const startsTag = (code: string, index: number): boolean => {
    const before = textBefore(code, index);
    const text = before.trimEnd();

    return text === "" || before.slice(text.length).includes("\n") || AFTER_TAG_START.test(text);
};

const startsRegex = (code: string, index: number): boolean => {
    const before = textBefore(code, index).trimEnd();

    return before === "" || AFTER_REGEX_START.test(before);
};

/** The index just past the tag name that starts at `start`. */
const afterTagName = (code: string, start: number): number => {
    TAG_NAME.lastIndex = start;

    return start + (TAG_NAME.exec(code)?.[0].length ?? 0);
};

// The skip functions below return the index after what they skipped, `index` itself when there is nothing to skip, or -1 when what follows
// is not certain, which the callers pass on. A string, comment or template hides a `>` or a brace from the grammar, so they are skipped the
// way it skips them.

/** After the string at `index`. Outside braces it may span lines; inside, an unfinished one ends at its line. */
const skipQuoted = (code: string, index: number, limit: number, multiline: boolean): number => {
    let close = index + 1;

    while (close < limit) {
        if (code[close] === "\\") {
            close += 2;
        } else if (code[close] === code[index]) {
            return close + 1;
        } else if (!multiline && code[close] === "\n") {
            return close;
        } else {
            close += 1;
        }
    }

    return -1;
};

/** After the `//` or `/*` comment at `index`. */
const skipComment = (code: string, index: number, limit: number): number => {
    const end = code[index + 1] === "/" ? code.indexOf("\n", index) : code.indexOf("*/", index + 2) + 2;

    return end < 2 || end > limit ? -1 : end;
};

/** After the template at `index`. */
function skipTemplate(code: string, index: number, limit: number, nested: number): number {
    let close = index + 1;

    while (close < limit) {
        if (code[close] === "\\") {
            close += 2;
        } else if (code[close] === "`") {
            return close + 1;
        } else if (code[close] === "$" && code[close + 1] === "{") {
            close = skipExpression(code, close + 2, limit, nested);

            if (close === -1) {
                return -1;
            }
        } else {
            close += 1;
        }
    }

    return -1;
}

/** After a tag that starts at `index` in braces and closes itself. A tag anywhere else, or a `<` the grammar does not read as a tag, is not skipped. */
const skipNestedTag = (code: string, index: number, nested: number, inBraces: boolean): number => {
    const next = code[index + 1] ?? "";

    if (next === "/" || next === ">") {
        return -1;
    }

    if (!LETTER.test(next) || !startsTag(code, index)) {
        return index;
    }

    const end = inBraces && nested < 2 ? tagEnd(code, afterTagName(code, index + 1), nested + 1) : -1;

    return end === -1 || code[end - 1] !== "/" ? -1 : end + 1;
};

/** After the string, comment, template, braces or nested tag at `index`; a regular expression is not certain. */
function skipPart(code: string, index: number, limit: number, inBraces: boolean, nested: number): number {
    switch (code[index]) {
        case '"':
        case "'": {
            return skipQuoted(code, index, limit, !inBraces);
        }
        case "/": {
            if (code[index + 1] === "/" || code[index + 1] === "*") {
                return skipComment(code, index, limit);
            }

            return startsRegex(code, index) ? -1 : index;
        }
        case "<": {
            return skipNestedTag(code, index, nested, inBraces);
        }
        case "`": {
            return skipTemplate(code, index, limit, nested);
        }
        case "{": {
            return inBraces ? index : skipExpression(code, index + 1, limit, nested);
        }
        default: {
            return index;
        }
    }
}

/** After the `}` that closes the brace before `from`. */
function skipExpression(code: string, from: number, limit: number, nested: number): number {
    let depth = 1;
    let index = from;

    while (index < limit) {
        if (code[index] === "{") {
            depth += 1;
        } else if (code[index] === "}") {
            depth -= 1;

            if (depth === 0) {
                return index + 1;
            }
        }

        const after = skipPart(code, index, limit, true, nested);

        if (after === -1) {
            return -1;
        }

        index = after === index ? index + 1 : after;
    }

    return -1;
}

/**
 * The index of the `>` that ends the tag whose name ends at `from`, read the way the JSX grammar reads it, or -1 when that is not certain:
 * a regular expression, a tag in the tag or in its braces other than a self-closing one, or no `>` within {@link TAG_REACH}. A `>` in a string
 * or in braces (`=>`) does not end a tag, which is why counting `<` and `>` cannot tell.
 */
function tagEnd(code: string, from: number, nested = 0): number {
    const limit = Math.min(code.length, from + TAG_REACH);
    let index = from;

    while (index < limit) {
        if (code[index] === ">") {
            return index;
        }

        const after = skipPart(code, index, limit, false, nested);

        if (after === -1) {
            return -1;
        }

        index = after === index ? index + 1 : after;
    }

    return -1;
}

/**
 * How much of `code`, from its start, the JSX grammar can read in a time linear in its length: up to the line of the first tag past
 * {@link LOOSE_TAG_LIMIT} that may not close. The rest is read as TypeScript.
 */
export const jsxSafeLength = (code: string): number => {
    let loose = 0;
    let cursor = 0;

    for (;;) {
        TAG_OPENING.lastIndex = cursor;

        const match = TAG_OPENING.exec(code);

        if (match === null) {
            return code.length;
        }

        const end = tagEnd(code, afterTagName(code, match.index + match[0].length - 1));

        if (end >= 0) {
            cursor = end + 1;
        } else {
            loose += 1;
            cursor = match.index + 1;

            if (loose > LOOSE_TAG_LIMIT) {
                return code.lastIndexOf("\n", match.index) + 1;
            }
        }
    }
};
