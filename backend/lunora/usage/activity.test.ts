/**
 * The usage rollup against the in-memory harness: the writer's per-day upsert,
 * the heatmap's window and the per-skill breakdown, each scoped to the caller.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { forwardReplyUsage, getActivityHeatmap, getProjectBreakdown, getProjectUsage, getSkillBreakdown, recordReplyUsage } from "./activity";
import { DEFAULT_SKILL_KEY, RECORD_RETRY } from "./activity-logic";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

const { forwarded, projectReadFails } = vi.hoisted(() => {
    return { forwarded: [] as Record<string, unknown>[], projectReadFails: { value: false } };
});

vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-scheduler")>()),
        runAfterOnShard: async (_scheduler: unknown, _delay: number, _target: unknown, args: Record<string, unknown>, _shard: string, retry?: unknown) => {
            forwarded.push(retry === undefined ? args : { ...args, scheduledWithRetry: retry });

            return null;
        },
    };
});

vi.mock("../projects/functions", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../projects/functions")>();

    return {
        ...actual,
        readableProject: async (...args: Parameters<typeof actual.readableProject>) => {
            if (projectReadFails.value) {
                throw new Error("project read failed");
            }

            return await actual.readableProject(...args);
        },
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

const USER = "user-a";
const OTHER = "user-b";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const as = (userId: string) => harness.withIdentity({ userId } as never);

interface Heatmap {
    days: { costMicrodollars: number; date: string; replies: number; tokens: number }[];
    trackingSince?: string;
}

interface Breakdown {
    skills: { costMicrodollars: number; replies: number; skillKey: string; skillName?: string; tokens: number }[];
    truncated: boolean;
}

const heatmap = async (userId: string, toDate: string): Promise<Heatmap> =>
    (await as(userId).query(getActivityHeatmap as never, { toDate } as never)) as Heatmap;

const breakdown = async (userId: string, fromDate: string): Promise<Breakdown> =>
    (await as(userId).query(getSkillBreakdown as never, { fromDate } as never)) as Breakdown;

/** A project of `userId`'s and a thread of theirs in it (or in none). */
const insertThread = async (userId: string, title?: string): Promise<{ projectId?: string; threadId: string }> =>
    await harness.run(async (ctx: any) => {
        const projectId = title === undefined ? undefined : await ctx.db.insert("projects", { createdAt: 1, title, userId });
        const threadId = await ctx.db.insert("threads", { status: "active", title: "T", userId, ...(projectId !== undefined && { projectId }) });

        return { projectId, threadId };
    });

let replies = 0;

/** One reply's record; each call is a different reply unless `replyKey` says otherwise. */
const record = async (args: Record<string, unknown>) => {
    replies += 1;

    const replyKey = `reply-${String(replies)}`;

    return await harness.run(
        async (ctx: any) =>
            await ctx.runMutation(recordReplyUsage, {
                at: 1,
                costMicrodollars: 100,
                date: "2026-09-20",
                replyKey,
                skillKey: DEFAULT_SKILL_KEY,
                tokens: 10,
                userId: USER,
                ...args,
            }),
    );
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("recordReplyUsage + getActivityHeatmap", () => {
    it("adds every reply of a day into one total, across skills", async () => {
        await record({});
        await record({ costMicrodollars: 50, skillKey: "sk_1", skillName: "/writer", tokens: 5 });
        await record({ date: "2026-09-21" });

        const result = await heatmap(USER, "2026-09-25");

        expect(result.trackingSince).toBe("2026-09-20");
        expect(result.days).toStrictEqual([
            { costMicrodollars: 150, date: "2026-09-20", replies: 2, tokens: 15 },
            { costMicrodollars: 100, date: "2026-09-21", replies: 1, tokens: 10 },
        ]);
    });

    it("reads only the 53 weeks ending at toDate", async () => {
        await record({ date: "2025-09-19" });
        await record({ date: "2025-09-20" });
        await record({ date: "2026-09-26" });

        const result = await heatmap(USER, "2026-09-25");

        expect(result.days.map((day) => day.date)).toStrictEqual(["2025-09-20"]);
        expect(result.trackingSince).toBe("2025-09-19");
    });

    it("shows a user only their own days", async () => {
        await record({ userId: OTHER });

        expect(await heatmap(USER, "2026-09-25")).toStrictEqual({ days: [] });
        const theirs = await heatmap(OTHER, "2026-09-25");

        expect(theirs.days).toHaveLength(1);
    });

    it("counts a redelivered record once", async () => {
        await record({ replyKey: "task-run-1" });
        await record({ replyKey: "task-run-1" });
        await record({ replyKey: "task-run-1", userId: OTHER });

        const mine = await heatmap(USER, "2026-09-25");
        const theirs = await heatmap(OTHER, "2026-09-25");

        expect(mine.days).toStrictEqual([{ costMicrodollars: 100, date: "2026-09-20", replies: 1, tokens: 10 }]);
        expect(theirs.days).toHaveLength(1);
    });

    it("keeps a day's thinking tokens on its rows, unset until a reply reports them", async () => {
        const rowFor = async (skillKey: string): Promise<{ reasoningTokens?: number } | undefined> => {
            const found = await harness.run(async (ctx: any) => await ctx.db.usageDaily.findFirst({ where: { skillKey, userId: USER } }));

            return found as { reasoningTokens?: number } | undefined;
        };

        await record({});

        expect(await rowFor("__total__")).not.toHaveProperty("reasoningTokens");

        await record({ reasoningTokens: 4 });
        await record({ reasoningTokens: 3.6, skillKey: "sk_1", skillName: "/writer" });
        await record({ reasoningTokens: -5 });

        const total = await rowFor("__total__");
        const skill = await rowFor("sk_1");

        expect(total?.reasoningTokens).toBe(8);
        expect(skill?.reasoningTokens).toBe(4);
    });

    it("refuses a date that is not YYYY-MM-DD", async () => {
        await expect(heatmap(USER, "2026-9-25")).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.toDate") });
    });
});

describe("getSkillBreakdown", () => {
    it("sums per skill from fromDate on, costliest first", async () => {
        await record({ date: "2026-09-01", skillKey: "sk_1", skillName: "/writer" });
        await record({ costMicrodollars: 300, date: "2026-09-20", skillKey: "sk_1", skillName: "/writer" });
        await record({ costMicrodollars: 40, date: "2026-09-21" });
        await record({ date: "2026-09-22", userId: OTHER });

        const result = await breakdown(USER, "2026-09-15");

        expect(result.truncated).toBe(false);
        expect(result.skills).toStrictEqual([
            { costMicrodollars: 300, replies: 1, skillKey: "sk_1", skillName: "/writer", tokens: 10 },
            { costMicrodollars: 40, replies: 1, skillKey: DEFAULT_SKILL_KEY, tokens: 10 },
        ]);
    });
});

describe("recording usage by project", () => {
    interface Totals {
        costMicrodollars: number;
        replies: number;
        tokens: number;
    }

    /** The user's project rows, summed per project. */
    const projectTotals = async (userId: string): Promise<Record<string, Totals>> =>
        await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.usageDaily.findMany({ where: { skillKey: "__project__", userId } });
            const totals: Record<string, Totals> = {};

            for (const row of page as (Totals & { projectKey: string })[]) {
                const current = totals[row.projectKey] ?? { costMicrodollars: 0, replies: 0, tokens: 0 };

                totals[row.projectKey] = {
                    costMicrodollars: current.costMicrodollars + row.costMicrodollars,
                    replies: current.replies + row.replies,
                    tokens: current.tokens + row.tokens,
                };
            }

            return totals;
        });

    it("files each reply under its thread's project, and nothing for a reply outside one", async () => {
        const alpha = await insertThread(USER, "Alpha");
        const beta = await insertThread(USER, "Beta");
        const loose = await insertThread(USER);

        await record({ costMicrodollars: 300, threadId: alpha.threadId, tokens: 30 });
        await record({ costMicrodollars: 200, skillKey: "sk_1", skillName: "/writer", threadId: alpha.threadId, tokens: 20 });
        await record({ costMicrodollars: 100, date: "2026-09-21", threadId: beta.threadId, tokens: 10 });
        await record({ costMicrodollars: 7, threadId: loose.threadId, tokens: 1 });
        await record({ costMicrodollars: 3, tokens: 1 });

        expect(await projectTotals(USER)).toStrictEqual({
            [alpha.projectId!]: { costMicrodollars: 500, replies: 2, tokens: 50 },
            [beta.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 },
        });

        // The heatmap and the skill breakdown are unchanged by the project rows.
        const skills = await breakdown(USER, "2026-09-01");

        expect(skills.skills.reduce((total, skill) => total + skill.costMicrodollars, 0)).toBe(610);
    });

    it("files a nested sub-agent's reply under the lead thread's project", async () => {
        const lead = await insertThread(USER, "Alpha");
        const child = await insertThread(USER);
        const grandchild = await insertThread(USER);

        await harness.run(async (ctx: any) => {
            for (const [childThreadId, parentThreadId, depth] of [
                [child.threadId, lead.threadId, 1],
                [grandchild.threadId, child.threadId, 2],
            ] as const) {
                await ctx.db.insert("subAgentRuns", {
                    childThreadId,
                    createdAt: 1,
                    depth,
                    parentThreadId,
                    status: "succeeded",
                    task: "T",
                    updatedAt: 1,
                    userId: USER,
                });
            }
        });
        await record({ costMicrodollars: 70, threadId: grandchild.threadId, tokens: 7 });

        expect(await projectTotals(USER)).toStrictEqual({ [lead.projectId!]: { costMicrodollars: 70, replies: 1, tokens: 7 } });
    });

    it("keeps a moved thread's past usage with the project it was recorded under", async () => {
        const alpha = await insertThread(USER, "Alpha");
        const beta = await insertThread(USER, "Beta");

        await record({ costMicrodollars: 100, replyKey: "before-move", threadId: alpha.threadId, tokens: 10 });
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", alpha.threadId, { projectId: beta.projectId });
        });
        await record({ costMicrodollars: 40, replyKey: "after-move", threadId: alpha.threadId, tokens: 4 });

        expect(await projectTotals(USER)).toStrictEqual({
            [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 },
            [beta.projectId!]: { costMicrodollars: 40, replies: 1, tokens: 4 },
        });
    });

    it("files a redelivered record under its project once", async () => {
        const alpha = await insertThread(USER, "Alpha");

        await record({ replyKey: "run-1", threadId: alpha.threadId });
        await record({ replyKey: "run-1", threadId: alpha.threadId });

        expect(await projectTotals(USER)).toStrictEqual({ [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 } });
    });

    it("forwards a reply with its thread's project to its owner, and with none to a collaborator who cannot open it", async () => {
        const alpha = await insertThread(USER, "Alpha");
        const forward = async (userId: string) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(forwardReplyUsage, {
                        at: 1,
                        costMicrodollars: 100,
                        date: "2026-09-20",
                        replyKey: `aside:${userId}`,
                        skillKey: DEFAULT_SKILL_KEY,
                        threadId: alpha.threadId,
                        tokens: 10,
                        userId,
                    }),
            );

        forwarded.length = 0;
        await forward(USER);
        await forward(OTHER);

        // The owner's personal project is not the collaborator's to open: their record goes with no project.
        expect(forwarded).toMatchObject([
            { threadAttribution: { projectKey: alpha.projectId }, userId: USER },
            { threadAttribution: {}, userId: OTHER },
        ]);

        // Each forwarded record lands, twice over: a redelivery counts nothing more.
        for (const job of [...forwarded, ...forwarded]) {
            await harness.run(async (ctx: any) => await ctx.runMutation(recordReplyUsage, job));
        }

        for (const userId of [USER, OTHER]) {
            const counted = await heatmap(userId, "2026-09-25");

            expect(counted.days).toMatchObject([{ costMicrodollars: 100, date: "2026-09-20", replies: 1, tokens: 10 }]);
            const { skills } = await breakdown(userId, "2026-09-01");

            expect(skills).toMatchObject([{ costMicrodollars: 100, replies: 1, skillKey: DEFAULT_SKILL_KEY }]);
        }

        expect(await projectTotals(USER)).toStrictEqual({ [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 } });
        expect(await projectTotals(OTHER)).toStrictEqual({});
    });

    it("forwards a shared reply's total at once when its project read fails, and tries the project again", async () => {
        const alpha = await insertThread(USER, "Alpha");
        const forward = async (projectRetry?: boolean) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(forwardReplyUsage, {
                        at: 1,
                        costMicrodollars: 100,
                        date: "2026-09-20",
                        replyKey: "shared-reply",
                        skillKey: DEFAULT_SKILL_KEY,
                        threadId: alpha.threadId,
                        tokens: 10,
                        userId: USER,
                        ...(projectRetry !== undefined && { projectRetry }),
                    }),
            );

        forwarded.length = 0;
        projectReadFails.value = true;

        try {
            // The first try sends the total without the project, and books a retry for the project.
            await forward();
            expect(forwarded).toMatchObject([{ costMicrodollars: 100, projectUnread: true, replyKey: "shared-reply" }]);
            // A retry that fails again throws, so the scheduler runs it again.
            await expect(forward(true)).rejects.toThrow("project read failed");
        } finally {
            projectReadFails.value = false;
        }

        // A retry whose read works forwards the reply with its project: a full record, marked as a retry's.
        forwarded.length = 0;
        await forward(true);
        // It runs under the retry policy: its access re-check can fail where the reply is counted without its project.
        expect(forwarded).toMatchObject([{ retry: true, scheduledWithRetry: RECORD_RETRY, threadAttribution: { projectKey: alpha.projectId } }]);
    });

    it("counts a shared reply once when the forward retry's record lands before the total record", async () => {
        const alpha = await insertThread(USER, "Alpha");
        const now = Date.now();

        // The retry's record, with the project, lands first; the first try's total record, without it, lands after.
        await record({ at: now, replyKey: "out-of-order", retry: true, threadAttribution: { projectKey: alpha.projectId }, threadId: alpha.threadId });
        await record({ at: now, projectUnread: true, replyKey: "out-of-order", threadId: alpha.threadId });

        const totals = await heatmap(USER, "2026-09-25");

        expect(totals.days).toMatchObject([{ costMicrodollars: 100, replies: 1 }]);
        expect(await projectTotals(USER)).toStrictEqual({ [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 } });
    });

    it("counts a reply at once when its project read fails, and files the project once a retry reads it", async () => {
        const alpha = await insertThread(USER, "Alpha");

        projectReadFails.value = true;

        try {
            await record({ replyKey: "unread", threadId: alpha.threadId });
            // A retry that fails again throws, so the scheduler runs it again.
            await expect(record({ replyKey: "unread", retry: true, threadId: alpha.threadId })).rejects.toThrow("project read failed");
        } finally {
            projectReadFails.value = false;
        }

        const counted = await heatmap(USER, "2026-09-25");

        expect(counted.days).toMatchObject([{ costMicrodollars: 100, replies: 1 }]);
        expect(await projectTotals(USER)).toStrictEqual({});

        // The retry whose read works files the project, once; a later delivery adds nothing.
        await record({ replyKey: "unread", retry: true, threadId: alpha.threadId });
        await record({ replyKey: "unread", retry: true, threadId: alpha.threadId });

        const after = await heatmap(USER, "2026-09-25");

        expect(after.days).toMatchObject([{ costMicrodollars: 100, replies: 1 }]);
        expect(await projectTotals(USER)).toStrictEqual({ [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 } });
    });

    it("never counts a reply twice when a retry's record, local or forwarded, runs after the reply's key was pruned", async () => {
        const alpha = await insertThread(USER, "Alpha");

        projectReadFails.value = true;

        try {
            await record({ replyKey: "pruned", threadId: alpha.threadId });
        } finally {
            projectReadFails.value = false;
        }

        // The key-pruning sweep removes the reply's key before its retry runs.
        await harness.run(async (ctx: any) => {
            const key = await ctx.db.usageReplies.findFirst({ where: { replyKey: "pruned", userId: USER } });

            await ctx.db.delete("usageReplies", key._id);
        });
        await record({ replyKey: "pruned", retry: true, threadId: alpha.threadId });

        const totals = await heatmap(USER, "2026-09-25");

        expect(totals.days).toMatchObject([{ costMicrodollars: 100, replies: 1 }]);
    });

    it("counts a reply with its project when a late retry's record lands before the reply's first record", async () => {
        const alpha = await insertThread(USER, "Alpha");

        // More than a day after the reply, the retry's record finds no key: it counts nothing and notes the project.
        await record({ replyKey: "very-late", retry: true, threadAttribution: { projectKey: alpha.projectId }, threadId: alpha.threadId });

        const before = await heatmap(USER, "2026-09-25");

        expect(before.days).toStrictEqual([]);

        // The reply's first record, without its project, counts the total with the noted project; a redelivery adds nothing.
        await record({ projectUnread: true, replyKey: "very-late", threadId: alpha.threadId });
        await record({ projectUnread: true, replyKey: "very-late", threadId: alpha.threadId });

        const after = await heatmap(USER, "2026-09-25");

        expect(after.days).toMatchObject([{ costMicrodollars: 100, replies: 1 }]);
        expect(await projectTotals(USER)).toStrictEqual({ [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 } });
    });

    it("files a noted project on a retry when its access check fails as the reply's first record lands", async () => {
        const alpha = await insertThread(USER, "Alpha");

        await record({ replyKey: "noted", retry: true, threadAttribution: { projectKey: alpha.projectId }, threadId: alpha.threadId });
        projectReadFails.value = true;

        try {
            // The first record counts the total; the noted project's check fails, so the project waits for a retry.
            await record({ projectUnread: true, replyKey: "noted", threadId: alpha.threadId });
        } finally {
            projectReadFails.value = false;
        }

        const counted = await heatmap(USER, "2026-09-25");

        expect(counted.days).toMatchObject([{ costMicrodollars: 100, replies: 1 }]);
        expect(await projectTotals(USER)).toStrictEqual({});

        // The retry, with the read back, files the noted project once.
        await record({ projectUnread: true, replyKey: "noted", retry: true, threadId: alpha.threadId });
        await record({ projectUnread: true, replyKey: "noted", retry: true, threadId: alpha.threadId });

        expect(await projectTotals(USER)).toStrictEqual({ [alpha.projectId!]: { costMicrodollars: 100, replies: 1, tokens: 10 } });
    });

    it("files no project once the user's membership in the project's organization is revoked", async () => {
        const projectId = await harness.run(
            async (ctx: any) => await ctx.db.insert("projects", { createdAt: 1, organizationId: "org_1", title: "Org", userId: OTHER }),
        );
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { projectId, status: "active", title: "T", userId: USER }));
        const membership = await harness.run(
            async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: "org_1", role: "member", userId: USER }),
        );

        await record({ costMicrodollars: 30, replyKey: "as-member", threadId, tokens: 3 });
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("member", membership);
        });
        await record({ costMicrodollars: 50, replyKey: "after-revoked", threadId, tokens: 5 });
        // A project a forward or side question read before the revocation is checked again when the record lands.
        await record({ costMicrodollars: 20, replyKey: "read-before-revoked", threadAttribution: { projectKey: projectId }, threadId, tokens: 2 });

        // Only the reply recorded while a member is under the project; the others count in the total alone.
        expect(await projectTotals(USER)).toStrictEqual({ [projectId]: { costMicrodollars: 30, replies: 1, tokens: 3 } });
    });

    it("writes no marker rows beyond the reply's own key when it records a reply first", async () => {
        const alpha = await insertThread(USER, "Alpha");

        await record({ replyKey: "first-record", threadId: alpha.threadId });

        const keys = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.usageReplies.findMany({ where: { userId: USER } });

            return page.map((row: { replyKey: string }) => row.replyKey);
        });

        expect(keys).toStrictEqual(["first-record"]);
    });
});

describe("usage by project: the views", () => {
    interface Totals {
        costMicrodollars: number;
        replies: number;
        tokens: number;
    }

    interface ProjectBreakdown {
        noProject: Totals;
        otherProjects?: Totals;
        projects: (Totals & { projectKey: string; title?: string })[];
        total: Totals;
        truncated: boolean;
    }

    const projectBreakdown = async (userId: string, fromDate: string): Promise<ProjectBreakdown> =>
        (await as(userId).query(getProjectBreakdown as never, { fromDate } as never)) as ProjectBreakdown;

    const projectUsage = async (userId: string, projectId: string, fromDate: string): Promise<Totals> => {
        const { truncated, ...totals } = (await as(userId).query(getProjectUsage as never, { fromDate, projectId } as never)) as Totals & {
            truncated: boolean;
        };

        expect(truncated).toBe(false);

        return totals;
    };

    it("shows two threads in two projects as separate totals that add up to the overall total", async () => {
        const alpha = await insertThread(USER, "Alpha");
        const beta = await insertThread(USER, "Beta");
        const loose = await insertThread(USER);

        await record({ costMicrodollars: 300, threadId: alpha.threadId, tokens: 30 });
        await record({ costMicrodollars: 200, skillKey: "sk_1", skillName: "/writer", threadId: alpha.threadId, tokens: 20 });
        await record({ costMicrodollars: 100, date: "2026-09-21", threadId: beta.threadId, tokens: 10 });
        await record({ costMicrodollars: 7, threadId: loose.threadId, tokens: 1 });
        await record({ costMicrodollars: 3, tokens: 1 });

        const result = await projectBreakdown(USER, "2026-09-01");

        expect(result.projects).toStrictEqual([
            { costMicrodollars: 500, projectKey: alpha.projectId, replies: 2, title: "Alpha", tokens: 50 },
            { costMicrodollars: 100, projectKey: beta.projectId, replies: 1, title: "Beta", tokens: 10 },
        ]);
        expect(result.noProject).toStrictEqual({ costMicrodollars: 10, replies: 2, tokens: 2 });
        expect(result.total).toStrictEqual({ costMicrodollars: 610, replies: 5, tokens: 62 });

        const sum = [...result.projects, result.noProject].reduce((total, row) => total + row.costMicrodollars, 0);

        expect(sum).toBe(result.total.costMicrodollars);
        expect(await projectUsage(USER, alpha.projectId!, "2026-09-01")).toStrictEqual({ costMicrodollars: 500, replies: 2, tokens: 50 });
        expect(await projectUsage(USER, beta.projectId!, "2026-09-21")).toStrictEqual({ costMicrodollars: 100, replies: 1, tokens: 10 });

        // The skill breakdown is unchanged by the project rows.
        const skills = await breakdown(USER, "2026-09-01");

        expect(skills.skills.reduce((total, skill) => total + skill.costMicrodollars, 0)).toBe(610);
    });

    it("shows a user only their own project usage", async () => {
        const alpha = await insertThread(USER, "Alpha");

        await record({ threadId: alpha.threadId });

        expect(await projectUsage(OTHER, alpha.projectId!, "2026-09-01")).toStrictEqual({ costMicrodollars: 0, replies: 0, tokens: 0 });
        const theirs = await projectBreakdown(OTHER, "2026-09-01");

        expect(theirs.projects).toStrictEqual([]);
    });

    it("says when a project's period held more rows than one read sums", async () => {
        const alpha = await insertThread(USER, "Alpha");

        await harness.run(async (ctx: any) => {
            for (let day = 0; day <= 53 * 7 * 2; day += 1) {
                const date = new Date(Date.UTC(2025, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);

                await ctx.db.insert("usageDaily", {
                    costMicrodollars: 1,
                    date,
                    projectKey: alpha.projectId,
                    replies: 1,
                    skillKey: "__project__",
                    tokens: 1,
                    updatedAt: 1,
                    userId: USER,
                });
            }
        });

        const result = (await as(USER).query(getProjectUsage as never, { fromDate: "2025-01-01", projectId: alpha.projectId } as never)) as {
            costMicrodollars: number;
            truncated: boolean;
        };

        expect(result.truncated).toBe(true);
        expect(result.costMicrodollars).toBe(53 * 7 * 2);
    });

    it("sums the projects over the days the total covers, so they never exceed it when the total is cut short", async () => {
        const alpha = await insertThread(USER, "Alpha");

        await harness.run(async (ctx: any) => {
            const days = 53 * 7 * 2 + 3;

            for (let day = 0; day < days; day += 1) {
                const date = new Date(Date.UTC(2025, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
                const row = { costMicrodollars: 1, date, replies: 1, tokens: 1, updatedAt: 1, userId: USER };

                await ctx.db.insert("usageDaily", { ...row, skillKey: "__total__" });
                await ctx.db.insert("usageDaily", { ...row, projectKey: alpha.projectId, skillKey: "__project__" });
            }
        });

        const result = await projectBreakdown(USER, "2025-01-01");

        expect(result.truncated).toBe(true);
        expect(result.projects[0]!.costMicrodollars).toBe(result.total.costMicrodollars);
        expect(result.noProject.costMicrodollars).toBe(0);
    });

    it("names the 100 costliest projects and sums the rest as other projects, still adding up to the total", async () => {
        const projectIds: string[] = [];

        for (let index = 0; index < 101; index += 1) {
            const { projectId } = await insertThread(USER, `P${String(index)}`);

            projectIds.push(projectId!);
        }

        await harness.run(async (ctx: any) => {
            const row = { date: "2026-09-20", replies: 1, tokens: 1, updatedAt: 1, userId: USER };

            // The first project costs the most and the last the least, so the last is the one past the cap.
            for (const [index, projectKey] of projectIds.entries()) {
                await ctx.db.insert("usageDaily", { ...row, costMicrodollars: 200 - index, projectKey, skillKey: "__project__" });
            }

            const spent = projectIds.reduce((sum, _id, index) => sum + 200 - index, 0);

            await ctx.db.insert("usageDaily", { ...row, costMicrodollars: spent + 5, replies: 102, skillKey: "__total__", tokens: 102 });
        });

        const result = await projectBreakdown(USER, "2026-09-01");

        expect(result.projects).toHaveLength(100);
        expect(result.projects.every((project) => project.title !== undefined)).toBe(true);
        expect(result.projects.map((project) => project.projectKey)).not.toContain(projectIds[100]);
        expect(result.otherProjects).toStrictEqual({ costMicrodollars: 100, replies: 1, tokens: 1 });
        expect(result.noProject).toStrictEqual({ costMicrodollars: 5, replies: 1, tokens: 1 });
    });

    it("names a teammate's project in an organization the caller belongs to", async () => {
        const projectId = await harness.run(
            async (ctx: any) => await ctx.db.insert("projects", { createdAt: 1, organizationId: "org_team", title: "Team", userId: OTHER }),
        );

        await harness.run(async (ctx: any) => {
            const row = { costMicrodollars: 40, date: "2026-09-20", replies: 2, tokens: 4, updatedAt: 1, userId: USER };

            await ctx.db.insert("member", { createdAt: 0, organizationId: "org_team", role: "member", userId: USER });
            await ctx.db.insert("usageDaily", { ...row, skillKey: "__total__" });
            await ctx.db.insert("usageDaily", { ...row, projectKey: projectId, skillKey: "__project__" });
        });

        const result = await projectBreakdown(USER, "2026-09-01");

        expect(result.projects).toMatchObject([{ projectKey: projectId, title: "Team" }]);
    });

    it("lists a project the caller can no longer open with its totals but without its title", async () => {
        const projectId = await harness.run(
            async (ctx: any) => await ctx.db.insert("projects", { createdAt: 1, organizationId: "org_left", title: "Secret", userId: OTHER }),
        );

        await harness.run(async (ctx: any) => {
            const row = { costMicrodollars: 40, date: "2026-09-20", replies: 2, tokens: 4, updatedAt: 1, userId: USER };

            await ctx.db.insert("usageDaily", { ...row, skillKey: "__total__" });
            await ctx.db.insert("usageDaily", { ...row, projectKey: projectId, skillKey: "__project__" });
        });

        const result = await projectBreakdown(USER, "2026-09-01");

        expect(result.projects).toStrictEqual([{ costMicrodollars: 40, projectKey: projectId, replies: 2, tokens: 4 }]);
    });

    it("keeps every day of a read at exactly its limit, and leaves out the day a cut read reached only in part", async () => {
        const projectKeys: string[] = [];

        for (const title of ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8"]) {
            const { projectId } = await insertThread(USER, title);

            projectKeys.push(projectId!);
        }

        const dayKey = (day: number): string => new Date(Date.UTC(2025, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
        const seedDay = async (date: string, keys: ReadonlyArray<string>): Promise<void> =>
            await harness.run(async (ctx: any) => {
                const row = { date, replies: 1, tokens: 1, updatedAt: 1, userId: USER };

                await ctx.db.insert("usageDaily", { ...row, costMicrodollars: keys.length, replies: keys.length, skillKey: "__total__", tokens: keys.length });

                for (const projectKey of keys) {
                    await ctx.db.insert("usageDaily", { ...row, costMicrodollars: 1, projectKey, skillKey: "__project__" });
                }
            });

        // Eight project rows a day for 500 days: 4000 rows, the project read's whole limit, and 500 totals, within theirs.
        const days = 4000 / projectKeys.length;

        for (let day = 0; day < days; day += 1) {
            await seedDay(dayKey(day), projectKeys);
        }

        const full = await projectBreakdown(USER, "2024-12-01");

        expect(full.truncated).toBe(false);
        expect(full.total.costMicrodollars).toBe(4000);
        expect(full.projects.map((project) => project.costMicrodollars)).toStrictEqual(projectKeys.map(() => days));
        expect(full.noProject).toStrictEqual({ costMicrodollars: 0, replies: 0, tokens: 0 });
        expect(full.total.tokens).toBe(days * projectKeys.length);
        expect(full.projects.reduce((sum, project) => sum + project.tokens, 0)).toBe(full.total.tokens);

        // One project row more, on a new oldest day: the read is cut, and its oldest kept day may be partial, so both that
        // day and the older one are left out of the projects and the total alike — never moved into "No project".
        await seedDay(dayKey(-1), [projectKeys[0]!]);

        const cut = await projectBreakdown(USER, "2024-12-01");

        expect(cut.truncated).toBe(true);
        expect(cut.noProject).toStrictEqual({ costMicrodollars: 0, replies: 0, tokens: 0 });
        expect(cut.total.costMicrodollars).toBe((days - 1) * projectKeys.length);
        expect(cut.total.tokens).toBe((days - 1) * projectKeys.length);
        expect(cut.projects.reduce((sum, project) => sum + project.tokens, 0)).toBe(cut.total.tokens);
    });
});
