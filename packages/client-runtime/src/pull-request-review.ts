/** Placing a review's comments on a diff, and what its draft stands for. Shared by the web and the phone. */
import type { DiffSide, NumberedDiffLine } from "./pull-request-diff";
import { diffLineTarget } from "./pull-request-diff";

/** The verdicts a person may give, each behind the capability that offers it: one the host lacks is not shown. */
export const VERDICT_CAPABILITIES = {
    approve: "review.verdictApprove",
    comment: "review.verdictComment",
    request_changes: "review.verdictRequestChanges",
} as const;

/** Where a comment sits in its file's diff; `line` is `null` once it points at no line of it. */
export interface LinePlace {
    line: number | null;
    side: DiffSide;
}

export const lineKey = (side: DiffSide, line: number): string => `${side}:${line}`;

/** Where a thread sits in its file's diff; `null` for one that no longer points at a line of it. */
export const threadLineKey = (thread: LinePlace): string | null => (thread.line === null ? null : lineKey(thread.side, thread.line));

/** `items` by the line they belong to; an item with no line is left out. */
export const groupByLine = <T>(items: ReadonlyArray<T>, keyOf: (item: T) => string | null): Map<string, T[]> => {
    const groups = new Map<string, T[]>();

    for (const item of items) {
        const key = keyOf(item);

        if (key !== null) {
            groups.set(key, [...(groups.get(key) ?? []), item]);
        }
    }

    return groups;
};

/** The threads of a file that sit on no line of the diff shown: outdated by a newer commit, or on a line the patch cut off. */
export const unplacedThreads = <Thread extends LinePlace>(threads: ReadonlyArray<Thread>, placed: ReadonlySet<string>): Thread[] =>
    threads.filter((thread) => {
        const key = threadLineKey(thread);

        return key === null || !placed.has(key);
    });

/** The lines a comment is on, all of one side; `startLine` is `null` for a single line. */
export interface CommentRange {
    line: number;
    side: DiffSide;
    startLine: number | null;
}

/** Why two lines cannot be the ends of one comment: they are in two blocks of the diff, or in no file together. */
export type RangeRefusal = "hunk" | "side";

const numberOn = (line: NumberedDiffLine, side: DiffSide): number | null => (side === "old" ? line.oldLine : line.newLine);

/**
 * The comment from one line to another of the same hunk. The lower line decides the side, so the comment stands under a line of its own side;
 * an unchanged line can begin a range of either file.
 */
const rangeInHunk = (upper: NumberedDiffLine, lower: NumberedDiffLine): CommentRange | RangeRefusal => {
    const end = diffLineTarget(lower);

    if (end === null || upper.place === null) {
        return "hunk";
    }

    const start = numberOn(upper, end.side);

    return start === null ? "side" : { line: end.line, side: end.side, startLine: start === end.line ? null : start };
};

/** The comment on the lines between two positions of a patch, whichever is the upper one, or why there can be none. */
export const commentRange = (lines: ReadonlyArray<NumberedDiffLine>, from: number, to: number): CommentRange | RangeRefusal => {
    const upper = lines[Math.min(from, to)];
    const lower = lines[Math.max(from, to)];

    if (upper === undefined || lower === undefined) {
        return "hunk";
    }

    for (let index = Math.min(from, to) + 1; index < Math.max(from, to); index += 1) {
        if (lines[index]?.kind === "hunk") {
            return "hunk";
        }
    }

    return rangeInHunk(upper, lower);
};

/** The next position up or down that a comment from `anchor` can reach, past lines of the other side, or why there is none. */
export const stepCommentRange = (lines: ReadonlyArray<NumberedDiffLine>, anchor: number, head: number, step: -1 | 1): number | RangeRefusal => {
    const from = lines[anchor];
    let refusal: RangeRefusal = "hunk";

    if (from === undefined) {
        return refusal;
    }

    for (let index = head + step; ; index += step) {
        const to = lines[index];

        if (to === undefined || to.kind === "hunk") {
            break;
        }

        // "No newline at end of file" is no line of the file.
        if (to.place !== null) {
            const range = index < anchor ? rangeInHunk(to, from) : rangeInHunk(from, to);

            if (typeof range !== "string") {
                return index;
            }

            refusal = range;
        }
    }

    return refusal;
};

/** Whether a line of the patch is one of the comment's, counted on the comment's side. */
export const isInCommentRange = (line: NumberedDiffLine, { line: end, side, startLine }: CommentRange): boolean => {
    const number = numberOn(line, side);

    return number !== null && number >= (startLine ?? end) && number <= end;
};

/** The text of the comment's lines as the patch shows them: a later patch holds the comment's lines only where this text is. */
export const commentRangeText = (lines: ReadonlyArray<NumberedDiffLine>, range: CommentRange): string =>
    lines
        .filter((line) => isInCommentRange(line, range))
        .map(({ text }) => text)
        .join("\n");

/** The positions in the patch of every line that a comment on several lines covers, by the side it is on. */
export const rangePositions = (
    lines: ReadonlyArray<NumberedDiffLine>,
    comments: Iterable<{ line: number | null; side: DiffSide; startLine: number | null }>,
): Record<DiffSide, ReadonlySet<number>> => {
    const positions = { new: new Set<number>(), old: new Set<number>() };

    for (const { line: end, side, startLine } of comments) {
        if (end !== null && startLine !== null) {
            for (const [position, line] of lines.entries()) {
                if (isInCommentRange(line, { line: end, side, startLine })) {
                    positions[side].add(position);
                }
            }
        }
    }

    return positions;
};

/** The positions in the patch of every line that one of `comments` is on, on whichever side. */
export const commentedPositions = (
    lines: ReadonlyArray<NumberedDiffLine>,
    comments: ReadonlyArray<{ line: number | null; side: DiffSide; startLine: number | null }>,
): ReadonlySet<number> =>
    new Set(
        lines.flatMap((line, position) =>
            comments.some(({ line: end, side, startLine }) => end !== null && isInCommentRange(line, { line: end, side, startLine })) ? [position] : [],
        ),
    );

/**
 * An approval given on an earlier commit does not follow a push: a draft with no comments would otherwise be posted with it on the new
 * head. It reads as not chosen until the reviewer approves again. A draft with comments stays on the commit they were written against.
 */
export const isApprovalFromEarlier = (
    draft: { comments: ReadonlyArray<unknown>; commitId: string; verdict: string | null } | null | undefined,
    headSha: string,
): boolean => draft?.verdict === "approve" && draft.comments.length === 0 && draft.commitId !== headSha;

/** How many of the files are marked as viewed; one that changed since is not. */
export const countViewed = (paths: Iterable<string>, states: ReadonlyMap<string, string>): number => {
    let count = 0;

    for (const path of paths) {
        count += states.get(path) === "viewed" ? 1 : 0;
    }

    return count;
};
