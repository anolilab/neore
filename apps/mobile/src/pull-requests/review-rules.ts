import type { PullRequestFile, ReviewThread } from "@neore/backend/source-control/types";
import type { NumberedDiffLine } from "@neore/client-runtime";
import { diffLineTarget, groupByLine, isApprovalFromEarlier, lineKey, numberDiffLines, threadLineKey, unplacedThreads } from "@neore/client-runtime";

import { fill } from "@/chat/collections/text";

import type { PullRequestSnapshot } from "./pull-requests-api";
import type { CommentPlace, DraftComment, ReviewDraft, SubmitAnswer } from "./review-api";
import type { ReviewText } from "./review-text";
import type { PullRequestText } from "./text";
import { failureWords } from "./words";

/** One line of a file's diff with what belongs under it. `key` names a line a comment can be on, `undefined` any other. */
export interface DiffRow {
    drafts: DraftComment[];
    key: string | undefined;
    line: NumberedDiffLine;
    threads: ReviewThread[];
}

export interface FileDiff {
    /** Comments and conversations of the file that belong under no line shown. */
    apart: { drafts: DraftComment[]; threads: ReviewThread[] };
    rows: DiffRow[];
}

/**
 * A file's diff with its comments in place. A draft's line numbers count the commit it was written on, so its comments go under a line
 * only while that commit is the one shown. A line of the OLD file depends on the base too, which a draft does not name: those are listed
 * apart rather than put on a line that may be another one.
 */
export const fileDiff = (file: PullRequestFile, threads: ReadonlyArray<ReviewThread>, draft: ReviewDraft | null | undefined, headSha: string): FileDiff => {
    const ownThreads = threads.filter((thread) => thread.path === file.path);
    const ownDrafts = (draft?.comments ?? []).filter((comment) => comment.path === file.path);
    const lines = file.patch === null ? [] : numberDiffLines(file.patch);
    const keys = lines.map((line) => {
        const target = diffLineTarget(line);

        return target === null ? undefined : lineKey(target.side, target.line);
    });
    const placed = new Set(keys.filter((key) => key !== undefined));
    const isPlaced = (comment: DraftComment): boolean =>
        draft?.commitId === headSha && comment.side === "new" && placed.has(lineKey(comment.side, comment.line));
    const threadsAt = groupByLine(ownThreads, threadLineKey);
    const draftsAt = groupByLine(ownDrafts.filter((comment) => isPlaced(comment)), (comment) => lineKey(comment.side, comment.line));

    return {
        apart: { drafts: ownDrafts.filter((comment) => !isPlaced(comment)), threads: unplacedThreads(ownThreads, placed) },
        rows: lines.map((line, index) => {
            const key = keys[index];

            return { drafts: key === undefined ? [] : draftsAt.get(key) ?? [], key, line, threads: key === undefined ? [] : threadsAt.get(key) ?? [] };
        }),
    };
};

/** The next line a comment can be on, from `key` in one direction; the same one at the end of the diff. */
export const stepLine = (rows: ReadonlyArray<DiffRow>, key: string, step: -1 | 1): string => {
    const keys = rows.flatMap((row) => row.key ?? []);

    return keys[keys.indexOf(key) + step] ?? key;
};

/** The draft's comment at a place with exactly this text: a save whose answer was lost went through when it is there. */
export const savedComment = (draft: ReviewDraft | null | undefined, { line, path, side }: CommentPlace, body: string): DraftComment | undefined =>
    draft?.comments.find((comment) => comment.body === body && comment.path === path && comment.side === side && comment.line === line);

/** Why the review cannot be submitted now. */
export type ReviewBlock = "baseUnknown" | "chooseVerdict" | "earlierApproval" | "stale" | "submitting";

/** Whether a new comment can go on the diff shown: once a draft holds comments, only ones on their commit can join them. */
export const canCommentOn = (draft: ReviewDraft | null | undefined, headSha: string, isStale: boolean): boolean =>
    !isStale && draft !== undefined && draft?.submitting !== true && (draft === null || draft.comments.length === 0 || draft.commitId === headSha);

export const submitBlock = (snapshot: PullRequestSnapshot, draft: ReviewDraft | null, isStale: boolean): ReviewBlock | undefined => {
    if (draft?.submitting === true) {
        return "submitting";
    }

    if (isStale) {
        return "stale";
    }

    if (isApprovalFromEarlier(draft, snapshot.info.headSha)) {
        return "earlierApproval";
    }

    if (draft === null || draft.verdict === null) {
        return "chooseVerdict";
    }

    // The server holds the review to the base commit that was seen; one the host never named cannot be held to.
    return snapshot.info.baseSha ? undefined : "baseUnknown";
};

/** What came of submitting. Every answer but `ok` leaves the review as a draft, and says so. */
export const submitWords = (answer: SubmitAnswer, host: string, text: ReviewText, common: PullRequestText): string => {
    switch (answer.status) {
        case "in_progress": {
            return text.blocks.submitting;
        }
        case "needs_text": {
            return text.needsText;
        }
        case "needs_verdict": {
            return text.blocks.chooseVerdict;
        }
        case "no_draft": {
            return text.noDraft;
        }
        case "ok": {
            return fill(text.submitted, { host });
        }
        case "rejected": {
            return `${answer.reason === null ? fill(text.refused, { host }) : fill(text.refusedWhy, { host, reason: answer.reason })} ${text.kept}`;
        }
        case "unconfirmed": {
            return `${fill(text.unconfirmed, { host })} ${text.kept}`;
        }
        default: {
            return `${failureWords(answer.status, host, common)} ${text.kept}`;
        }
    }
};
