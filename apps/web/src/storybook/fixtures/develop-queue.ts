import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { InboxSection } from "@neore/backend/source-control/types";

import { ago, DAY } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora, lunoraError, lunoraPending, onStoryReset } from "../lunora";
import { REVIEW_HOST } from "./develop-review";

type Inbox = Extract<ReturnOf<typeof api.source_control.functions.getInbox>, { status: "ok" }>;
type Item = Inbox["items"][number];
type Facts = Extract<ReturnOf<typeof api.source_control.queue_functions.getQueueFacts>, { status: "ok" }>["facts"];
type Skip = ReturnOf<typeof api.source_control.queue_functions.getSkips>[number];

const supported = { degradation: "none", supported: true } as const;

export const pull = (number: number, title: string, author: string, repository: string, age: number, draft = false): Item => {
    return {
        authorLogin: author,
        commentCount: 0,
        createdAt: ago(age),
        draft,
        labels: [],
        number,
        repository,
        title,
        updatedAt: ago(age / 2),
        url: `https://git.example.com/${repository}/pull/${String(number)}`,
    };
};

const SHOP = "example/shop";

/** What the queue stories list: two that wait for the person, three of their own, one of them ready, a draft. */
export const QUEUE_LISTS: Record<InboxSection, Item[]> = {
    drafts: [pull(471, "Draft: move the mail templates", "you", SHOP, 6 * DAY, true)],
    mine: [
        pull(479, "Show the tax on every line of an invoice", "you", SHOP, 4 * DAY),
        pull(475, "Drop the old address form", "you", SHOP, 5 * DAY),
        pull(470, "Rename the order states", "you", SHOP, 7 * DAY),
    ],
    needsMyReview: [
        pull(77, "Faster search in the order archive", "tilda-w", "example/admin", 6 * DAY),
        pull(482, "Send the receipt again when the first mail bounces", "jonas-b", SHOP, 8 * DAY),
    ],
    readyToMerge: [pull(475, "Drop the old address form", "you", SHOP, 5 * DAY)],
};

export const QUEUE_FACTS: Facts = [
    {
        askedAt: ago(2 * DAY),
        changedFiles: 12,
        checks: "passing",
        decision: "review_required",
        mergeState: "clean",
        number: 482,
        ownVerdict: null,
        repository: SHOP,
    },
    {
        askedAt: ago(DAY),
        changedFiles: 5,
        checks: "passing",
        decision: "review_required",
        mergeState: "clean",
        number: 77,
        ownVerdict: { isForHead: false, state: "changes_requested" },
        repository: "example/admin",
    },
    { askedAt: null, changedFiles: 8, checks: "failing", decision: null, mergeState: "unstable", number: 479, ownVerdict: null, repository: SHOP },
    { askedAt: null, changedFiles: 3, checks: "passing", decision: "approved", mergeState: "clean", number: 475, ownVerdict: null, repository: SHOP },
    { askedAt: null, changedFiles: 9, checks: "pending", decision: "review_required", mergeState: "blocked", number: 470, ownVerdict: null, repository: SHOP },
];

export interface QueueOptions {
    /** Lists that the host answers with a failure instead. */
    failed?: InboxSection[];
    /** The host tells nothing beyond the lists (no `inbox.reasons`). */
    withoutFacts?: boolean;
    /** What the facts read answers: the facts, or a failure. */
    facts?: Facts | "failed";
    lists?: Partial<Record<InboxSection, Item[]>>;
    /** The lists never answer. */
    loading?: boolean;
    /** The host says that a list has more pages than it sent. */
    more?: boolean;
    /** The save of a skip is refused. */
    refuseSave?: boolean;
    skips?: Skip[];
}

const hostWith = (reasons: boolean) => {
    const { groups } = REVIEW_HOST.capabilities;

    return {
        connected: true,
        host: {
            ...REVIEW_HOST,
            capabilities: { ...REVIEW_HOST.capabilities, groups: { ...groups, inbox: { ...groups.inbox, ...(reasons && { reasons: supported }) } } },
        },
    };
};

/** The review queue's reads and writes; put it after the Develop fixtures, so it wins. Skips are kept as a server would, and start over with each story. */
export const queueFixtures = (options: QueueOptions = {}): LunoraFixture[] => {
    const initial = options.skips ?? [];
    let skips = [...initial];

    onStoryReset(() => {
        skips = [...initial];
    });

    const lists = { ...QUEUE_LISTS, ...options.lists };

    return [
        lunora(api.source_control.functions.getDevelopHost, hostWith(options.withoutFacts !== true) as never),
        options.loading === true
            ? lunoraPending(api.source_control.functions.getInbox)
            : lunora(api.source_control.functions.getInbox, (args) => {
                  if (options.failed?.includes(args.section) === true) {
                      return { status: "host_error" as const };
                  }

                  const items = lists[args.section];

                  return { hasMore: options.more === true, items, page: 1, status: "ok" as const, total: items.length };
              }),
        options.facts === "failed"
            ? lunoraError(api.source_control.queue_functions.getQueueFacts, "UNAVAILABLE", "The host did not answer", 503)
            : lunora(api.source_control.queue_functions.getQueueFacts, (args) => {
                  const wanted = new Set(lists[args.section].map((item) => `${item.repository}#${String(item.number)}`));

                  return {
                      facts: (options.facts === undefined || options.facts === "failed" ? QUEUE_FACTS : options.facts).filter((fact) =>
                          wanted.has(`${fact.repository}#${String(fact.number)}`),
                      ),
                      status: "ok" as const,
                  };
              }),
        lunora(api.source_control.queue_functions.getSkips, () => skips.filter((skip) => skip.until > ago(0))),
        options.refuseSave === true
            ? lunoraError(api.source_control.queue_functions.skipPullRequest, "UNAVAILABLE", "Could not save", 503)
            : lunora(api.source_control.queue_functions.skipPullRequest, (args) => {
                  skips = [
                      ...skips.filter((skip) => skip.number !== args.number),
                      { number: args.number, repository: args.repository.toLowerCase(), until: args.until },
                  ];

                  return { status: "ok" as const };
              }),
        lunora(api.source_control.queue_functions.unskipPullRequest, (args) => {
            skips = skips.filter((skip) => skip.number !== args.number);

            return { status: "ok" as const };
        }),
    ];
};
