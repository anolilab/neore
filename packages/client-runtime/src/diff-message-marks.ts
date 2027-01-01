/** How the messages that hold lines of a diff begin, kept apart from what writes them (`diff-comments.ts`): whoever shows a message asks this. */

/** Starts every review message: whether a message can be one is told by this before any parse. */
export const REVIEW_MESSAGE_START = "I reviewed the changes you made and have ";

/** Starts the lines of a diff that a person asks about. */
export const ASKED_LINES_START = "From the diff of your changes, ";

/**
 * Whether a message holds lines of a diff, read from its text alone: a review sent to a coding agent, or lines asked about, which can stand behind
 * another quote. It over-matches by design: a typed line that begins the same is taken for one too.
 */
export const carriesDiffLines = (text: string): boolean =>
    [REVIEW_MESSAGE_START, ASKED_LINES_START].some((start) => text.startsWith(start) || text.includes(`\n${start}`));
