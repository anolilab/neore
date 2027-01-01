import type { HostCapabilityKey } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { InboxSection, PullRequestSummary, QueueFact } from "@neore/backend/source-control/types";
import { INBOX_SECTIONS } from "@neore/backend/source-control/types";

import type { HostInfo } from "../components/host-info";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const SECTION_CAPABILITY: Record<InboxSection, HostCapabilityKey> = {
    drafts: "inbox.drafts",
    mine: "inbox.mine",
    needsMyReview: "inbox.needsMyReview",
    readyToMerge: "inbox.readyToMerge",
};

/** The sections this host can list, in display order. */
export const availableSections = (host: Pick<HostInfo, "capabilities">): InboxSection[] =>
    INBOX_SECTIONS.filter((section) => isHostCapabilityAvailable(host.capabilities, SECTION_CAPABILITY[section]));

/** The two sections the host can tell more about (`inbox.reasons`). */
export const FACT_SECTIONS = ["needsMyReview", "mine"] as const;

/** A pull request's place in the lists, the same whatever the case of its repository. */
export const keyOf = (repo: string, number: number): string => `${repo.toLowerCase()}#${String(number)}`;

/** The start of the person's next day, local time: where "until tomorrow" ends. */
export const startOfNextDay = (now: number): number => {
    const date = new Date(now);

    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
};

/** How long, in the largest whole unit: under an hour is `0 hours`. */
export const ageOf = (ms: number): { count: number; unit: "days" | "hours" } =>
    ms >= DAY_MS ? { count: Math.floor(ms / DAY_MS), unit: "days" } : { count: Math.floor(Math.max(ms, 0) / HOUR_MS), unit: "hours" };

export type ReasonKind =
    | "approvedClear"
    | "approvedUnknown"
    | "asked"
    | "changesAsked"
    | "clear"
    | "conflicts"
    | "draft"
    | "failing"
    | "newCommits"
    | "ownOpen"
    | "waited";

/** Why a pull request stands where it does. `ms` is how long: since the person was asked (`waited`), since it was opened (`asked`, `ownOpen`). */
export interface Reason {
    kind: ReasonKind;
    ms?: number;
}

/** `unknown`: theirs, and what they wait for is not known (the host gave no facts, or none for this one). */
export type QueueGroup = "approved" | "movable" | "review" | "unknown" | "wait";

export interface QueueEntry {
    authorLogin: string;
    createdAt: number;
    draft: boolean;
    /** From the host's facts only; `null` when they are not known. */
    files: number | null;
    group: QueueGroup;
    key: string;
    number: number;
    reason: Reason;
    repository: string;
    title: string;
    url: string;
}

/** What is needed to name a pull request and put it back. */
export type PullRef = Pick<QueueEntry, "key" | "number" | "repository" | "title">;

/** What the sentence under the first card says: which rule put it first. `kept`: it was first when the list opened, and stays. */
export type WhyFirst = "approved" | "clear" | "kept" | "movable" | "openLongest" | "waitedLongest";

export interface Queue {
    /** The ones to go through, first one first. */
    queue: QueueEntry[];
    /** Put back until the end of a skip. */
    skipped: QueueEntry[];
    /** Their own, of which it is not known what they wait for. Never counted as waiting for others. */
    unknown: QueueEntry[];
    /** The rest, which is known to wait for others (and drafts). */
    wait: QueueEntry[];
    why: WhyFirst | null;
}

export interface SkipRow {
    number: number;
    repository: string;
    until: number;
}

export type Sections = Partial<Record<InboxSection, ReadonlyArray<PullRequestSummary>>>;

const MOVABLE_RANK: Partial<Record<ReasonKind, number>> = { changesAsked: 1, conflicts: 2, failing: 0 };

/** The first section a pull request was listed in wins; a request in two lists stands once. */
const ORDER: ReadonlyArray<InboxSection> = ["needsMyReview", "mine", "readyToMerge", "drafts"];

const BLOCKED_STATES = new Set<QueueFact["mergeState"]>(["behind", "blocked", "unstable"]);

interface Classified {
    askedAt: number | null;
    entry: QueueEntry;
}

const classify = (item: PullRequestSummary, section: InboxSection, inReady: boolean, fact: QueueFact | undefined, now: number): Classified => {
    const base = {
        authorLogin: item.authorLogin,
        createdAt: item.createdAt,
        draft: item.draft,
        files: fact?.changedFiles ?? null,
        key: keyOf(item.repository, item.number),
        number: item.number,
        repository: item.repository,
        title: item.title,
        url: item.url,
    };
    const askedAt = fact?.askedAt ?? null;
    const open = { kind: "ownOpen", ms: now - item.createdAt } as const;
    const of = (group: QueueGroup, reason: Reason): Classified => {
        return { askedAt, entry: { ...base, group, reason } };
    };

    if (item.draft) {
        return of("wait", { kind: "draft" });
    }

    if (section === "needsMyReview") {
        if (fact?.ownVerdict?.state === "changes_requested" && !fact.ownVerdict.isForHead) {
            return of("review", { kind: "newCommits" });
        }

        return of("review", askedAt === null ? { kind: "asked", ms: now - item.createdAt } : { kind: "waited", ms: now - askedAt });
    }

    if (fact === undefined) {
        return inReady ? of("approved", { kind: "approvedUnknown" }) : of("unknown", open);
    }

    if (fact.checks === "failing") {
        return of("movable", { kind: "failing" });
    }

    if (fact.decision === "changes_requested") {
        return of("movable", { kind: "changesAsked" });
    }

    if (fact.mergeState === "conflicting") {
        return of("movable", { kind: "conflicts" });
    }

    const clear = fact.mergeState === "clean" && (fact.checks === "passing" || fact.checks === "none");

    // A repository that asks for no review has no decision to give, and its pull request can merge all the same.
    if (fact.decision === null && clear) {
        return of("approved", { kind: "clear" });
    }

    if (fact.decision === "approved") {
        if (fact.checks === "pending" || BLOCKED_STATES.has(fact.mergeState)) {
            return of("wait", open);
        }

        return of("approved", { kind: clear ? "approvedClear" : "approvedUnknown" });
    }

    return of("wait", open);
};

const byCreated = (a: QueueEntry, b: QueueEntry): number => a.createdAt - b.createdAt || a.key.localeCompare(b.key);

const WHY: Record<"approved" | "movable" | "review", WhyFirst> = { approved: "approved", movable: "movable", review: "waitedLongest" };

/** Every pull request of the sections once, in the order of the sections, each with its group and reason. */
const classifyAll = (sections: Sections, facts: ReadonlyArray<QueueFact>, now: number): Classified[] => {
    const factOf = new Map(facts.map((fact) => [keyOf(fact.repository, fact.number), fact]));
    const ready = new Set((sections.readyToMerge ?? []).map((item) => keyOf(item.repository, item.number)));
    const seen = new Set<string>();
    const all: Classified[] = [];

    for (const section of ORDER) {
        const listed = sections[section] ?? [];

        for (const item of listed) {
            const key = keyOf(item.repository, item.number);

            if (!seen.has(key)) {
                seen.add(key);
                all.push(classify(item, section, ready.has(key), factOf.get(key), now));
            }
        }
    }

    return all;
};

/**
 * The queue from the lists, the facts, the skips and the clock. Order: what waits for the person first, the longest first; then their own
 * that they can move (failing checks, changes asked for, conflicts); then their own that can merge, those known to have nothing in the way first;
 * the rest waits for others. A pull request of theirs without facts is never guessed at: it stands apart as `unknown`, not among those that wait for others.
 * `pinned` is the one shown first when the list opened: it stays first while it is in the queue.
 */
export const buildQueue = ({
    facts,
    now,
    pinned,
    sections,
    skips,
}: {
    facts?: ReadonlyArray<QueueFact>;
    now: number;
    pinned?: string | null;
    sections: Sections;
    skips: ReadonlyArray<SkipRow>;
}): Queue => {
    const skipped = new Set(skips.filter((skip) => skip.until > now).map((skip) => keyOf(skip.repository, skip.number)));
    const all = classifyAll(sections, facts ?? [], now);

    const active = all.filter(({ entry }) => !skipped.has(entry.key));
    const held = all.filter(({ entry }) => skipped.has(entry.key)).map(({ entry }) => entry);
    const review = active.filter(({ entry }) => entry.group === "review");
    // One rule for the whole group, so the sentence under the first card is true of it: by the time they were asked when every one says it, else by how long they are open.
    const byAsked = review.length > 0 && review.every(({ askedAt }) => askedAt !== null);
    const rank = (a: Classified, b: Classified): number => (byAsked ? (a.askedAt ?? 0) - (b.askedAt ?? 0) : 0) || byCreated(a.entry, b.entry);
    const movable = active.filter(({ entry }) => entry.group === "movable").map(({ entry }) => entry);
    const approved = active.filter(({ entry }) => entry.group === "approved").map(({ entry }) => entry);
    const wait = active.filter(({ entry }) => entry.group === "wait").map(({ entry }) => entry);
    const unknown = active
        .filter(({ entry }) => entry.group === "unknown")
        .map(({ entry }) => entry)
        .toSorted(byCreated);
    const ordered = [
        ...review.toSorted(rank).map(({ entry }) => entry),
        ...movable.toSorted((a, b) => (MOVABLE_RANK[a.reason.kind] ?? 0) - (MOVABLE_RANK[b.reason.kind] ?? 0) || byCreated(a, b)),
        ...approved.toSorted((a, b) => Number(a.reason.kind === "approvedUnknown") - Number(b.reason.kind === "approvedUnknown") || byCreated(a, b)),
    ];
    const first = ordered[0];
    const rest = wait.toSorted((a, b) => Number(a.draft) - Number(b.draft) || byCreated(a, b));

    if (first === undefined) {
        return { queue: [], skipped: held, unknown, wait: rest, why: null };
    }

    const kept = pinned === null || pinned === undefined ? undefined : ordered.find((entry) => entry.key === pinned);

    if (kept !== undefined && kept !== first) {
        return { queue: [kept, ...ordered.filter((entry) => entry !== kept)], skipped: held, unknown, wait: rest, why: "kept" };
    }

    const whyOf = (): WhyFirst => {
        if (first.group === "review" && !byAsked) {
            return "openLongest";
        }

        return first.reason.kind === "clear" ? "clear" : WHY[first.group as keyof typeof WHY];
    };

    return { queue: ordered, skipped: held, unknown, wait: rest, why: whyOf() };
};
