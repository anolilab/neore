/**
 * Lines of a pull request that a person asks an agent about. Strangers wrote them, so a send that holds them says so: to an agent on a computer with a
 * flag (`host-send.ts`), to a chat in the cloud as an attached page. Both read it from the text, which is all that outlives a queue, a reload and an edit.
 */
import type { DiffLineRange } from "./diff-comments";
import { describeRange, quoteUnder } from "./diff-comments";
import { PULL_REQUEST_LINES_START } from "./diff-message-marks";

/** Lines of a pull request as a message quotes them, for a question the person writes under them. `sha` is the commit they were read at. */
export const quotePullRequestLines = ({ sha, url }: { sha: string; url: string }, path: string, range: DiffLineRange): string =>
    quoteUnder(`${PULL_REQUEST_LINES_START}${url}, at commit ${sha.slice(0, 10)}, ${path}, lines ${describeRange(range, "removed")}:`, range);

const ADDRESS = /^https?:\/\/[^\s,]+/u;
const FENCE = /^(`{3,})diff$/u;

/** The address in a line that heads such a quote; empty when somebody changed it. `undefined` for any other line. */
const addressIn = (line: string): string | undefined =>
    line.startsWith(PULL_REQUEST_LINES_START) ? (ADDRESS.exec(line.slice(PULL_REQUEST_LINES_START.length))?.[0] ?? "") : undefined;

/** The address of the pull request whose lines a text holds, empty when the text no longer names it, or `undefined` when it holds none. */
export const pullRequestOfLines = (text: string): string | undefined => {
    for (const line of text.split("\n")) {
        const address = addressIn(line);

        if (address !== undefined) {
            return address;
        }
    }

    return undefined;
};

/**
 * Takes the quotes out of a text: what is left is the person's own. A quote that is not whole any more (its fence was edited) is taken with
 * everything after it, and stays in the text too: its end is not known, so nothing the person wrote is lost and nothing strangers wrote goes unnamed.
 */
export const takePullRequestLines = (text: string): { address: string; isWhole: boolean; quotes: string[]; rest: string } | undefined => {
    const address = pullRequestOfLines(text);

    if (address === undefined) {
        return undefined;
    }

    const lines = text.split("\n");
    const quotes: string[] = [];
    const kept: string[] = [];
    let index = 0;
    let isWhole = true;

    while (index < lines.length) {
        const line = lines[index] as string;

        if (addressIn(line) === undefined) {
            kept.push(line);
            index += 1;
            continue;
        }

        const fence = FENCE.exec(lines[index + 1] ?? "")?.[1];
        const end = fence === undefined ? -1 : lines.indexOf(fence, index + 2);

        if (end === -1) {
            quotes.push(lines.slice(index).join("\n"));
            kept.push(...lines.slice(index));
            isWhole = false;
            break;
        }

        quotes.push(lines.slice(index, end + 1).join("\n"));
        index = end + 1;
    }

    return {
        address,
        isWhole,
        quotes,
        rest: kept
            .join("\n")
            .replaceAll(/\n{3,}/gu, "\n\n")
            .trim(),
    };
};

const COMMIT = ", at commit ";
const LINES = ", lines ";

/** The place in the line that heads a quote, as `src/a.ts:12-15`, or `undefined` when somebody changed the line. A path can hold any of the words around it. */
const placeIn = (heading: string): string | undefined => {
    const commit = heading.indexOf(COMMIT);
    const path = commit === -1 ? -1 : heading.indexOf(", ", commit + COMMIT.length);
    const lines = heading.lastIndexOf(LINES);

    return path === -1 || lines <= path || !heading.endsWith(":") ? undefined : `${heading.slice(path + 2, lines)}:${heading.slice(lines + LINES.length, -1)}`;
};

/**
 * The quotes of a text that are whole, each with the name of its place (`src/a.ts:12-15`), and the text without them. A message box shows them as chips, so
 * that nobody edits the line away by which a send knows them.
 */
export const wholePullRequestLines = (text: string): { quotes: { label: string; text: string }[]; rest: string } => {
    const taken = takePullRequestLines(text);

    if (taken === undefined) {
        return { quotes: [], rest: text };
    }

    // Only the last one can be broken, and that stays in the text.
    const quotes = (taken.isWhole ? taken.quotes : taken.quotes.slice(0, -1)).map((quote) => {
        return { label: placeIn(quote.slice(0, quote.indexOf("\n"))) ?? taken.address, text: quote };
    });

    return { quotes, rest: taken.rest };
};
