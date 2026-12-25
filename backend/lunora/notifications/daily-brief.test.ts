/**
 * The daily brief is billed only for a summary the model actually wrote: a
 * failed model call still delivers the plain counts, uncharged.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { createRatelimit } from "../lib/rate-limiter";
import schema from "../schema";
import { LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import { chargeDailyBrief, claimDailyBrief, loadDailyBriefInputs, runDailyBrief } from "./daily-brief";
import { checkBriefEligibility, nextBriefRunAt } from "./daily-brief-logic";

const policyReads = vi.hoisted(() => [] as string[]);

vi.mock("../auth/lib/run-settings", async (importOriginal) => {
    const original = await importOriginal<typeof import("../auth/lib/run-settings")>();

    return {
        ...original,
        readRunPolicy: async (...args: Parameters<typeof original.readRunPolicy>) => {
            policyReads.push(String(args[2]));

            return await original.readRunPolicy(...args);
        },
    };
});

const { generateText, registry, users } = vi.hoisted(() => {
    return { generateText: vi.fn(), registry: new Map<string, unknown>(), users: new Set<string>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});

// The user's model filters are not what this suite drives: none are set.
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});

vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            return {};
        },
    };
});

// `user` is a `.global()` (D1) table the in-memory harness cannot write.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => (users.has(userId) ? { _id: userId } : null),
    };
});

const USER = "user-a";
// 07:30 UTC — inside the brief's local-morning window for a UTC user.
const NOW = Date.UTC(2026, 8, 25, 7, 30);

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const remainingRuns = async (): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const { remaining } = await createRatelimit("tasks/dailyRuns:free", ctx.db as never).getRemaining(USER);

        return remaining;
    });

const briefs = async (): Promise<{ body?: string; type: string }[]> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("notifications").collect();

        return rows.filter((row: any) => row.type === "daily_brief");
    });

type BriefInputsRead = {
    events: { title: string; type: string }[];
    needsYou: { kind: string; title: string }[];
    running: { kind: string; title: string }[];
    threads: string[];
};

const inputsSince = async (since: number): Promise<BriefInputsRead> =>
    await harness.run(
        async (ctx: any) =>
            await (loadDailyBriefInputs as unknown as { handler: (ctx: unknown, args: unknown) => Promise<BriefInputsRead> }).handler(ctx, {
                since,
                userId: USER,
            }),
    );

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "notifications_daily_brief", await import("./daily-brief"));
});

beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    users.add(USER);
    harness = lunoraTest(schema as never);

    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { dailyBriefEnabled: true, timezone: "UTC", userId: USER });
        await ctx.db.insert("dailyBriefState", { lastActiveAt: NOW - 60_000, userId: USER });
        await ctx.db.insert("notifications", { createdAt: NOW - 3_600_000, outcome: "success", title: "Nightly report", type: "task", userId: USER });
    });
});

afterEach(() => {
    harness.close();
    users.clear();
    policyReads.length = 0;
    generateText.mockReset();
    vi.useRealTimers();
});

describe("daily brief billing", () => {
    it("does not charge when the model call fails, and still writes the counts", async () => {
        generateText.mockRejectedValue(new Error("model down"));

        const before = await remainingRuns();

        await harness.action(async (ctx: any) => await ctx.runAction(runDailyBrief, { userId: USER }));

        expect(await remainingRuns()).toBe(before);
        await expect(briefs()).resolves.toHaveLength(1);
    });

    it("charges once for a summary the model wrote (control)", async () => {
        generateText.mockResolvedValue({ text: "One task finished overnight." });

        const before = await remainingRuns();

        await harness.action(async (ctx: any) => await ctx.runAction(runDailyBrief, { userId: USER }));

        expect(await remainingRuns()).toBe(before - 1);
        const [brief] = await briefs();

        expect(brief?.body).toBe("One task finished overnight.");
    });

    it("checkOnly consumes nothing", async () => {
        const before = await remainingRuns();

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(chargeDailyBrief, { checkOnly: true, userId: USER }))).resolves.toBe("charged");
        expect(await remainingRuns()).toBe(before);
    });
});

describe("the summarizer's input", () => {
    it("names a notification of a chat locked after it was written by the generic title only", async () => {
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { status: "regular", title: "Salary", updatedAt: NOW, userId: USER });

            await ctx.db.insert("notifications", { createdAt: NOW - 1000, link: `/chat/${threadId}`, title: "Salary", type: "task", userId: USER });
            await ctx.db.patch("threads", threadId, { lockedAt: NOW });
        });

        const { events } = await inputsSince(NOW - 60_000);

        expect(events).toEqual([{ title: LOCKED_THREAD_TITLE, type: "task" }]);
        expect(JSON.stringify(events)).not.toContain("Salary");
    });

    it("keeps the title of a notification linked to a chat that is not locked", async () => {
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { status: "regular", title: "Plans", updatedAt: NOW, userId: USER });

            await ctx.db.insert("notifications", { createdAt: NOW - 1000, link: `/chat/${threadId}`, title: "Plans", type: "task", userId: USER });
        });

        const { events } = await inputsSince(NOW - 60_000);

        expect(events).toContainEqual({ title: "Plans", type: "task" });
    });
});

describe("a claim outside the morning window", () => {
    const HOUR = 60 * 60 * 1000;
    // 13:00 UTC: past the 06:00-11:00 window, so the job is late.
    const LATE = Date.UTC(2026, 8, 25, 13, 0);

    const claim = async (): Promise<{ claimed: boolean; reason?: string }> =>
        await harness.run(async (ctx: any) => await ctx.runMutation(claimDailyBrief, { userId: USER }));

    const state = async () => await harness.run(async (ctx: any) => await ctx.db.dailyBriefState.findFirst({ where: { userId: USER } }));

    // Nothing else schedules in these tests, and a by-reference job carries no path in the harness.
    const briefJobs = () => harness.scheduler.list().filter((job) => job.args.userId === USER);

    beforeEach(() => {
        vi.setSystemTime(LATE);
    });

    it("books exactly one job at the next local morning", async () => {
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.dailyBriefState.findFirst({ where: { userId: USER } });

            await ctx.db.patch("dailyBriefState", row._id, { lastActiveAt: LATE - HOUR });
        });

        await expect(claim()).resolves.toEqual({ claimed: false, reason: "outside_window" });

        const expected = nextBriefRunAt(LATE, "UTC", USER);
        const jobs = briefJobs();
        const row = await state();

        expect(jobs).toHaveLength(1);
        expect(jobs[0]?.scheduledFor).toBe(expected);
        expect(row).toMatchObject({ scheduledFor: expected, scheduledJobId: jobs[0]?.id });
        expect(new Date(expected).getUTCHours()).toBe(7);
        expect(new Date(expected).getUTCDate()).toBe(26);
    });

    it("books a time that is strictly later and passes eligibility in the same zone", async () => {
        for (const zone of ["UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata", "Pacific/Auckland"]) {
            for (let hour = 0; hour < 24; hour += 1) {
                const now = Date.UTC(2026, 2, 28, hour, 17);
                const next = nextBriefRunAt(now, zone, USER);

                expect(next).toBeGreaterThan(now);
                expect(
                    checkBriefEligibility({ enabled: true, lastActiveAt: next - HOUR, lastRunLocalDay: undefined, now: next, timeZone: zone }),
                ).toMatchObject({
                    eligible: true,
                });
            }
        }
    });

    it("still clears the pending job when the user disabled the brief", async () => {
        await harness.run(async (ctx: any) => {
            const settings = await ctx.db.userSettings.findFirst({ where: { userId: USER } });
            const row = await ctx.db.dailyBriefState.findFirst({ where: { userId: USER } });

            await ctx.db.patch("userSettings", settings._id, { dailyBriefEnabled: false });
            await ctx.db.patch("dailyBriefState", row._id, { lastActiveAt: LATE - HOUR, scheduledFor: LATE - 1000, scheduledJobId: "job-old" });
        });

        await expect(claim()).resolves.toEqual({ claimed: false, reason: "disabled" });
        expect(briefJobs()).toHaveLength(0);
        const row = await state();

        expect(row.scheduledFor).toBeUndefined();
        expect(row.scheduledJobId).toBeUndefined();
    });

    it("still clears the pending job when the user is inactive", async () => {
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.dailyBriefState.findFirst({ where: { userId: USER } });

            await ctx.db.patch("dailyBriefState", row._id, { lastActiveAt: LATE - 3 * 24 * HOUR, scheduledFor: LATE - 1000, scheduledJobId: "job-old" });
        });

        await expect(claim()).resolves.toEqual({ claimed: false, reason: "inactive" });
        expect(briefJobs()).toHaveLength(0);
        const row = await state();

        expect(row.scheduledFor).toBeUndefined();
        expect(row.scheduledJobId).toBeUndefined();
    });

    it("books nothing when activity already scheduled a later job", async () => {
        const later = nextBriefRunAt(LATE, "UTC", USER);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.dailyBriefState.findFirst({ where: { userId: USER } });

            await ctx.db.patch("dailyBriefState", row._id, { lastActiveAt: LATE - HOUR, scheduledFor: later, scheduledJobId: "job-later" });
        });

        await expect(claim()).resolves.toEqual({ claimed: false, reason: "outside_window" });
        expect(briefJobs()).toHaveLength(0);
        expect(await state()).toMatchObject({ scheduledFor: later, scheduledJobId: "job-later" });
    });
});

describe("what an organization that limits models owns", () => {
    const ORG = "org-1";
    const LIST = JSON.stringify({ models: { allowed: ["some/model"] }, schemaVersion: 1 });
    const NO_LIST = JSON.stringify({ permissionCap: "ask", schemaVersion: 1 });

    const inputs = async (since = NOW - 60_000) => await inputsSince(since);

    /** The user is a member of ORG, whose policy is `document` (none: no row). */
    const joinOrganization = async (document?: string) =>
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: USER });

            if (document !== undefined) {
                await ctx.db.insert("organizationPolicies", { document, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: NOW });
            }
        });

    /** A personal chat, an organization chat, an organization task and a running sub-agent of the organization chat, each with a notification. */
    const seedContent = async () =>
        await harness.run(async (ctx: any) => {
            const personal = await ctx.db.insert("threads", { status: "regular", title: "Personal plans", updatedAt: NOW - 10, userId: USER });
            const filed = await ctx.db.insert("threads", { organizationId: ORG, status: "regular", title: "Acme merger", updatedAt: NOW - 20, userId: USER });

            await ctx.db.insert("tasks", {
                createdAt: NOW,
                instructions: "i",
                nextRunAt: NOW,
                organizationId: ORG,
                status: "running",
                title: "Acme audit",
                updatedAt: NOW,
                userId: USER,
            });
            await ctx.db.insert("subAgentRuns", {
                createdAt: NOW,
                depth: 1,
                dispatchedBy: "lead",
                organizationId: ORG,
                parentThreadId: filed,
                status: "running",
                task: "Acme diligence",
                updatedAt: NOW,
                userId: USER,
            });
            await ctx.db.insert("notifications", { createdAt: NOW - 500, link: `/chat/${filed}`, title: "Acme merger", type: "task", userId: USER });
            await ctx.db.insert("notifications", { createdAt: NOW - 400, link: `/chat/${personal}`, title: "Personal plans", type: "task", userId: USER });
            await ctx.db.insert("notifications", { createdAt: NOW - 300, link: "/tasks", title: "Acme audit", type: "task", userId: USER });
        });

    const everything = (result: BriefInputsRead): string => JSON.stringify(result);

    it("leaves out the titles of its chats, tasks, runs and notifications when it lists models", async () => {
        await seedContent();
        await joinOrganization(LIST);

        const result = await inputs();

        expect(everything(result)).not.toContain("Acme");
        expect(result.threads).toEqual(["Personal plans"]);
        expect(result.events).toEqual([{ title: "Personal plans", type: "task" }]);
        expect(result.running).toEqual([]);
    });

    it("leaves out a task saved by a sign-in that could not be placed when an organization of the person lists models, and keeps it otherwise", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("tasks", {
                createdAt: NOW,
                instructions: "i",
                nextRunAt: NOW,
                organizationUnknown: true,
                status: "running",
                title: "Unplaced job",
                updatedAt: NOW,
                userId: USER,
            });
        });
        await joinOrganization(LIST);

        expect(everything(await inputs())).not.toContain("Unplaced job");

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.organizationPolicies.findFirst({ where: { organizationId: ORG } });

            await ctx.db.delete("organizationPolicies", row._id);
        });

        expect(everything(await inputs())).toContain("Unplaced job");
    });

    it("leaves out what it owns when its policy cannot be read", async () => {
        await seedContent();
        await joinOrganization("{not json");

        expect(everything(await inputs())).not.toContain("Acme");
    });

    it("keeps everything for an organization that lists no models, and for one with no policy", async () => {
        await seedContent();
        await joinOrganization(NO_LIST);

        const kept = everything(await inputs());

        expect(kept).toContain("Acme merger");
        expect(kept).toContain("Acme audit");
        expect(kept).toContain("Acme diligence");
        // One read of the organization's policy, however many items name it.
        expect(policyReads).toEqual([ORG]);

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.organizationPolicies.findFirst({ where: { organizationId: ORG } });

            await ctx.db.delete("organizationPolicies", row._id);
        });

        expect(everything(await inputs())).toContain("Acme merger");
    });

    it("reads no policy for a person whose brief names no organization (one membership read, for the unlinked notification)", async () => {
        const result = await inputs(NOW - 7_200_000);

        expect(result.events).toEqual([{ outcome: "success", title: "Nightly report", type: "task" }]);
        expect(policyReads).toEqual([]);
    });

    it("leaves out a notification that names no chat when the person belongs to an organization that lists models, and not otherwise", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("notifications", { createdAt: NOW - 200, title: "Quarterly numbers", type: "trigger", userId: USER });
        });

        expect(everything(await inputs(NOW - 7_200_000))).toContain("Quarterly numbers");

        await joinOrganization(LIST);

        const result = await inputs(NOW - 7_200_000);

        expect(everything(result)).not.toContain("Quarterly numbers");
        expect(everything(result)).not.toContain("Nightly report");
    });

    it("leaves out a notification of a chat that is gone, and a coding agent with no chat, when the person belongs to an organization that lists models", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("notifications", {
                createdAt: NOW - 200,
                link: "/chat/k17a1b2c3d4e5f6g7h8j9k0m1n2p3q4r",
                title: "Gone chat",
                type: "task",
                userId: USER,
            });
            await ctx.db.insert("codingAgentRuns", {
                agent: "claude_code",
                createdAt: NOW,
                log: "",
                openPr: false,
                prompt: "Fix the Acme build",
                repoUrl: "https://github.com/acme/app",
                status: "running",
                updatedAt: NOW,
                userId: USER,
            });
        });

        const before = everything(await inputs());

        expect(before).toContain("Gone chat");
        expect(before).toContain("Fix the Acme build");

        await joinOrganization(LIST);

        const after = everything(await inputs());

        expect(after).not.toContain("Gone chat");
        expect(after).not.toContain("Fix the Acme build");
    });

    it("keeps a notification that names no subject when the person belongs to an organization that lists models", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("notifications", { createdAt: NOW - 200, title: "Usage at 80%", type: "usage_alert", userId: USER });
        });
        await joinOrganization(LIST);

        const { events } = await inputs();

        expect(events).toContainEqual({ title: "Usage at 80%", type: "usage_alert" });
    });

    it("judges the policy by the person's own membership: one who left it is no longer held to it", async () => {
        await seedContent();
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("organizationPolicies", { document: LIST, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: NOW }),
        );

        expect(everything(await inputs())).toContain("Acme merger");
    });
});
