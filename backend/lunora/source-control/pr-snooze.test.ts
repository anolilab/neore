/**
 * A chat snoozed until its pull request changes: what it waits on, how the reads are shared, and every way out. The reads are simulated by
 * the observation they would record; what an observation means is pinned in `pr-snooze-logic.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { insertThread, patchThread, setThreadSnooze } from "../agent/table-writes";
import { snoozeCollectionThreads } from "../chat/collections/functions";
import { SNOOZE_MAX_MS } from "../chat/lib/thread-state-logic";
import { markThreadViewed, snoozeThread, unsnoozeThread } from "../chat/thread-state";
import { runInShard } from "../lib/shard-context";
import { toLockedThreadStub } from "../lib/thread-lock";
import schema from "../schema";
import {
    hurrySnoozedReads,
    dispatchDueSnoozes,
    endOwnMergedSnoozes,
    pollSnoozedPullRequest,
    readSnoozeTarget,
    recordSnoozeFailure,
    recordSnoozeObservation,
} from "./pr-snooze-poll";
import { recordAttachedPullRequests } from "./pr-thread-attach";
import { recordOpenedPullRequest } from "./pr-threads";
import type { PullRequestObservation } from "./pr-watch-logic";
import { PR_WATCH_LEASE_MS, PR_WATCH_MAX_TERMINAL_FAILURES, PR_WATCH_POLL_INTERVAL_MS } from "./pr-watch-poll";

const OWNER = "user-owner";
const REPOSITORY = "octo/hello";
const START = Date.UTC(2026, 0, 5, 12);

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => await harness.run(work as never);
const thread = async (id: string): Promise<any> => await run(async (ctx) => await ctx.db.get("threads", id));
const linksOf = async (threadId: string): Promise<any[]> =>
    await run(async (ctx) => {
        const rows: { threadId: string }[] = await ctx.db.query("pullRequestThreads").collect();

        return rows.filter((row) => row.threadId === threadId);
    });
const firstLinkOf = async (threadId: string): Promise<any> => {
    const [link] = await linksOf(threadId);

    return link;
};
const mutate = async (ref: unknown, args: Record<string, unknown>): Promise<any> => await run(async (ctx) => await ctx.runMutation(ref, args));
const asOwner = () => harness.withIdentity({ subject: OWNER, userId: OWNER } as never);

/** A chat of the owner's linked to the given pull requests. A link may carry more of its row. */
const chatWith = async (...links: (number | (Record<string, unknown> & { number: number }))[]): Promise<string> =>
    await run(async (ctx) => {
        const threadId = await insertThread(ctx.db, {
            createdBy: OWNER,
            mode: "text",
            status: "active",
            tags: [],
            title: "work",
            updatedAt: 111,
            userId: OWNER,
        });

        for (const link of links) {
            const row = typeof link === "number" ? { number: link } : link;

            await ctx.db.insert("pullRequestThreads", {
                createdAt: 0,
                kind: "linked",
                repository: REPOSITORY,
                threadId,
                title: "pull",
                url: `https://github.com/${REPOSITORY}/pull/${String(row.number)}`,
                userId: OWNER,
                ...row,
            });
        }

        return String(threadId);
    });

const snooze = async (threadId: string, chosenAt: number = Date.now()): Promise<any> =>
    await asOwner().mutation(snoozeThread as never, { chosenAt, threadId, until: "pullRequestChange" } as never);

const key = (number: number) => {
    return { number, repository: REPOSITORY, userId: OWNER };
};
const observation = (extra: Partial<PullRequestObservation> = {}): PullRequestObservation => {
    return {
        checks: "pending",
        checksSettled: false,
        failingCheckNames: [],
        headSha: "sha-1",
        mergeable: "clean",
        reviews: [],
        state: "open",
        watcherLogin: "me",
        ...extra,
    };
};

/** The lease a poll took on the pull request, or undefined when it took none. */
const lease = async (number: number): Promise<string | undefined> => {
    const before = await leasesOn(number);

    await mutate(pollSnoozedPullRequest, key(number));

    const after = await leasesOn(number);
    const [taken] = after;

    // Every chat that waits holds the same lease: one read answers them all.
    expect(new Set(after).size).toBeLessThanOrEqual(1);

    return taken === before[0] ? undefined : taken;
};
const leasesOn = async (number: number): Promise<(string | undefined)[]> =>
    await run(async (ctx) => {
        const rows: any[] = await ctx.db.query("pullRequestThreads").collect();

        return rows.filter((row) => row.number === number && row.snooze !== undefined).map((row) => row.snooze.lease);
    });
/** One whole read: polled, leased, answered. */
const look = async (number: number, seen: PullRequestObservation): Promise<void> => {
    const held = await lease(number);

    expect(held).toBeDefined();
    await mutate(recordSnoozeObservation, { ...key(number), lease: held, observation: seen });
};
const later = (ms: number): void => {
    vi.setSystemTime(Date.now() + ms);
};

describe("snoozing until a pull request changes", () => {
    it("waits a year at most, brings the chat back marked with what happened, and starts nothing in it", async () => {
        const id = await chatWith(7);

        expect(await snooze(id)).toEqual({ applied: true });
        expect(await thread(id)).toMatchObject({ snoozedUntil: START + SNOOZE_MAX_MS, snoozePullRequestSince: START, updatedAt: 111 });

        await look(7, observation());
        later(PR_WATCH_POLL_INTERVAL_MS);
        await look(7, observation({ headSha: "sha-2" }));

        const woken = await thread(id);

        expect(woken).toMatchObject({
            pullRequestEventAt: Date.now(),
            snoozeWake: { at: Date.now(), number: 7, reason: "commit", repository: REPOSITORY },
            updatedAt: 111,
        });
        expect(woken).not.toHaveProperty("snoozedUntil");
        expect(woken).not.toHaveProperty("snoozePullRequestSince");
        expect(await run(async (ctx) => await ctx.db.query("messages").collect())).toEqual([]);
        // Nothing is left to read, and opening the chat takes the mark away.
        expect(await lease(7)).toBeUndefined();
        expect(await asOwner().mutation(markThreadViewed as never, { threadId: id } as never)).toEqual({ updated: true });
        expect(await thread(id)).not.toHaveProperty("snoozeWake");
        // A locked chat's row says why, and not which pull request it is about.
        expect(toLockedThreadStub(woken)).toMatchObject({ snoozeWake: { at: Date.now(), reason: "commit" } });
        expect(JSON.stringify(toLockedThreadStub(woken))).not.toContain(REPOSITORY);
    });

    it("is refused for a chat with no open pull request, and leaves it as it was", async () => {
        const id = await chatWith(
            { number: 7, state: "merged" },
            { number: 8, state: "closed" },
            { mergedAt: 1, number: 9 },
            { number: 10, threadDeleted: true },
        );

        expect(await snooze(id)).toEqual({ applied: false, reason: "no_open_pull_request" });
        expect(await thread(id)).not.toHaveProperty("snoozedUntil");
    });

    it("waits on every open pull request, and the first that changes ends it for all", async () => {
        const id = await chatWith(7, 8);

        await snooze(id);
        await look(7, observation());
        await look(8, observation({ endedAt: START, state: "merged" }));

        expect(await thread(id)).toMatchObject({ snoozeWake: { number: 8, reason: "merged" } });
        expect(await linksOf(id)).toEqual([
            expect.not.objectContaining({ snooze: expect.anything() }),
            expect.not.objectContaining({ snooze: expect.anything() }),
        ]);
    });

    it("waits on a pull request linked meanwhile too, and counts there only what comes after the link", async () => {
        const id = await chatWith(7);

        await snooze(id);
        await look(7, observation());
        later(60 * 60_000);

        const linkedAt = Date.now();

        await mutate(recordAttachedPullRequests, { links: [{ number: 8, repository: REPOSITORY }], threadId: id, userId: OWNER });
        await mutate(recordOpenedPullRequest, { prUrl: `https://github.com/${REPOSITORY}/pull/9`, threadId: id, userId: OWNER });

        // Reviewed after the snooze and before the link: no news.
        await look(
            8,
            observation({
                reviews: [{ authorLogin: "ada", id: "r1", state: "commented", submittedAt: linkedAt - 60_000 }],
                updatedAt: linkedAt - 60_000,
            } as never),
        );
        await look(9, observation({ updatedAt: linkedAt }));
        expect(await thread(id)).toMatchObject({ snoozePullRequestSince: START });

        later(PR_WATCH_POLL_INTERVAL_MS);
        await look(9, observation({ headSha: "sha-2" }));
        expect(await thread(id)).toMatchObject({ snoozeWake: { number: 9, reason: "commit" } });
        expect(await linksOf(id)).toHaveLength(3);
        expect(JSON.stringify(await linksOf(id))).not.toContain("nextReadAt");
    });

    it("does not wait on a link of a chat that is not snoozed so, or twice on one pull request", async () => {
        const plain = await chatWith(7);

        await mutate(recordAttachedPullRequests, { links: [{ number: 8, repository: REPOSITORY }], threadId: plain, userId: OWNER });
        expect(JSON.stringify(await linksOf(plain))).not.toContain("nextReadAt");

        const id = await chatWith(17);

        await snooze(id);
        await mutate(recordOpenedPullRequest, { prUrl: `https://github.com/${REPOSITORY}/pull/17`, threadId: id, userId: OWNER });

        const links = await linksOf(id);

        expect(links).toHaveLength(2);
        expect(links.filter((link) => link.snooze !== undefined)).toHaveLength(1);
    });

    it("goes on waiting when one had ended before the snooze, and comes back when that was the last", async () => {
        const id = await chatWith(7, 8);
        const over = observation({ endedAt: START - 60_000, state: "closed" });

        await snooze(id);
        await look(7, over);
        expect(await thread(id)).toMatchObject({ snoozePullRequestSince: START });

        await look(8, over);
        expect(await thread(id)).toMatchObject({ snoozeWake: { number: 8, reason: "closed" } });
        // Known from now on: neither is offered again.
        later(1000);
        expect(await snooze(id)).toMatchObject({ reason: "no_open_pull_request" });
    });

    it("counts from the choice, however late it arrives, and drops one older than a newer choice or a wake", async () => {
        const id = await chatWith(7);

        expect(await snooze(id, START - 60_000)).toEqual({ applied: true });
        await look(7, observation({ noteAt: START - 30_000 }));
        expect(await thread(id)).toMatchObject({ snoozeWake: { reason: "comment" } });

        expect(await snooze(id, START - 1)).toEqual({ applied: false });
        expect(await thread(id)).not.toHaveProperty("snoozedUntil");
    });
});

describe("the reads", () => {
    it("are one for all chats on the pull request, each judged by its own snooze", async () => {
        const first = await chatWith(7);
        const second = await chatWith(7);

        await snooze(first);
        await look(7, observation());
        later(60_000);
        // The comment is older than the second snooze, so it is news to the first chat alone.
        await snooze(second);

        const held = await lease(7);
        const since = await run(async (ctx) => await ctx.runQuery(readSnoozeTarget, { ...key(7), lease: held }));

        expect(since).toEqual({ noteAt: START - 1000 });
        await mutate(recordSnoozeObservation, { ...key(7), lease: held, observation: observation({ noteAt: START + 30_000 }) });

        expect(await thread(first)).toMatchObject({ snoozeWake: { reason: "comment" } });
        expect(await thread(second)).toMatchObject({ snoozePullRequestSince: START + 60_000 });
        // Not due again before the interval has passed.
        expect(await lease(7)).toBeUndefined();
    });

    it("come less often the more pull requests are waited on", async () => {
        const numbers = Array.from({ length: 21 }, (_, index) => index + 1);

        for (const number of numbers) {
            await snooze(await chatWith(number));
        }

        await look(1, observation());
        later(3 * PR_WATCH_POLL_INTERVAL_MS - 1);
        expect(await lease(1)).toBeUndefined();
        later(1);
        expect(await lease(1)).toBeDefined();
    });

    it("drop an answer whose lease a newer read took over", async () => {
        const id = await chatWith(7);

        await snooze(id);

        const stale = await lease(7);

        later(PR_WATCH_LEASE_MS);
        await lease(7);
        await mutate(recordSnoozeObservation, { ...key(7), lease: stale, observation: observation({ state: "merged" }) });

        expect(await thread(id)).toMatchObject({ snoozePullRequestSince: START });
    });

    it("are taken up by the sweep when the chain was lost, and not while one is due later", async () => {
        const sweep = async (): Promise<unknown> => await run(async (ctx) => await runInShard(OWNER, () => ctx.runMutation(dispatchDueSnoozes, {})));

        await snooze(await chatWith(7));
        expect(await sweep()).toEqual({ dispatched: 1 });
        await look(7, observation());
        expect(await sweep()).toEqual({ dispatched: 0 });
    });

    it("are brought forward by a webhook of the repository, at most once a minute, and not past a failure's wait", async () => {
        const hurry = async (repo: string): Promise<void> => await run(async (ctx) => await hurrySnoozedReads(ctx, OWNER, repo));
        const id = await chatWith(7);
        const nextReadAt = async (): Promise<number> => {
            const { snooze: waiting } = await firstLinkOf(id);

            return waiting.nextReadAt;
        };

        await snooze(id);
        await look(7, observation());
        await hurry("octo/other");
        expect(await nextReadAt()).toBe(START + PR_WATCH_POLL_INTERVAL_MS);
        await hurry("Octo/Hello");
        expect(await nextReadAt()).toBe(START + 60_000);

        later(60_000);
        await mutate(recordSnoozeFailure, { ...key(7), lease: await lease(7), status: "rate_limited" });
        await hurry(REPOSITORY);
        expect(await nextReadAt()).toBe(START + 60_000 + PR_WATCH_LEASE_MS);
    });
});

describe("a pull request that cannot be read", () => {
    const fail = async (status: string): Promise<void> => {
        await mutate(recordSnoozeFailure, { ...key(7), lease: await lease(7), status });
        later(PR_WATCH_LEASE_MS);
    };

    it("ends no snooze as a change, and brings the chat back once it is given up for good", async () => {
        const id = await chatWith(7);

        await snooze(id);
        await fail("rate_limited");

        for (let attempt = 1; attempt < PR_WATCH_MAX_TERMINAL_FAILURES; attempt += 1) {
            await fail("not_found");
        }

        expect(await thread(id)).toMatchObject({ snoozePullRequestSince: START });
        await fail("not_found");
        expect(await thread(id)).toMatchObject({ snoozeWake: { number: 7, reason: "unreadable" } });
    });
});

describe("every other way out", () => {
    it.each<[string, (id: string) => Promise<unknown>]>([
        ["an approval", async (id) => await run(async (ctx) => await patchThread(ctx.db, id as never, { awaitingInput: "approval" }))],
        ["a failure", async (id) => await run(async (ctx) => await patchThread(ctx.db, id as never, { status: "error" }))],
        ["the owner", async (id) => await asOwner().mutation(unsnoozeThread as never, { chosenAt: Date.now(), threadId: id } as never)],
        ["another snooze", async (id) => await run(async (ctx) => await setThreadSnooze(ctx.db, await ctx.db.get("threads", id), START + 1000, Date.now()))],
        ["a delete that has started", async (id) => await run(async (ctx) => await ctx.db.patch("threads", id, { deletingAt: 1 }))],
    ])("%s ends the wait, and the pull request is not read again", async (_name, wake) => {
        const id = await chatWith(7);

        await snooze(id);
        await wake(id);

        expect(await lease(7)).toBeUndefined();
        expect(await firstLinkOf(id)).toMatchObject({ snoozeActive: false });
        expect(await thread(id)).not.toHaveProperty("snoozeWake");
    });

    it.each([
        ["archived", { status: "archived" }],
        ["put in the trash", { deleted: true }],
    ])("a chat %s stops waiting, and does not come back from there hidden", async (_name, away) => {
        const id = await chatWith(7);

        await snooze(id);
        await run(async (ctx) => await ctx.db.patch("threads", id, away));

        expect(await lease(7)).toBeUndefined();

        const row = await thread(id);

        expect(row).not.toHaveProperty("snoozedUntil");
        expect(row).not.toHaveProperty("snoozeWake");
    });

    it("a merge recorded by anyone else brings it back at once, without a read of its own", async () => {
        const id = await chatWith({ number: 7, state: "open" });

        await snooze(id);
        const { _id } = await firstLinkOf(id);

        await run(async (ctx) => await ctx.db.patch("pullRequestThreads", _id, { state: "merged" }));

        expect(await thread(id)).toMatchObject({ snoozeWake: { number: 7, reason: "merged" } });
    });

    it("the owner's own merge ends it only where nothing else is waited on", async () => {
        const alone = await chatWith(7);
        const both = await chatWith(7, 8);

        await snooze(alone);
        await snooze(both);
        await mutate(endOwnMergedSnoozes, key(7));

        expect(await thread(alone)).toMatchObject({ snoozeWake: { number: 7, reason: "merged" } });
        expect(await thread(both)).toMatchObject({ snoozePullRequestSince: START });
    });
});

describe("a watch of the same pull request", () => {
    it("is not touched by the snooze, which it does not end", async () => {
        const watch = { baselined: true, headSha: "sha-0", startedAt: 1 };
        const id = await chatWith({ number: 7, watch, watchActive: true, watchCheckedAt: 5, watchLeaseUntil: 6 });

        await snooze(id);
        await look(7, observation());
        expect(await thread(id)).toMatchObject({ snoozePullRequestSince: START });

        later(PR_WATCH_POLL_INTERVAL_MS);
        await look(7, observation({ headSha: "sha-2" }));
        expect(await thread(id)).toMatchObject({ snoozeWake: { reason: "commit" } });
        expect(await firstLinkOf(id)).toMatchObject({ watch, watchActive: true, watchCheckedAt: 5, watchLeaseUntil: 6 });
    });
});

describe("a whole collection", () => {
    it("snoozes the chats with an open pull request and counts the ones it left", async () => {
        const collectionId = await run(
            async (ctx) => await ctx.db.insert("threadCollections", { color: "gray", createdAt: 1, name: "Work", updatedAt: 1, userId: OWNER }),
        );
        const linked = await chatWith(7);
        const plain = await chatWith();

        await run(async (ctx) => {
            for (const id of [linked, plain]) {
                await ctx.db.patch("threads", id, { collectionId });
            }
        });

        expect(await asOwner().mutation(snoozeCollectionThreads as never, { chosenAt: START, collectionId, until: "pullRequestChange" } as never)).toEqual({
            snoozed: [linked],
            withoutPullRequest: 1,
        });
        expect(await thread(plain)).not.toHaveProperty("snoozedUntil");
    });
});
