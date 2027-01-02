import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";

import { ago, DAY, HOUR, MINUTE } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora, lunoraError, lunoraPending, onStoryReset } from "../lunora";
import { HEAD_SHA, REVIEW_HOST, THREADS } from "./develop-review";

type Answer = NonNullable<ReturnOf<typeof api.source_control.findings_functions.getFindings>>;
export type FindingFixture = Answer["findings"][number];
export type ReadingFixture = NonNullable<Answer["reading"]>;
type Threads = Extract<ReturnOf<typeof api.source_control.review_functions.getReviewThreads>, { status: "ok" }>["threads"];
type Discussions = Extract<ReturnOf<typeof api.source_control.conversation_functions.getDiscussions>, { status: "ok" }>["discussions"];

/** The head before the last push, and the one the reading is of. */
export const EARLIER_SHA = "3e1d2b0f5a6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e";

const supported = { degradation: "none", supported: true } as const;

/** The host of the review stories, and its comments on the whole change can be settled. */
const HOST_WITH_SETTLING = {
    ...REVIEW_HOST,
    capabilities: {
        ...REVIEW_HOST.capabilities,
        groups: { ...REVIEW_HOST.capabilities.groups, review: { ...REVIEW_HOST.capabilities.groups.review, resolveDiscussions: supported } },
    },
};

export const finding = (id: string, more: Partial<FindingFixture> = {}): FindingFixture => {
    return {
        arrival: "first",
        body: "",
        firstSeenAt: ago(3 * HOUR),
        firstSeenSha: EARLIER_SHA,
        id,
        inReview: false,
        lastReadSha: HEAD_SHA,
        line: 15,
        path: "src/lib/thread-titles.ts",
        severity: "should_fix",
        side: "new",
        startLine: null,
        state: "open",
        title: `Finding ${id}`,
        ...more,
    };
};

export const READING: ReadingFixture = {
    at: ago(20 * MINUTE),
    headSha: HEAD_SHA,
    leftOut: 0,
    previousHeadSha: EARLIER_SHA,
    readCount: 3,
    source: "cloud",
    total: 5,
    unread: [
        { path: "src/components/sidebar/thread-row.tsx", state: "no_diff" },
        { path: "public/sidebar-empty.png", state: "no_diff" },
    ],
};

/** What a normal reading found: one that must be fixed and is new, one seen only now, a minor one, one fixed by the last push, one dismissed. */
export const NORMAL_FINDINGS: FindingFixture[] = [
    finding("f-1", {
        arrival: "new",
        body: "A title for a signed-out owner is cached under `undefined:`, so the next signed-out reader gets the first one's title.",
        firstSeenAt: ago(20 * MINUTE),
        firstSeenSha: HEAD_SHA,
        line: 15,
        severity: "must_fix",
        title: "A signed-out owner shares one cache entry",
    }),
    finding("f-2", {
        arrival: "late",
        body: "The map is cleared on sign-out only in one of the two sign-out paths.",
        firstSeenAt: ago(20 * MINUTE),
        firstSeenSha: HEAD_SHA,
        line: 16,
        severity: "should_fix",
        title: "The cache outlives the second sign-out path",
    }),
    finding("f-3", {
        body: "The key is built in two places.",
        line: 6,
        path: "src/hooks/use-thread-list.ts",
        severity: "minor",
        title: "Build the key in one helper",
    }),
    finding("f-4", { firstSeenAt: ago(DAY), settledSha: HEAD_SHA, state: "fixed", title: "The first title is read twice" }),
    finding("f-5", {
        dismissal: { at: ago(2 * HOUR), note: "Tracked in the cache plan.", reason: "later" },
        firstSeenAt: ago(DAY),
        state: "dismissed",
        title: "Cap the cache size",
    }),
];

/** A bot's comment on the whole change that nobody has settled. */
export const BOT_DISCUSSION: Discussions[number] = {
    canReply: true,
    canResolve: true,
    canUnresolve: true,
    comments: [
        {
            authorLogin: "size-bot",
            body: "**Bundle size** grew by 2.4 kB.\n\nThe largest part is `thread-titles.ts`.",
            createdAt: ago(5 * HOUR),
            id: "bot-1",
            isBot: true,
        },
    ],
    id: "discussion-bot-1",
    isResolvable: true,
    isResolved: false,
};

/** A finding that reads in German and is long. */
export const GERMAN_FINDINGS: FindingFixture[] = [
    finding("g-1", {
        arrival: "new",
        body: "Ein abgemeldeter Besitzer teilt sich einen einzigen Zwischenspeichereintrag mit allen anderen abgemeldeten Besitzern der Seitenleiste.",
        firstSeenSha: HEAD_SHA,
        severity: "must_fix",
        title: "Der Zwischenspeicher für abgemeldete Besitzer verwechselt die Titel der Unterhaltungen verschiedener Personen miteinander",
    }),
    finding("g-2", {
        body: "Die Zeile wird an zwei Stellen gebaut.",
        line: 6,
        path: "src/hooks/use-thread-list.ts",
        severity: "minor",
        title: "Rechtschreibprüfung und Zwischenspeicher teilen sich keinen gemeinsamen Schlüssel",
    }),
];

/** Many, in every severity, spread over two files. */
export const manyFindings = (count: number): FindingFixture[] =>
    Array.from({ length: count }, (_, index) => {
        const severity = (["must_fix", "should_fix", "minor", null] as const)[index % 4] ?? null;

        return finding(`m-${String(index)}`, {
            firstSeenAt: ago((index + 1) * MINUTE),
            line: index % 2 === 0 ? 15 : 6,
            path: index % 2 === 0 ? "src/lib/thread-titles.ts" : "src/hooks/use-thread-list.ts",
            severity,
            title: `Finding number ${String(index + 1)}`,
        });
    });

export interface FindingsStoryOptions {
    /** The answer of the reading, `null` for none yet. */
    reading?: ReadingFixture | null;
    discussions?: Discussions;
    /** Findings the store holds; with none and no reading, the store has no row at all. */
    findings?: FindingFixture[];
    /** The dismissal of a thread posts its reply and then the host refuses to close it. */
    failResolve?: boolean;
    /** The store is never answered. */
    loading?: boolean;
    /** One source cannot be read. */
    failing?: "threads";
    threads?: Threads;
}

/**
 * What the findings tab reads, and what its actions do, with the store's state kept between calls: a dismissal is read back, an undo too.
 * Created once per story, so one story's dismissals are not another's, and started over each time the story is shown.
 */
export const developFindingsFixtures = (options: FindingsStoryOptions = {}): LunoraFixture[] => {
    const reading = options.reading === undefined ? READING : options.reading;
    const initial = () => {
        return {
            findings: [...(options.findings ?? NORMAL_FINDINGS)],
            recorded: [] as { at: number; note: string; reason: "accepted" | "later" | "not_a_problem"; threadId: string }[],
            resolved: new Set<string>(),
        };
    };
    const state = initial();

    onStoryReset(() => {
        Object.assign(state, initial());
    });

    const threadsNow = (): Threads => (options.threads ?? THREADS).map((thread) => (state.resolved.has(thread.id) ? { ...thread, isResolved: true } : thread));
    const store = (): Answer | null =>
        reading === null && state.findings.length === 0 ? null : { findings: state.findings, reading, threads: state.recorded };

    const change = (id: string, update: (found: FindingFixture) => FindingFixture): boolean => {
        const at = state.findings.findIndex((found) => found.id === id);

        if (at === -1) {
            return false;
        }

        state.findings = state.findings.map((found, index) => (index === at ? update(found) : found));

        return true;
    };

    return [
        lunora(api.source_control.functions.getDevelopHost, { connected: true, host: HOST_WITH_SETTLING } as never),
        options.loading === true
            ? lunoraPending(api.source_control.findings_functions.getFindings)
            : lunora(api.source_control.findings_functions.getFindings, store),
        options.failing === "threads"
            ? lunoraError(api.source_control.review_functions.getReviewThreads, "INTERNAL_SERVER_ERROR")
            : lunora(api.source_control.review_functions.getReviewThreads, () => ({
                  endCursor: null,
                  hasMore: false,
                  status: "ok" as const,
                  threads: threadsNow(),
              })),
        lunora(api.source_control.conversation_functions.getDiscussions, {
            discussions: options.discussions ?? [BOT_DISCUSSION],
            endCursor: null,
            hasMore: false,
            status: "ok",
        }),
        lunora(api.source_control.findings_functions.dismissFinding, ({ findingId, note, reason }) => {
            const done = change(findingId, (found) => ({ ...found, dismissal: { at: Date.now(), note, reason }, state: "dismissed" }));

            return { status: done ? ("dismissed" as const) : ("not_found" as const) };
        }),
        lunora(api.source_control.findings_functions.reopenFinding, ({ findingId }) => {
            const done = change(findingId, ({ dismissal: _dismissal, ...found }) => ({ ...found, state: "open" }));

            return { status: done ? ("open" as const) : ("not_found" as const) };
        }),
        lunora(api.source_control.findings_functions.addFindingToReview, ({ findingId }) => {
            const done = change(findingId, (found) => ({ ...found, inReview: true }));

            return done ? { commentId: "draft_9", status: "applied" as const } : { status: "not_found" as const };
        }),
        lunora(api.source_control.findings_functions.dismissThread, ({ note, reason, threadId }) => {
            if (!state.recorded.some((entry) => entry.threadId === threadId)) {
                state.recorded = [...state.recorded, { at: Date.now(), note, reason, threadId }];
            }

            if (options.failResolve === true) {
                return { stage: "resolve" as const, status: "host_error" as const };
            }

            state.resolved.add(threadId);

            return { status: "ok" as const };
        }),
        lunora(api.source_control.findings_functions.undoThreadDismissal, ({ threadId }) => {
            state.resolved.delete(threadId);
            state.recorded = state.recorded.filter((entry) => entry.threadId !== threadId);

            return { status: "ok" as const };
        }),
    ];
};
