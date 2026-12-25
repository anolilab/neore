/**
 * What a chat about an issue is given of it: the issue and its comments, as text strangers wrote, within a budget. The newest
 * comments are kept when not all fit, since that is where an issue stands now, and what is left out is counted, by where it is missing.
 */
import { stripHiddenText } from "@neore/ai/utils";

import type { IssueComment, IssueDetail } from "./issue-types";

const BODY_MAX_CHARS = 12_000;
const COMMENT_MAX_CHARS = 3000;
/** Every comment kept, together: with the body it stays inside what an attached page may hold (`PAGE_CONTEXT_LIMITS.text`). */
const COMMENTS_MAX_CHARS = 16_000;
/** What a comment costs beside its text: its heading and the note that it was cut. */
const COMMENT_OVERHEAD_CHARS = 60;
const LABELS_MAX = 20;
const LABEL_MAX_CHARS = 50;
const PULL_REQUESTS_MAX = 10;

interface CutText {
    cut: boolean;
    text: string;
}

export interface IssueEvidence {
    author: string;
    body: CutText;
    /** Oldest first. */
    comments: (CutText & { author: string })[];
    /** Comments the issue has that are not in `comments`, by where they are missing. */
    commentsLeftOut: { hidden: number; newer: number; older: number };
    labels: string[];
    number: number;
    /** Pull requests that close the issue when they merge: somebody may be on it already. */
    pullRequests: { number: number; repository: string; state: string }[];
    repository: string;
    title: string;
}

/** The comments read of an issue, oldest first. */
export interface ReadComments {
    items: ReadonlyArray<IssueComment>;
    /** Which end the read stopped short of, when it did: the issue's other comments are `older` or `newer` than these. */
    missing: "newer" | "older" | null;
}

const clean = (text: string): string => stripHiddenText(text).text;

const INDENT = "  ";

/** How long `text` is once {@link indented}: short lines weigh the most. */
const costOf = (text: string): number => text.length + INDENT.length * text.split("\n").length;

const cutTo = (raw: string, max: number, alreadyCut: boolean): CutText => {
    const whole = clean(raw);
    let text = whole.slice(0, max);

    while (costOf(text) > max) {
        text = text.slice(0, Math.floor((text.length * max) / costOf(text)));
    }

    return { cut: alreadyCut || text.length < whole.length, text };
};

export const issueEvidence = (detail: IssueDetail, { items, missing }: ReadComments): IssueEvidence => {
    const visible = items.filter((comment) => !comment.hidden);
    const unread = Math.max(0, detail.commentCount - items.length);
    const kept: IssueEvidence["comments"] = [];
    let room = COMMENTS_MAX_CHARS;

    for (const comment of visible.toReversed()) {
        const author = clean(comment.authorLogin);
        const body = cutTo(comment.body, COMMENT_MAX_CHARS, comment.bodyTruncated);

        room -= costOf(body.text) + author.length + COMMENT_OVERHEAD_CHARS;

        if (room < 0) {
            break;
        }

        kept.unshift({ author, ...body });
    }

    return {
        author: clean(detail.authorLogin),
        body: cutTo(detail.body, BODY_MAX_CHARS, detail.bodyTruncated),
        comments: kept,
        commentsLeftOut: {
            hidden: items.length - visible.length,
            newer: missing === "newer" ? unread : 0,
            older: visible.length - kept.length + (missing === "older" ? unread : 0),
        },
        labels: detail.labels.slice(0, LABELS_MAX).map((label) => clean(label.name).slice(0, LABEL_MAX_CHARS)),
        number: detail.number,
        pullRequests: detail.pullRequests.slice(0, PULL_REQUESTS_MAX).map(({ number, repository, state }) => {
            return { number, repository, state };
        }),
        repository: detail.repository,
        title: clean(detail.title),
    };
};

/** Indented, so a line somebody wrote never reads as one of the headings around it. */
const indented = ({ cut, text }: CutText): string =>
    [...(text.trim() === "" ? ["(empty)"] : text.split("\n")), ...(cut ? ["[…cut short]"] : [])].map((line) => `${INDENT}${line}`).join("\n");

const leftOutLine = (count: number, what: string): string[] => (count > 0 ? [`${String(count)} ${what}`] : []);

/** The evidence as the text of an attached page (`formatPageContextPart`), which quotes it whole and says it is untrusted. */
export const issueEvidenceText = (evidence: IssueEvidence): string =>
    [
        `Issue ${evidence.repository}#${String(evidence.number)}, opened by ${evidence.author}`,
        ...(evidence.labels.length > 0 ? [`Labels: ${evidence.labels.join(", ")}`] : []),
        ...evidence.pullRequests.map((pull) => `Closed by ${pull.repository}#${String(pull.number)} when it merges (${pull.state})`),
        "Description:",
        indented(evidence.body),
        ...leftOutLine(evidence.commentsLeftOut.hidden, "comments a maintainer hid are left out."),
        ...leftOutLine(evidence.commentsLeftOut.older, "older comments are not shown here."),
        ...evidence.comments.flatMap((comment) => [`Comment by ${comment.author}:`, indented(comment)]),
        ...leftOutLine(evidence.commentsLeftOut.newer, "newer comments are not shown here: read them on the issue's page before you decide anything."),
    ].join("\n");
