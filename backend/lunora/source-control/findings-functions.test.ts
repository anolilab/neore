/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/** The findings store and the queue's skips through the real procedures and tables, with the host faked: who may touch what, and when rows go. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import type { HostDriver } from "./driver";
import { githubDriver } from "./drivers/github";
import { HostApiError } from "./origin-fetch";
import { createGitlabDriver } from "./drivers/gitlab";
import { addFindingToReview, dismissFinding, dismissThread, getFindings, reopenFinding, undoThreadDismissal } from "./findings-functions";
import { endFindings, readOpenFindings, sweepFindings } from "./findings-internal";
import { getPullRequest } from "./functions";
import { markGuideStep } from "./guide-functions";
import { beginGuide, saveGuide } from "./guide-internal";
import { deleteDraftComment, getReviewDraft } from "./review-drafts";
import { claimDraftForSubmit, finishDraftSubmit, releaseDraftSubmit } from "./review-internal";
import { clampSkip, getQueueFacts, getSkips, MAX_SKIP_MS, MAX_SKIPS, skipPullRequest, unskipPullRequest } from "./queue-functions";
import { sweepQueueSkips } from "./queue-internal";

const { host, registry, sessionFrom } = vi.hoisted(() => {
    return {
        host: { driver: undefined as unknown, replies: 0 },
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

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

vi.mock("./open-host", () => {
    return {
        openHost: async () => {
            return {
                driver: host.driver,
                readToken: async () => {
                    return { accessToken: "token", renew: async () => undefined };
                },
            };
        },
    };
});

const A = "user-a";
const B = "user-b";
const PULL = { number: 7, repository: "octo/hello" };
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const DAY_MS = 24 * 60 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;
let replyResult: { status: "ok" } | { status: "unconfirmed" };
let resolveResult: { status: "ok" } | { status: "rejected" };
let prState: "merged" | "open";

beforeAll(async () => {
    registerModule(registry, "source_control_findings_internal", await import("./findings-internal"));
    registerModule(registry, "source_control_guide_internal", await import("./guide-internal"));
});

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T10:00:00Z"));
    harness = lunoraTest(schema as never);
    replyResult = { status: "ok" };
    resolveResult = { status: "ok" };
    prState = "open";
    host.replies = 0;
    host.driver = {
        ...githubDriver,
        getPullRequest: async () => {
            return {
                additions: 0,
                authorLogin: "ada",
                baseBranch: "main",
                body: "",
                bodyTruncated: false,
                changedFiles: 1,
                commitCount: 1,
                createdAt: 0,
                deletions: 0,
                draft: false,
                headBranch: "fix",
                headInBaseRepository: true,
                headSha: HEAD,
                ...PULL,
                state: prState,
                title: "t",
                updatedAt: 0,
                url: "https://github.com/octo/hello/pull/7",
            };
        },
        listQueueFacts: async () => [
            { askedAt: null, changedFiles: 3, checks: "unknown", decision: null, mergeState: "unknown", number: 7, ownVerdict: null, repository: "octo/hello" },
        ],
        replyToThread: async () => {
            host.replies += 1;

            if (replyResult.status === "unconfirmed") {
                throw new HostApiError("gateway", 502, false);
            }

            return { id: "c-1" };
        },
        setThreadResolved: async () => {
            if (resolveResult.status === "rejected") {
                throw new HostApiError("refused", 422, false);
            }
        },
    } satisfies HostDriver;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

const as = (userId: string) => harness.withIdentity({ userId });
const run = async <T>(function_: (ctx: any) => Promise<T>): Promise<T> => await harness.run(function_);

const FOLD = {
    earlier: [],
    found: [{ body: "Check the null case", line: 2, path: "src/a.ts", severity: "must_fix", side: "new", startLine: null, title: "Null case" }],
    hashes: [{ hash: "h1", path: "src/a.ts" }],
    sent: [{ path: "src/a.ts", state: "read" }],
    total: 1,
};
const STOPS = [{ explanation: "x", files: [{ path: "src/a.ts", ranges: [] }], id: "stop-1", kind: "core", title: "Core" }];

/** A guide run from start to finish for `userId`, folded into the store the way the job does it. */
const guide = async (userId = A, fold: Record<string, unknown> = FOLD, headSha = HEAD): Promise<{ guideId: string; saved: boolean }> => {
    const begun = await run(
        async (ctx) =>
            await ctx.runMutation(beginGuide, { headSha, instructions: "", jobId: `job-${String(Math.random())}`, source: "cloud", userId, ...PULL }),
    );
    const saved = await run(
        async (ctx) =>
            await ctx.runMutation(saveGuide, { fold, guideId: begun.guideId, headSha, leftOut: 0, proposals: [], stops: STOPS, summary: "s", userId }),
    );

    return { guideId: begun.guideId, saved };
};

const findingsOf = async (userId = A): Promise<any> => await as(userId).query(getFindings as never, PULL as never);
const idOf = async (userId = A): Promise<string> => (await findingsOf(userId)).findings[0].id;

describe("findings of a pull request", () => {
    it("are folded in when the guide is saved, and read for their owner alone", async () => {
        await guide();

        const mine = await findingsOf();

        expect(mine.findings).toEqual([
            expect.objectContaining({ arrival: "first", lastReadSha: HEAD, severity: "must_fix", state: "open", title: "Null case" }),
        ]);
        expect(mine.reading).toMatchObject({ headSha: HEAD, readCount: 1, source: "cloud", total: 1 });
        expect(mine.reading).not.toHaveProperty("hashes");
        expect(await findingsOf(B)).toBeNull();
    });

    it("are not folded a second time when the run's delivery comes again", async () => {
        const first = await guide();

        expect(first.saved).toBe(true);

        const again = await run(
            async (ctx) =>
                await ctx.runMutation(saveGuide, {
                    fold: FOLD,
                    guideId: first.guideId,
                    headSha: HEAD,
                    leftOut: 0,
                    proposals: [],
                    stops: STOPS,
                    summary: "s",
                    userId: A,
                }),
        );

        expect(again).toBe(false);
        expect((await findingsOf()).findings).toHaveLength(1);
    });

    it("keep a dismissal made while the next run was going", async () => {
        await guide();

        const id = await idOf();
        const begun = await run(
            async (ctx) => await ctx.runMutation(beginGuide, { headSha: NEXT, instructions: "", jobId: "job-next", source: "cloud", userId: A, ...PULL }),
        );

        await as(A).mutation(dismissFinding as never, { ...PULL, findingId: id, note: "fine", reason: "accepted" } as never);
        await run(
            async (ctx) =>
                await ctx.runMutation(saveGuide, {
                    fold: { ...FOLD, earlier: [{ id, line: null, shown: true, state: "fixed" }] },
                    guideId: begun.guideId,
                    headSha: NEXT,
                    leftOut: 0,
                    proposals: [],
                    stops: STOPS,
                    summary: "s",
                    userId: A,
                }),
        );

        expect((await findingsOf()).findings[0]).toMatchObject({ dismissal: { note: "fine", reason: "accepted" }, state: "dismissed" });
    });

    it("are dismissed and opened again by their owner only", async () => {
        await guide();

        const id = await idOf();
        const args = { ...PULL, findingId: id };

        expect(await as(B).mutation(dismissFinding as never, { ...args, note: "", reason: "later" } as never)).toEqual({ status: "not_found" });
        expect(await as(B).mutation(reopenFinding as never, args as never)).toEqual({ status: "not_found" });
        expect(await as(A).mutation(dismissFinding as never, { ...args, note: "n", reason: "not_a_problem" } as never)).toEqual({ status: "dismissed" });
        expect((await findingsOf()).findings[0].state).toBe("dismissed");
        expect(await as(A).mutation(reopenFinding as never, args as never)).toEqual({ status: "open" });
        expect((await findingsOf()).findings[0]).toMatchObject({ state: "open" });
        expect((await findingsOf()).findings[0]).not.toHaveProperty("dismissal");
        expect(await as(A).mutation(reopenFinding as never, { ...args, findingId: "nope" } as never)).toEqual({ status: "not_found" });
    });

    it("go into the review draft only on the head they were read at, and once", async () => {
        await guide();

        const id = await idOf();
        const args = { ...PULL, findingId: id };

        expect(await as(B).mutation(addFindingToReview as never, { ...args, headSha: HEAD } as never)).toEqual({ status: "not_found" });
        expect(await as(A).mutation(addFindingToReview as never, { ...args, headSha: NEXT } as never)).toEqual({ status: "head_moved" });

        const applied = (await as(A).mutation(addFindingToReview as never, { ...args, headSha: HEAD } as never)) as { commentId: string; status: string };

        expect(applied).toMatchObject({ status: "applied" });
        expect((await findingsOf()).findings[0].inReview).toBe(true);
        expect(await as(A).mutation(addFindingToReview as never, { ...args, headSha: HEAD } as never)).toEqual({ status: "not_ready" });

        const draft = (await as(A).query(getReviewDraft as never, PULL as never)) as { comments: { body: string; line: number }[] } | null;

        expect(draft?.comments).toEqual([expect.objectContaining({ body: "Check the null case", line: 2 })]);
        expect(await findingsOf(B)).toBeNull();
    });

    it("are in the review only while the draft holds their comment, and can be added again after", async () => {
        await guide();

        const args = { ...PULL, findingId: await idOf() };
        const first = (await as(A).mutation(addFindingToReview as never, { ...args, headSha: HEAD } as never)) as { commentId: string };

        await as(A).mutation(deleteDraftComment as never, { ...PULL, commentId: first.commentId } as never);

        expect((await findingsOf()).findings[0].inReview).toBe(false);
        expect(await as(A).mutation(addFindingToReview as never, { ...args, headSha: HEAD } as never)).toMatchObject({ status: "applied" });
        expect((await findingsOf()).findings[0].inReview).toBe(true);
    });

    describe("once the host took the review", () => {
        const submit = async (): Promise<{ body: string; id: string }[]> => {
            const claimed = (await run(async (ctx) => await ctx.runMutation(claimDraftForSubmit, { ...PULL, userId: A }))) as {
                draft: { comments: { body: string; id: string }[]; revision: number };
                lease: number;
            };

            return claimed.draft.comments.map(({ body, id }) => {
                return { body, id };
            });
        };

        it("are posted, are not open, are not sent to the model again and stay posted when proposed again", async () => {
            await guide();
            await as(A).mutation(addFindingToReview as never, { ...PULL, findingId: await idOf(), headSha: HEAD } as never);

            const comments = await submit();
            const claimed = (await as(A).query(getReviewDraft as never, PULL as never)) as { revision: number };

            await run(
                async (ctx) =>
                    await ctx.runMutation(finishDraftSubmit, {
                        ...PULL,
                        lease: Date.now(),
                        revision: claimed.revision,
                        sent: { body: "", comments, verdict: "comment" },
                        userId: A,
                    }),
            );

            expect((await findingsOf()).findings[0]).toMatchObject({ inReview: false, settledSha: HEAD, state: "posted" });
            expect(await run(async (ctx) => await ctx.runQuery(readOpenFindings, { ...PULL, userId: A }))).toEqual([]);

            await guide();

            expect((await findingsOf()).findings).toEqual([expect.objectContaining({ state: "posted" })]);
            expect(await as(A).mutation(addFindingToReview as never, { ...PULL, findingId: await idOf(), headSha: HEAD } as never)).toEqual({
                status: "not_ready",
            });
        });

        it("are posted for the comments a stopped review did post, and only for those", async () => {
            await guide();
            await as(A).mutation(addFindingToReview as never, { ...PULL, findingId: await idOf(), headSha: HEAD } as never);

            const comments = await submit();

            await run(async (ctx) => await ctx.runMutation(releaseDraftSubmit, { ...PULL, lease: Date.now(), posted: [], userId: A }));

            expect((await findingsOf()).findings[0]).toMatchObject({ state: "open" });

            await run(async (ctx) => await ctx.runMutation(releaseDraftSubmit, { ...PULL, lease: Date.now(), posted: comments, userId: A }));

            expect((await findingsOf()).findings[0]).toMatchObject({ state: "posted" });
        });
    });

    it("go a fortnight after the pull request was seen merged, for any host, and three months otherwise", async () => {
        await guide();
        vi.setSystemTime(Date.now() + 15 * DAY_MS);

        expect(await sweep()).toBe(0);

        prState = "merged";
        await as(A).action(getPullRequest as never, PULL as never);
        vi.setSystemTime(Date.now() + 15 * DAY_MS);

        expect(await sweep()).toBe(1);

        await guide();
        vi.setSystemTime(Date.now() + 91 * DAY_MS);

        expect(await sweep()).toBe(1);
    });

    it("are shortened by the merged-or-closed call without a row being made for a pull request that has none", async () => {
        await run(async (ctx) => await ctx.runMutation(endFindings, { ...PULL, userId: A }));

        expect(await findingsOf()).toBeNull();
    });
});

const sweep = async (): Promise<number> => await run(async (ctx) => ((await ctx.runMutation(sweepFindings, {})) as { deleted: number }).deleted);

describe("a dismissed thread", () => {
    const dismiss = async (over: Record<string, unknown> = {}): Promise<any> =>
        await as(A).action(
            dismissThread as never,
            { ...PULL, body: "Not needed", commentId: "c-0", note: "n", reason: "not_a_problem", threadId: "t-1", ...over } as never,
        );

    it("is replied to, recorded and resolved, and comes back as Dismissed from the store", async () => {
        expect(await dismiss()).toEqual({ status: "ok" });
        expect(host.replies).toBe(1);
        expect((await findingsOf()).threads).toEqual([expect.objectContaining({ reason: "not_a_problem", threadId: "t-1" })]);
    });

    it("is not replied to a second time when only the resolve failed: a retry resolves", async () => {
        resolveResult = { status: "rejected" };

        expect(await dismiss()).toMatchObject({ stage: "resolve", status: "rejected" });
        expect(host.replies).toBe(1);

        resolveResult = { status: "ok" };

        expect(await dismiss()).toEqual({ status: "ok" });
        expect(host.replies).toBe(1);
    });

    it("records nothing when the reply's answer never came, and says so was the reply", async () => {
        replyResult = { status: "unconfirmed" };

        expect(await dismiss()).toEqual({ stage: "reply", status: "unconfirmed" });
        expect(await findingsOf()).toBeNull();
    });

    it("is opened again on the host before the record goes", async () => {
        await dismiss();
        resolveResult = { status: "rejected" };

        expect(await as(A).action(undoThreadDismissal as never, { ...PULL, threadId: "t-1" } as never)).toMatchObject({ status: "rejected" });
        expect((await findingsOf()).threads).toHaveLength(1);

        resolveResult = { status: "ok" };

        expect(await as(A).action(undoThreadDismissal as never, { ...PULL, threadId: "t-1" } as never)).toEqual({ status: "ok" });
        expect((await findingsOf()).threads).toEqual([]);
    });

    it("is refused before any host call on a host that cannot resolve threads", async () => {
        const base = host.driver as HostDriver;

        host.driver = {
            ...base,
            view: {
                ...base.view,
                capabilities: {
                    ...base.view.capabilities,
                    groups: {
                        ...base.view.capabilities.groups,
                        review: { ...base.view.capabilities.groups.review, resolveThreads: { reason: "not_offered", supported: false } },
                    },
                },
            },
        };

        await expect(dismiss()).rejects.toThrow("This host does not offer that");
        expect(host.replies).toBe(0);
    });
});

describe("a guide's read stops", () => {
    it("are marked on the guide row, for a stop of that guide, and only by its owner", async () => {
        const { guideId } = await guide();

        expect(await as(B).mutation(markGuideStep as never, { guideId, read: true, stopId: "stop-1" } as never)).toEqual({ status: "not_found" });
        expect(await as(A).mutation(markGuideStep as never, { guideId, read: true, stopId: "stop-9" } as never)).toEqual({ status: "not_found" });
        expect(await as(A).mutation(markGuideStep as never, { guideId, read: true, stopId: "stop-1" } as never)).toEqual({ status: "ok" });

        const row = await run(async (ctx) => await ctx.db.pullRequestGuides.findFirst({ where: { _id: guideId } }));

        expect(row.readStops).toEqual(["stop-1"]);

        await as(A).mutation(markGuideStep as never, { guideId, read: false, stopId: "stop-1" } as never);

        expect((await run(async (ctx) => await ctx.db.pullRequestGuides.findFirst({ where: { _id: guideId } }))).readStops).toEqual([]);
    });
});

describe("the review queue's skips", () => {
    const skip = async (until: number, pull = PULL, userId = A): Promise<unknown> =>
        await as(userId).mutation(skipPullRequest as never, { ...pull, until } as never);
    const skips = async (userId = A): Promise<{ number: number; until: number }[]> => (await as(userId).query(getSkips as never, {} as never)) as never;

    it("clamps the end between now and 48 hours on", () => {
        expect(clampSkip(0, 1000)).toBe(1000);
        expect(clampSkip(1000 + 10 * MAX_SKIP_MS, 1000)).toBe(1000 + MAX_SKIP_MS);
        expect(clampSkip(NaN, 1000)).toBe(1000);
        expect(clampSkip(5000, 1000)).toBe(5000);
    });

    it("keeps one row for a pull request however its address is written, lists only those still running, and is the caller's own", async () => {
        const now = Date.now();

        await skip(now + DAY_MS);
        await skip(now + 10 * DAY_MS, { ...PULL, repository: "Octo/Hello" });

        expect(await skips()).toEqual([expect.objectContaining({ number: 7, until: now + MAX_SKIP_MS })]);
        expect(await skips(B)).toEqual([]);

        vi.setSystemTime(now + MAX_SKIP_MS + 1);

        expect(await skips()).toEqual([]);
        expect(await run(async (ctx) => ((await ctx.runMutation(sweepQueueSkips, {})) as { deleted: number }).deleted)).toBe(1);
    });

    it("is taken back, and holds at most 200 a person by letting the one that ends soonest go", async () => {
        const now = Date.now();

        for (let index = 0; index < MAX_SKIPS + 5; index += 1) {
            await skip(now + 1000 + index, { number: index + 1, repository: "octo/hello" });
        }

        const kept = await skips();

        expect(kept).toHaveLength(MAX_SKIPS);
        expect(kept.some((entry) => entry.number === 1)).toBe(false);
        expect(kept.some((entry) => entry.number === MAX_SKIPS + 5)).toBe(true);
        expect(await as(A).mutation(unskipPullRequest as never, { number: MAX_SKIPS + 5, repository: "octo/hello" } as never)).toEqual({ status: "ok" });
        expect(await skips()).toHaveLength(MAX_SKIPS - 1);
    });
});

describe("the queue's facts", () => {
    it("come from the driver that offers them, and are refused where the host does not", async () => {
        expect(await as(A).action(getQueueFacts as never, { section: "needsMyReview" } as never)).toMatchObject({ facts: [{ number: 7 }], status: "ok" });

        host.driver = createGitlabDriver({ origin: "https://git.example.com" });

        await expect(as(A).action(getQueueFacts as never, { section: "needsMyReview" } as never)).rejects.toThrow("This host does not offer that");
    });
});
