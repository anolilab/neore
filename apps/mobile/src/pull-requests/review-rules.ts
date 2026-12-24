import type { PullRequestFile, ReviewThread } from "@neore/backend/source-control/types";
import type { NumberedDiffLine } from "@neore/client-runtime";
import { diffLineTarget, groupByLine, lineKey, numberDiffLines, threadLineKey, unplacedThreads } from "@neore/client-runtime";

/** One line of a file's diff with what belongs under it. `key` names a line of the file, `undefined` anything else. */
export interface DiffRow {
    key: string | undefined;
    line: NumberedDiffLine;
    threads: ReviewThread[];
}

export interface FileDiff {
    /** Conversations of the file that belong under no line shown. */
    apart: { threads: ReviewThread[] };
    rows: DiffRow[];
}

/** A file's diff with its conversations in place; one on no line shown (outdated, or on a part that was cut) is listed apart, not lost. */
export const fileDiff = (file: PullRequestFile, threads: ReadonlyArray<ReviewThread>): FileDiff => {
    const ownThreads = threads.filter((thread) => thread.path === file.path);
    const lines = file.patch === null ? [] : numberDiffLines(file.patch);
    const keys = lines.map((line) => {
        const target = diffLineTarget(line);

        return target === null ? undefined : lineKey(target.side, target.line);
    });
    const placed = new Set(keys.filter((key) => key !== undefined));
    const threadsAt = groupByLine(ownThreads, threadLineKey);

    return {
        apart: { threads: unplacedThreads(ownThreads, placed) },
        rows: lines.map((line, index) => {
            const key = keys[index];

            return { key, line, threads: key === undefined ? [] : threadsAt.get(key) ?? [] };
        }),
    };
};
