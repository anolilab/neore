import type { ReturnOf } from "@lunora/react";
import { stripHiddenText } from "@neore/ai/utils";
import type { api } from "@neore/backend/api";
import type { Discussion, ReviewThread } from "@neore/backend/source-control/types";

/** What the findings store holds for one pull request: Neore's own findings, the threads the person dismissed here, and the last reading. */
export type Store = NonNullable<ReturnOf<typeof api.source_control.findings_functions.getFindings>>;
export type StoreFinding = Store["findings"][number];
export type Reading = NonNullable<Store["reading"]>;
export type DismissReason = "accepted" | "later" | "not_a_problem";

export type Severity = "minor" | "must_fix" | "should_fix";

/** Where a finding, a thread or a discussion stands. What each says about how that is known is worded by the page. */
export type FindingStanding =
    | { kind: "dismissed"; note: string; reason: DismissReason }
    | { kind: "fixed"; sha: string | null }
    | { kind: "left" }
    | { kind: "open" }
    /** A reason for a dismissal was posted on a thread that is still open. */
    | { kind: "posted"; note: string; reason: DismissReason }
    /** A finding of Neore's that went to the host with the person's review: the host's thread stands for it now. */
    | { kind: "sent" }
    | { kind: "resolved" };

export interface Place {
    line: number | null;
    path: string | null;
    side: "new" | "old" | null;
    startLine: number | null;
}

export type Author = { kind: "neore" } | { isBot: boolean; kind: "person"; login: string };

export interface Row {
    arrival: "late" | "new" | null;
    /** When it came: a finding's first sight, a comment's writing. The newest goes first. */
    arrivedAt: number;
    author: Author;
    discussion?: Discussion;
    finding?: StoreFinding;
    id: string;
    /** A reply with the reason was sent to this thread, and nobody knows whether the host posted it. */
    isReplyUnsure?: true;
    key: string;
    kind: "discussion" | "finding" | "thread";
    /** The commit an open finding of Neore's was last read at, when that is not the reading's head. */
    notReadSince: string | null;
    place: Place;
    /** `null` for a comment of a person or a bot: no severity is made up for them. */
    severity: Severity | null;
    standing: FindingStanding;
    thread?: ReviewThread;
    title: string;
}

export interface Shelves {
    dismissed: Row[];
    /** Open findings of Neore's in code that changed between the last two readings. */
    newSinceLastPush: number;
    open: Row[];
    settled: Row[];
    /** Findings of Neore's that the last reading settled on its own head, after an earlier one. */
    sinceLastPush: number;
}

const TITLE_MAX = 100;
const RANK: Record<Severity, number> = { minor: 2, must_fix: 0, should_fix: 1 };
const RANK_OF_COMMENT = 3;

const cut = (line: string): string => {
    if (line.length <= TITLE_MAX) {
        return line;
    }

    const at = line.lastIndexOf(" ", TITLE_MAX);

    return `${line.slice(0, at > TITLE_MAX / 2 ? at : TITLE_MAX).trimEnd()}…`;
};

const PREFIX = /^\s{0,3}(?:#{1,6}|[>*+-]|\d+[.)])\s+/u;

const trimUnderscores = (word: string): string => {
    let start = 0;
    let end = word.length;

    while (start < end && word[start] === "_") {
        start += 1;
    }

    while (end > start && word[end - 1] === "_") {
        end -= 1;
    }

    return word.slice(start, end);
};

/** The lines of a markdown text outside its fenced code. */
const proseLines = (text: string): string[] => {
    let fenced = false;

    return text.split("\n").filter((line) => {
        if (line.trimStart().startsWith("```")) {
            fenced = !fenced;

            return false;
        }

        return !fenced;
    });
};

/** The first line of a comment as plain text: markup taken off, cut at about 100 characters; `fallback` when nothing is left. */
export const plainTitle = (markdown: string, fallback: string): string => {
    const { text: visible } = stripHiddenText(markdown);
    const text = visible.replaceAll(/<!--[^>]*-->/gu, " ").replaceAll(/<[^<>]+>/gu, " ");

    for (const raw of proseLines(text)) {
        let line = raw;

        while (PREFIX.test(line)) {
            line = line.replace(PREFIX, "");
        }

        line = line
            .replaceAll(/!?\[([^[\]]*)\]\([^()\s]*\)/gu, "$1")
            .replaceAll(/[*~`]+/gu, "")
            .split(" ")
            .map((word) => trimUnderscores(word))
            .join(" ")
            .replaceAll(/\s+/gu, " ")
            .trim();

        if (line !== "") {
            return cut(line);
        }
    }

    return fallback;
};

export interface FindingsInput {
    discussions: ReadonlyArray<Discussion>;
    /** Shown in place of a title a comment does not give. */
    fallbackTitle: string;
    store: Store | null;
    threads: ReadonlyArray<ReviewThread>;
}

const rankOf = (row: Row): number => (row.severity === null ? RANK_OF_COMMENT : RANK[row.severity]);

const byWorst = (left: Row, right: Row): number =>
    rankOf(left) - rankOf(right) ||
    right.arrivedAt - left.arrivedAt ||
    (left.place.path ?? "").localeCompare(right.place.path ?? "") ||
    (left.place.line ?? 0) - (right.place.line ?? 0);

const byNewest = (left: Row, right: Row): number =>
    right.arrivedAt - left.arrivedAt || (left.place.path ?? "").localeCompare(right.place.path ?? "") || (left.place.line ?? 0) - (right.place.line ?? 0);

const authorOf = (comment: { authorLogin: string; isBot?: true } | undefined): Author =>
    comment === undefined ? { isBot: false, kind: "person", login: "" } : { isBot: comment.isBot === true, kind: "person", login: comment.authorLogin };

const findingRow = (finding: StoreFinding, reading: Reading | null): Row => {
    const isCurrent = reading !== null && finding.firstSeenSha === reading.headSha;
    let standing: FindingStanding = { kind: "open" };

    switch (finding.state) {
        case "dismissed": {
            standing = { kind: "dismissed", note: finding.dismissal?.note ?? "", reason: finding.dismissal?.reason ?? "not_a_problem" };

            break;
        }
        case "fixed": {
            standing = { kind: "fixed", sha: finding.settledSha ?? null };

            break;
        }
        case "left": {
            standing = { kind: "left" };

            break;
        }
        case "posted": {
            standing = { kind: "sent" };

            break;
        }
        default: {
            break;
        }
    }

    return {
        arrival: isCurrent && finding.arrival !== "first" ? finding.arrival : null,
        arrivedAt: finding.firstSeenAt,
        author: { kind: "neore" },
        finding,
        id: finding.id,
        key: `finding:${finding.id}`,
        kind: "finding",
        notReadSince: finding.state === "open" && reading !== null && finding.lastReadSha !== reading.headSha ? finding.lastReadSha : null,
        place: { line: finding.line, path: finding.path, side: finding.side, startLine: finding.startLine },
        severity: finding.severity,
        standing,
        title: finding.title,
    };
};

const standingOfHost = (resolved: boolean, recorded: Store["threads"][number] | undefined): FindingStanding => {
    // Until the reply is known to be posted, the thread is as the host has it.
    if (recorded !== undefined && recorded.isReplyUnsure !== true) {
        return resolved
            ? { kind: "dismissed", note: recorded.note, reason: recorded.reason }
            : { kind: "posted", note: recorded.note, reason: recorded.reason };
    }

    return resolved ? { kind: "resolved" } : { kind: "open" };
};

/** Joins the store, the host's review threads and its resolvable discussions into the three shelves. */
export const shelvesOf = ({ discussions, fallbackTitle, store, threads }: FindingsInput): Shelves => {
    const reading = store?.reading ?? null;
    const recorded = new Map((store?.threads ?? []).map((entry) => [entry.threadId, entry] as const));
    const rows: Row[] = Array.from(store?.findings ?? [], (finding) => findingRow(finding, reading));

    for (const thread of threads) {
        const [first] = thread.comments;

        rows.push({
            arrival: null,
            arrivedAt: first?.createdAt ?? 0,
            author: authorOf(first),
            id: thread.id,
            ...(recorded.get(thread.id)?.isReplyUnsure === true && { isReplyUnsure: true }),
            key: `thread:${thread.id}`,
            kind: "thread",
            notReadSince: null,
            place: { line: thread.line, path: thread.path, side: thread.side, startLine: thread.startLine },
            severity: null,
            standing: standingOfHost(thread.isResolved, recorded.get(thread.id)),
            thread,
            title: first === undefined ? fallbackTitle : plainTitle(first.body, fallbackTitle),
        });
    }

    for (const discussion of discussions) {
        if (!discussion.isResolvable) {
            continue;
        }

        const [first] = discussion.comments;

        rows.push({
            arrival: null,
            arrivedAt: first?.createdAt ?? 0,
            author: authorOf(first),
            discussion,
            id: discussion.id,
            ...(recorded.get(discussion.id)?.isReplyUnsure === true && { isReplyUnsure: true }),
            key: `discussion:${discussion.id}`,
            kind: "discussion",
            notReadSince: null,
            place: { line: null, path: null, side: null, startLine: null },
            severity: null,
            standing: standingOfHost(discussion.isResolved, recorded.get(discussion.id)),
            title: first === undefined ? fallbackTitle : plainTitle(first.body, fallbackTitle),
        });
    }

    const open = rows.filter((row) => row.standing.kind === "open" || row.standing.kind === "posted").toSorted(byWorst);
    const settled = rows.filter((row) => ["fixed", "left", "resolved", "sent"].includes(row.standing.kind)).toSorted(byNewest);
    const dismissed = rows.filter((row) => row.standing.kind === "dismissed").toSorted(byNewest);
    const settledOnHead = (store?.findings ?? []).filter(
        (finding) => finding.settledSha === reading?.headSha && (finding.state === "fixed" || finding.state === "left"),
    );
    const followsPush = reading !== null && reading.previousHeadSha !== null && reading.previousHeadSha !== reading.headSha;

    return {
        dismissed,
        newSinceLastPush: followsPush ? open.filter((row) => row.arrival === "new").length : 0,
        open,
        settled,
        sinceLastPush: followsPush ? settledOnHead.length : 0,
    };
};

/** A source of the findings: the store, the review threads, the comments on the whole change. `off` where the host has none. */
export type SourceState = "failed" | "loading" | "off" | "partial" | "ready";

export interface Sources {
    discussions: SourceState;
    store: SourceState;
    threads: SourceState;
}

export type SourceName = keyof Sources;

export interface OpenCount {
    count: number;
    mustFix: number;
    /** `at_least`: some source is cut or failed, so there may be more. `unknown`: nothing is said, not even a least. */
    state: "at_least" | "known" | "loading" | "unknown";
}

const mustFixIn = (shelves: Shelves): number => shelves.open.filter((row) => row.severity === "must_fix").length;

/** How many are open, as far as it is known. One function for the tab's label, the shelf's header and the card's row. */
export const openCountOf = (shelves: Shelves, sources: Sources): OpenCount => {
    const states = new Set(Object.values(sources).filter((state) => state !== "off"));

    if (states.has("loading")) {
        return { count: 0, mustFix: 0, state: "loading" };
    }

    const count = shelves.open.length;

    if (states.has("failed") || states.has("partial")) {
        return count > 0 ? { count, mustFix: mustFixIn(shelves), state: "at_least" } : { count: 0, mustFix: 0, state: "unknown" };
    }

    return { count, mustFix: mustFixIn(shelves), state: "known" };
};

/** The sources that could not be read in full, by name, for a sentence that says which. */
export const incompleteSources = (sources: Sources): SourceName[] =>
    (Object.keys(sources) as SourceName[]).filter((name) => sources[name] === "failed" || sources[name] === "partial");

export type UnreadState = Reading["unread"][number]["state"];

/** What the last reading covered, as kinds and numbers; the page words it. */
export type Coverage =
    | { kind: "none" }
    | { kind: "computer"; newer: boolean; sha: string }
    | {
          /** Files the host lists that are not among the read ones, in the list; `hidden` of them are not in `files` (the list was cut). */
          files: ReadonlyArray<{ path: string; state: UnreadState }>;
          hidden: number;
          kind: "counted";
          newer: boolean;
          /** Files of the change the host would not list. */
          notListed: number;
          notRead: number;
          read: number;
          sha: string;
          total: number;
      };

export const coverageOf = (reading: Reading | null, headSha: string): Coverage => {
    if (reading === null) {
        return { kind: "none" };
    }

    const newer = reading.headSha !== headSha;

    if (reading.readCount === null) {
        return { kind: "computer", newer, sha: reading.headSha };
    }

    const listedUnread = reading.unreadCount ?? reading.unread.length;

    return {
        files: reading.unread,
        hidden: Math.max(0, listedUnread - reading.unread.length),
        kind: "counted",
        newer,
        notListed: reading.leftOut,
        notRead: Math.max(0, reading.total - reading.readCount),
        read: reading.readCount,
        sha: reading.headSha,
        total: reading.total,
    };
};

/** The open ones that have a place, as the guide draws them in the step that shows their line. Comments of people carry no severity. */
export const guideFindingsOf = (
    shelves: Shelves,
): ReadonlyArray<{ id: string; line: number; path: string; severity: Severity | null; side: "new" | "old"; startLine: number | null; title: string }> =>
    shelves.open.flatMap((row) => {
        const { line, path, side, startLine } = row.place;

        return row.kind === "discussion" || line === null || path === null || side === null
            ? []
            : [{ id: row.key, line, path, severity: row.severity, side, startLine, title: row.title }];
    });

/** What the host lets the person do to a thread or a comment, from its capabilities. */
export interface HostMoves {
    replies: boolean;
    resolve: boolean;
}

/** The comment a reply or a dismissal addresses: the first of a thread or a discussion. */
export const topCommentOf = (row: Row): { id: string } | undefined => (row.thread ?? row.discussion)?.comments[0];

/** Whether a reply can be written to this row: threads and comments on the whole change only. */
export const canReplyTo = (row: Row, host: HostMoves): boolean => {
    if (row.kind === "finding" || topCommentOf(row) === undefined || !host.replies) {
        return false;
    }

    return row.discussion === undefined ? true : row.discussion.canReply;
};

/** Whether this row can be dismissed here: a finding of Neore's always; a thread only where the host takes the reply and the resolve. */
export const canDismiss = (row: Row, host: HostMoves): boolean => {
    if (row.standing.kind !== "open") {
        return false;
    }

    if (row.kind === "finding") {
        return true;
    }

    const allowed = row.thread === undefined ? row.discussion?.canResolve === true : row.thread.canResolve;

    return host.replies && host.resolve && allowed && canReplyTo(row, host);
};

/** Whether the host lets the person close a thread whose reason is already posted, or open one again. */
export const canClose = (row: Row, host: HostMoves): boolean => {
    if (row.kind === "finding" || !host.resolve) {
        return false;
    }

    return (row.thread ?? row.discussion)?.canResolve === true;
};

export const canOpenAgain = (row: Row, host: HostMoves): boolean => {
    if (row.kind === "finding") {
        return true;
    }

    return host.resolve && (row.thread ?? row.discussion)?.canUnresolve === true;
};

/** A paged read as far as the page can tell: what came back, what is still coming. `off` is the caller's to say: a host that has no such read. */
export interface PagedRead {
    data: { pages: ReadonlyArray<{ hasMore?: boolean; status: string }> } | undefined;
    hasNextPage: boolean;
    isError: boolean;
    isPending: boolean;
}

export const stateOfPaged = (query: PagedRead): SourceState => {
    const pages = query.data?.pages ?? [];
    const read = pages.filter((page) => page.status === "ok").length;

    if (query.isError || (pages.length > 0 && read < pages.length)) {
        return read === 0 ? "failed" : "partial";
    }

    if (query.isPending || query.hasNextPage) {
        return "loading";
    }

    return "ready";
};

/** What the person just did to a finding, shown until the server says the same. */
export type Overlay = Record<string, { at: number; note: string; reason: DismissReason; to: "dismissed" } | { at: number; to: "open" }>;

/** How long what the person just did is shown before the server's own answer, when that never says the same. */
export const OVERLAY_MS = 5000;

/** The store with the person's own steps laid over it. The same object when there are none. */
export const applyOverlay = (data: Store | null, overlay: Overlay): Store | null => {
    if (data === null || Object.keys(overlay).length === 0) {
        return data;
    }

    return {
        ...data,
        findings: data.findings.map((finding) => {
            const change = overlay[finding.id];

            if (change === undefined) {
                return finding;
            }

            if (change.to === "open") {
                const reopened = { ...finding, state: "open" as const };

                delete reopened.dismissal;

                return reopened;
            }

            return { ...finding, dismissal: { at: change.at, note: change.note, reason: change.reason }, state: "dismissed" as const };
        }),
    };
};

/** The ids of the steps the server has caught up with, or that have been shown long enough. */
export const settledOverlayIds = (overlay: Overlay, findings: ReadonlyArray<Pick<StoreFinding, "id" | "state">> | undefined, now: number): string[] =>
    Object.entries(overlay)
        .filter(([id, change]) => findings?.find((finding) => finding.id === id)?.state === change.to || now - change.at >= OVERLAY_MS)
        .map(([id]) => id);
