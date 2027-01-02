import type { Standing } from "./readiness";

/** The questions a pull request is asked before it merges. `page` is the page itself: a refresh the host refused, or a base it does not name. */
export type RowKind = "base" | "checks" | "findings" | "page" | "reviews";

/** Who has to move for a row to clear: the author, the checks (still running), or reviewers. */
export type Owner = "author" | "checks" | "reviewers";

export interface TurnRow {
    kind: RowKind;
    owner: Owner;
    standing: Standing;
}

export type Headline =
    | { kind: "changes_asked" }
    | { kind: "clear" }
    | { kind: "draft" }
    | { count: number; kind: "in_the_way" }
    | { kind: "loading" }
    | { kind: "unknown"; parts: RowKind[] }
    | { kind: "waiting"; on: ReadonlyArray<"checks" | "host">; /** Nobody approved, and the host's rules may be waiting for that. */ unapproved: boolean }
    | { count: number; kind: "worth_a_look" }
    | { asked: boolean; kind: "your_review"; verdict: "earlier_approval" | "earlier_changes_requested" | "none" | "unknown" };

/** The one thing to do next. Kinds only: the card words them. */
export type Action =
    | { kind: "ask_review" }
    | { kind: "fix_checks" }
    | { kind: "finish_review" }
    | { kind: "guide_step"; step: number }
    | { kind: "merge" }
    | { kind: "merge_when_ready" }
    | { kind: "open_checks" }
    | { kind: "open_findings" }
    | { kind: "open_review" }
    | { kind: "read_again" }
    | { kind: "read_files" }
    | { kind: "resolve_conflicts" };

export interface Turn {
    action: Action | null;
    fine: RowKind[];
    headline: Headline;
    /** Said without holding the merge (no checks ran, no review yet). */
    notes: RowKind[];
    /** Things in the way that are not the reader's own row (for a reviewer): how many, and whether all are the author's. */
    others: { allAuthor: boolean; count: number } | null;
    /** A second, quiet button beside the action. */
    quiet: "finish_review" | null;
    /** What is in the way or not known, in the order the card shows them. */
    rows: TurnRow[];
}

export interface TurnInput {
    base: Standing;
    can: { agent: boolean; askForReview: boolean; merge: boolean };
    /** `undefined` where the host offers no checks. */
    checks: Standing | undefined;
    draft: boolean;

    /**
     * What is open among Neore's findings and the threads and comments people and bots left: the one row that counts them. `undefined` where the
     * host offers neither. `state` says how far the count can be trusted; `readInFull` is false when Neore has not read this commit, or not
     * every file of it that matters: no finding of its own is known to be absent then.
     */
    findings: { count: number; mustFix: number; readInFull: boolean; state: "at_least" | "known" | "loading" | "unknown" } | undefined;
    /** The guide for the head on screen: how many steps the person has read, and the first one left (`null` when none is). */
    guide: { next: number | null; read: number; steps: number } | null;
    /** The host's own rules hold the merge, whatever the rows found. */
    hostHolds: boolean;

    /**
     * `hasReviewers`: the host names somebody who was asked for a review. `verdict`: what the person's own latest review says of this version
     * (`null` when the host did not say who they are).
     */
    person: {
        approved: boolean;
        asked: boolean;
        hasReviewers: boolean;
        role: "author" | "other" | "unknown";
        verdict: "approved" | "changes_requested" | "earlier_approval" | "earlier_changes_requested" | "none" | "unknown" | null;
    };
    review: { draftHasComments: boolean };
    /** `undefined` where the host offers no review read. */
    reviews: { approvals: number; changesRequested: number; standing: Standing } | undefined;
    /** The page may be behind the host's: the rows may answer for another state. */
    unconfirmed: boolean;
}

const IN_QUESTION: ReadonlySet<Standing> = new Set(["attention", "blocked", "loading", "unread", "waiting"]);

/** The order in which a row supplies the next action. */
const PRECEDENCE: ReadonlyArray<RowKind> = ["checks", "base", "findings", "reviews", "page"];

const rowOf = (input: TurnInput, kind: RowKind): TurnRow | undefined => {
    switch (kind) {
        case "base": {
            return { kind, owner: "author", standing: input.base };
        }
        case "checks": {
            if (input.checks === undefined) {
                return undefined;
            }

            return { kind, owner: input.checks === "waiting" ? "checks" : "author", standing: input.checks };
        }
        case "findings": {
            if (input.findings === undefined) {
                return undefined;
            }

            const { count, mustFix, readInFull, state } = input.findings;

            let standing: Standing = "attention";

            if (state === "loading") {
                standing = "loading";
            } else if (mustFix > 0) {
                standing = "blocked";
            } else if (state !== "known") {
                // A list that failed or was cut can hold anything: how many others are open does not make it known.
                standing = "unread";
            } else if (count === 0) {
                // Nothing open among what was read; that Neore has not read all of this commit is said, and holds nothing.
                standing = readInFull ? "ready" : "note";
            }

            return { kind, owner: "author", standing };
        }
        case "page": {
            return input.unconfirmed ? { kind, owner: "author", standing: "unread" } : undefined;
        }
        case "reviews": {
            if (input.reviews === undefined) {
                return undefined;
            }

            const { changesRequested, standing } = input.reviews;

            return { kind, owner: changesRequested > 0 ? "author" : "reviewers", standing };
        }
        default: {
            return undefined;
        }
    }
};

/**
 * A row the reader counts among "things in the way": what holds the merge. A row that only asks for a look (`attention`) does not; running
 * checks wait on their own; a branch the host says must be updated is the author's.
 */
const isInTheWay = (row: TurnRow): boolean => row.standing === "blocked" || (row.standing === "waiting" && row.owner === "author");

const actionFor = (row: TurnRow, input: TurnInput): Action | null => {
    const fixes = input.can.agent;

    switch (row.kind) {
        case "base": {
            return row.standing === "blocked" && fixes ? { kind: "resolve_conflicts" } : null;
        }
        case "checks": {
            if (row.standing !== "blocked") {
                return null;
            }

            return fixes && input.person.role === "author" ? { kind: "fix_checks" } : { kind: "open_checks" };
        }
        case "findings": {
            return { kind: "open_findings" };
        }
        case "reviews": {
            return row.standing === "blocked" ? { kind: "open_review" } : null;
        }
        default: {
            return null;
        }
    }
};

const reviewerAction = (input: TurnInput): Action => {
    if (input.review.draftHasComments) {
        return { kind: "finish_review" };
    }

    const { guide } = input;

    if (guide === null) {
        return { kind: "read_files" };
    }

    return guide.next === null ? { kind: "finish_review" } : { kind: "guide_step", step: guide.next };
};

/**
 * Whose turn it is on an open pull request, and the one thing to do next. Built on the standings of `readiness.ts`; it returns kinds and
 * numbers, and the card words them. What could not be read is never "clear": a row that is not known holds the headline back.
 */
export const turnOf = (input: TurnInput): Turn => {
    const rows = (["checks", "findings", "reviews", "base", "page"] as const).flatMap((kind) => rowOf(input, kind) ?? []);
    const inQuestion = rows.filter((row) => IN_QUESTION.has(row.standing));
    const problems = rows.filter((row) => isInTheWay(row));
    const unread = rows.filter((row) => row.standing === "unread");
    const { person } = input;
    const ownTurn = person.role === "other" && !person.approved;
    const finished: Turn = { action: null, fine: [], headline: { kind: "clear" }, notes: [], others: null, quiet: null, rows: [] };
    const fine = rows.filter((row) => row.standing === "ready").map((row) => row.kind);
    // A note on the reviews row repeats what a reviewer is told already.
    const notes = rows.filter((row) => row.standing === "note" && !(ownTurn && row.kind === "reviews")).map((row) => row.kind);
    const shown = { fine, notes, rows: inQuestion };

    if (input.draft) {
        return { ...finished, ...shown, headline: { kind: "draft" } };
    }

    if (rows.some((row) => row.standing === "loading")) {
        return { ...finished, fine: [], headline: { kind: "loading" }, notes: [], rows: [] };
    }

    if (ownTurn) {
        const others = problems.filter((row) => row.kind !== "reviews");
        const otherThings = others.length > 0 ? { allAuthor: others.every((row) => row.owner === "author"), count: others.length } : null;

        // After asking for changes it is the author's turn: the reader has something left to do only when a review is half written.
        if (person.verdict === "changes_requested") {
            return {
                ...finished,
                ...shown,
                action: input.review.draftHasComments ? { kind: "finish_review" } : null,
                headline: { kind: "changes_asked" },
                others: otherThings,
            };
        }

        const action = reviewerAction(input);
        const verdict = person.verdict === null || person.verdict === "approved" ? "none" : person.verdict;

        return {
            ...finished,
            ...shown,
            action,
            headline: { asked: person.asked, kind: "your_review", verdict },
            others: otherThings,
            quiet: action.kind === "finish_review" ? null : "finish_review",
        };
    }

    if (problems.length > 0) {
        // The next action comes from what is in the way, never from a row that is fine.
        const action = PRECEDENCE.flatMap((kind) => problems.find((row) => row.kind === kind) ?? [])
            .map((row) => actionFor(row, input))
            .find((candidate) => candidate !== null);

        return {
            ...finished,
            ...shown,
            action: action ?? null,
            headline: { count: problems.length, kind: "in_the_way" },
        };
    }

    if (unread.length > 0) {
        return { ...finished, ...shown, action: { kind: "read_again" }, headline: { kind: "unknown", parts: unread.map((row) => row.kind) } };
    }

    const waiting = rows.some((row) => row.standing === "waiting" && row.owner === "checks");

    if (waiting || input.hostHolds) {
        const on: ("checks" | "host")[] = [];

        if (waiting) {
            on.push("checks");
        }

        if (input.hostHolds) {
            on.push("host");
        }

        // The host holds it for a reason it does not name: that nobody has approved is said beside it, and is not taken for the reason.
        // An approval of an earlier commit is somebody's approval: there the reviews row speaks, not this.
        const unapproved = input.hostHolds && input.reviews?.standing === "note";
        const asks = unapproved && person.role === "author" && !person.hasReviewers && input.can.askForReview;

        return { ...finished, ...shown, action: { kind: asks ? "ask_review" : "merge_when_ready" }, headline: { kind: "waiting", on, unapproved } };
    }

    const looks = rows.filter((row) => row.standing === "attention");

    // What is worth a look does not hold the merge: it stays the next action when the host lets it merge.
    if (looks.length > 0) {
        return { ...finished, ...shown, action: input.can.merge ? { kind: "merge" } : null, headline: { count: looks.length, kind: "worth_a_look" } };
    }

    return { ...finished, fine, headline: { kind: "clear" }, notes, action: input.can.merge ? { kind: "merge" } : null };
};
