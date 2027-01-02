/**
 * What deletes an archived chat, and everything that must not. Each line of the owner's safety rules has its test here; the pull
 * request lists them by name. `runSweep` is one housekeeping pass with the delete jobs it scheduled.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { beginFollowupDispatch } from "../agent/followup-suggestions";
import { beginTitleDispatch } from "../agent/thread-title";
import { takeRememberDispatch } from "../memory/remember-dispatch";
import { deleteAllForThreadIdAsync } from "../agent/threads";
import schema from "../schema";
import {
    archivedChat,
    chooseWindow,
    DAY,
    getRow,
    type Harness,
    insert,
    joinOrganization,
    KEEPERS,
    ORG,
    OWNER,
    patch,
    START,
    storePolicy,
} from "./archive-retention.fixture";
import { deleteAnnouncedChat, RETENTION_DELETE_BATCH, RETENTION_NOTICE_LINK, sweepArchivedChats } from "./archive-retention-sweep";

const faults = vi.hoisted(() => {
    return { membership: false, notice: false };
});

// The harness has no shard of its own: the sweep needs to know whose it runs on.
vi.mock("../lib/shard-context", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/shard-context")>()), currentUserShard: () => "user-owner", servesUser: () => true };
});

vi.mock("../notifications/notify", async (importOriginal) => {
    const original = await importOriginal<typeof import("../notifications/notify")>();

    return { ...original, notify: async (...args: Parameters<typeof original.notify>) => (faults.notice ? null : await original.notify(...args)) };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    const original = await importOriginal<typeof import("../auth/lib/better-auth-queries")>();

    return {
        ...original,
        getMemberByOrganizationAndUser: async (...args: Parameters<typeof original.getMemberByOrganizationAndUser>) => {
            if (faults.membership) {
                throw new Error("D1 is unavailable");
            }

            return await original.getMemberByOrganizationAndUser(...args);
        },
    };
});

let harness: Harness;

beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    faults.membership = false;
    faults.notice = false;
    harness.close();
    vi.useRealTimers();
});

type DeleteArgs = { rowId: string; threadId: string };

/** The delete jobs scheduled and not yet run. */
const deleteJobs = (): DeleteArgs[] =>
    harness.scheduler
        .list()
        .map((job) => job.args as Partial<DeleteArgs>)
        .filter((args): args is DeleteArgs => args.rowId !== undefined && args.threadId !== undefined);

const sweepOnly = async (): Promise<DeleteArgs[]> => {
    const before = deleteJobs().length;

    await harness.run(async (ctx: any) => await ctx.runMutation(sweepArchivedChats, {}));

    return deleteJobs().slice(before);
};

const runDelete = async (args: DeleteArgs): Promise<string> => await harness.run(async (ctx: any) => await ctx.runMutation(deleteAnnouncedChat, args));

/** One housekeeping pass and the delete jobs it scheduled. */
const runSweep = async (): Promise<string[]> => {
    const outcomes: string[] = [];

    const jobs = await sweepOnly();

    for (const args of jobs) {
        outcomes.push(await runDelete(args));
    }

    return outcomes;
};

const waitDays = (days: number): void => {
    vi.setSystemTime(Date.now() + days * DAY);
};

const isThere = async (threadId: string): Promise<boolean> => {
    const thread = await getRow(harness, "threads", threadId);

    return thread !== null && thread.deletingAt === undefined;
};

const notices = async (): Promise<{ body?: string; link?: string; title: string; type: string }[]> =>
    await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

/** The number each notice gave, oldest first. */
const announcedCounts = async (): Promise<string[]> => {
    const written = await notices();

    return written.map((notice) => notice.title);
};

const rows = async (): Promise<{ noticeAt?: number; state: string; threadId: string }[]> =>
    await harness.run(async (ctx: any) => await ctx.db.query("archivedChatRetention").collect());

/** Three weeks of daily housekeeping: long enough for a notice and its week, twice over. */
const sweepForThreeWeeks = async (): Promise<void> => {
    for (let day = 0; day < 21; day += 1) {
        await runSweep();
        waitDays(1);
    }
};

const inOrganization = { organizationId: ORG };
const orgPolicy = (archivedDays: number) => {
    return { retention: { archivedDays }, schemaVersion: 1 };
};

describe("off unless somebody turned it on", () => {
    it("default deletes nothing", async () => {
        const personal = await archivedChat(harness, "Personal", 4000);
        const work = await archivedChat(harness, "Work", 4000, inOrganization);

        await joinOrganization(harness);
        await sweepForThreeWeeks();

        expect(await isThere(personal)).toBe(true);
        expect(await isThere(work)).toBe(true);
        expect(await notices()).toStrictEqual([]);
        expect(await rows()).toStrictEqual([]);
    });

    it.each<[string, unknown, unknown]>([
        ["off", 0, START - DAY],
        ["a number of days that is not offered", 45, START - DAY],
        ["a negative number", -30, START - DAY],
        ["a window with no time it was chosen", 30, undefined],
    ])("a setting that holds %s deletes nothing", async (_name, days, changedAt) => {
        const threadId = await archivedChat(harness, "Old", 4000);

        await insert(harness, "userSettings", {
            deleteArchivedAfterDays: days,
            userId: OWNER,
            ...(changedAt !== undefined && { deleteArchivedChangedAt: changedAt }),
        });
        await sweepForThreeWeeks();

        expect(await isThere(threadId)).toBe(true);
        expect(await notices()).toStrictEqual([]);
    });
});

describe("the notice", () => {
    it("no notice, no delete", async () => {
        const threadId = await archivedChat(harness, "Old", 200);

        await chooseWindow(harness, 90, START - DAY);
        faults.notice = true;
        await sweepForThreeWeeks();

        expect(await isThere(threadId)).toBe(true);
        expect(await rows()).toStrictEqual([]);
    });

    it("names a number and leads to the archived chats, never a title", async () => {
        await archivedChat(harness, "Divorce lawyer", 200);
        await archivedChat(harness, "Payroll", 200);
        await chooseWindow(harness, 90, START - DAY);
        await runSweep();

        const [notice, ...others] = await notices();

        expect(others).toStrictEqual([]);
        expect(notice).toMatchObject({ link: RETENTION_NOTICE_LINK, title: "2", type: "archived_chats" });
        expect(JSON.stringify(notice)).not.toContain("Divorce");
        expect(JSON.stringify(notice)).not.toContain("Payroll");
    });

    it("deletes nothing until a full week after it, and then the chat with its messages", async () => {
        const threadId = await archivedChat(harness, "Old", 200);
        const fresh = await archivedChat(harness, "Fresh", 10);

        await chooseWindow(harness, 90, START - DAY);
        await runSweep();

        for (let day = 0; day < 6; day += 1) {
            waitDays(1);
            await runSweep();
            expect(await isThere(threadId), `day ${String(day + 1)}`).toBe(true);
        }

        waitDays(1);

        expect(await runSweep()).toStrictEqual(["deleted"]);
        expect(await getRow(harness, "threads", threadId)).toBeNull();
        expect(await harness.run(async (ctx: any) => await ctx.db.query("messages").collect())).toMatchObject([{ threadId: fresh }]);
        expect(await isThere(fresh)).toBe(true);
        expect(await rows()).toStrictEqual([]);
    });

    it("a job that comes early deletes nothing", async () => {
        const threadId = await archivedChat(harness, "Old", 200);

        await chooseWindow(harness, 90, START - DAY);
        await runSweep();
        waitDays(6.9);

        const [row] = (await rows()) as unknown as { _id: string }[];

        expect(await runDelete({ rowId: row?._id ?? "", threadId })).toBe("later");
        expect(await isThere(threadId)).toBe(true);
    });

    it("gives chats that become due later a notice and a week of their own", async () => {
        const first = await archivedChat(harness, "First", 200);
        const second = await archivedChat(harness, "Second", 87);

        await chooseWindow(harness, 90, START - DAY);
        await runSweep();
        waitDays(3);
        await runSweep();

        expect(await announcedCounts()).toStrictEqual(["1", "1"]);

        waitDays(4);
        await runSweep();

        expect(await isThere(first)).toBe(false);
        expect(await isThere(second)).toBe(true);

        waitDays(3);
        await runSweep();

        expect(await isThere(second)).toBe(false);
    });

    it("sends at most one notice a day", async () => {
        await chooseWindow(harness, 90, START - DAY);
        await archivedChat(harness, "First", 200);
        await runSweep();
        await archivedChat(harness, "Second", 200);
        vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
        await runSweep();

        expect(await notices()).toHaveLength(1);

        waitDays(1);
        await runSweep();

        expect(await notices()).toHaveLength(2);
    });

    it("does not act on a notice from before a long absence, and announces the chat again", async () => {
        const threadId = await archivedChat(harness, "Old", 200);

        await chooseWindow(harness, 90, START - DAY);
        await runSweep();
        waitDays(60);
        await runSweep();

        expect(await isThere(threadId)).toBe(true);
        expect(await notices()).toHaveLength(2);
    });
});

describe("a changed setting", () => {
    it("setting switched off between notice and sweep", async () => {
        const threadId = await archivedChat(harness, "Old", 200);
        const settingsId = await chooseWindow(harness, 90, START - DAY);

        await runSweep();
        waitDays(7);
        await patch(harness, "userSettings", settingsId, { deleteArchivedAfterDays: 0, deleteArchivedChangedAt: Date.now() });

        expect(await runSweep()).toStrictEqual(["kept"]);
        expect(await isThere(threadId)).toBe(true);
    });

    it("setting switched off between scan and delete", async () => {
        const threadId = await archivedChat(harness, "Old", 200);
        const settingsId = await chooseWindow(harness, 90, START - DAY);

        await runSweep();
        waitDays(7);

        const [job] = await sweepOnly();

        await patch(harness, "userSettings", settingsId, { deleteArchivedAfterDays: 0, deleteArchivedChangedAt: Date.now() });

        expect(await runDelete(job as DeleteArgs)).toBe("kept");
        expect(await isThere(threadId)).toBe(true);
    });

    it("switched off and on again needs a new notice and a new week", async () => {
        const threadId = await archivedChat(harness, "Old", 200);
        const settingsId = await chooseWindow(harness, 90, START - DAY);

        await runSweep();
        waitDays(6);
        await patch(harness, "userSettings", settingsId, { deleteArchivedAfterDays: 0, deleteArchivedChangedAt: Date.now() });
        await patch(harness, "userSettings", settingsId, { deleteArchivedAfterDays: 90, deleteArchivedChangedAt: Date.now() });
        waitDays(1);
        await runSweep();

        expect(await isThere(threadId)).toBe(true);

        for (let day = 0; day < 6; day += 1) {
            waitDays(1);
            await runSweep();
        }

        expect(await isThere(threadId)).toBe(true);
        expect(await notices()).toHaveLength(2);

        waitDays(2);
        await runSweep();

        expect(await isThere(threadId)).toBe(false);
    });

    it("a shorter window needs a notice of its own, for chats already announced too", async () => {
        const settingsId = await chooseWindow(harness, 365, START - DAY);
        const announced = await archivedChat(harness, "Very old", 400);
        const newlyDue = await archivedChat(harness, "Old", 50);

        await runSweep();
        waitDays(5);
        await patch(harness, "userSettings", settingsId, { deleteArchivedAfterDays: 30, deleteArchivedChangedAt: Date.now() });
        waitDays(2);
        await runSweep();

        expect(await isThere(announced)).toBe(true);
        expect(await isThere(newlyDue)).toBe(true);

        waitDays(6);
        await runSweep();

        expect(await isThere(announced)).toBe(true);
        expect(await isThere(newlyDue)).toBe(true);
    });
});

describe("an organization's window", () => {
    it("deletes the organization's chats of a member after a notice and a week, and never a personal chat", async () => {
        const work = await archivedChat(harness, "Work", 200, inOrganization);
        const elsewhere = await archivedChat(harness, "Elsewhere", 200, { organizationId: "org-2" });
        const personal = await archivedChat(harness, "Personal", 4000);

        await joinOrganization(harness);
        await storePolicy(harness, orgPolicy(90), START - DAY);
        await runSweep();

        expect(await announcedCounts()).toStrictEqual(["1"]);
        expect(await isThere(work)).toBe(true);

        waitDays(7);
        await runSweep();

        expect(await isThere(work)).toBe(false);
        expect(await isThere(elsewhere)).toBe(true);
        expect(await isThere(personal)).toBe(true);
    });

    it("the shorter window wins for the organization's chats", async () => {
        const work = await archivedChat(harness, "Work", 50, inOrganization);
        const personal = await archivedChat(harness, "Personal", 50);

        await joinOrganization(harness);
        await storePolicy(harness, orgPolicy(30), START - DAY);
        await chooseWindow(harness, 365, START - DAY);
        await runSweep();
        waitDays(7);
        await runSweep();

        expect(await isThere(work)).toBe(false);
        expect(await isThere(personal)).toBe(true);
    });

    it("turned on or shortened by the organization, it needs a notice of its own", async () => {
        const work = await archivedChat(harness, "Work", 400, inOrganization);

        await joinOrganization(harness);
        await chooseWindow(harness, 365, START - DAY);
        await runSweep();
        waitDays(6);
        await storePolicy(harness, orgPolicy(30), Date.now());
        waitDays(1);
        await runSweep();

        expect(await isThere(work)).toBe(true);
    });

    it("policy unreadable deletes nothing", async () => {
        const work = await archivedChat(harness, "Work", 4000, inOrganization);

        await joinOrganization(harness);
        await storePolicy(harness, "{ not json", START - DAY);
        // The person's own window does not stand in for a policy nobody can read.
        await chooseWindow(harness, 30, START - DAY);
        await sweepForThreeWeeks();

        expect(await isThere(work)).toBe(true);
        expect(await notices()).toStrictEqual([]);
    });

    it("policy that became unreadable after the notice deletes nothing", async () => {
        const work = await archivedChat(harness, "Work", 200, inOrganization);

        await joinOrganization(harness);

        const policyId = await storePolicy(harness, orgPolicy(90), START - DAY);

        await runSweep();
        waitDays(7);
        await patch(harness, "organizationPolicies", policyId, { document: JSON.stringify({ retention: { archivedDays: 90 }, schemaVersion: 1, stray: 1 }) });
        await runSweep();

        expect(await isThere(work)).toBe(true);
    });

    it("a membership lookup that fails deletes nothing", async () => {
        const work = await archivedChat(harness, "Work", 200, inOrganization);

        await joinOrganization(harness);
        await storePolicy(harness, orgPolicy(90), START - DAY);
        await runSweep();
        waitDays(7);
        faults.membership = true;
        await runSweep();

        expect(await isThere(work)).toBe(true);
    });

    it("says nothing about the chats of a person who left it", async () => {
        const work = await archivedChat(harness, "Work", 4000, inOrganization);

        await storePolicy(harness, orgPolicy(30), START - DAY);
        await sweepForThreeWeeks();

        expect(await isThere(work)).toBe(true);
    });
});

describe("a chat that must stay", () => {
    it.each(KEEPERS)("is never announced and never deleted while it %s", async (_name, keep) => {
        const threadId = await archivedChat(harness, "Kept", 200);

        await chooseWindow(harness, 90, START - DAY);
        await keep(harness, threadId);
        // Its age alone must not be what saves it.
        await patch(harness, "threads", threadId, { updatedAt: START - 200 * DAY });
        await sweepForThreeWeeks();

        expect(await isThere(threadId)).toBe(true);
        expect(await notices()).toStrictEqual([]);
    });

    /** An announced chat whose week is over, and the job the sweep scheduled for it. */
    const scannedChat = async (): Promise<{ job: DeleteArgs; threadId: string }> => {
        const threadId = await archivedChat(harness, "Old", 200);

        await chooseWindow(harness, 90, START - DAY);
        await runSweep();
        waitDays(7);

        const [job] = await sweepOnly();

        return { job: job as DeleteArgs, threadId };
    };

    it("thread pinned between scan and delete", async () => {
        const { job, threadId } = await scannedChat();

        await patch(harness, "threads", threadId, { pinnedAt: Date.now() });

        expect(await runDelete(job)).toBe("kept");
        expect(await isThere(threadId)).toBe(true);
        expect(await rows()).toStrictEqual([]);
    });

    it.each(KEEPERS)("is re-checked by the deleting mutation: it %s since the scan", async (_name, keep) => {
        const { job, threadId } = await scannedChat();

        if (_name === "was kept by the person") {
            await harness.run(async (ctx: any) => await ctx.db.delete("archivedChatRetention", job.rowId));
        }

        await keep(harness, threadId);
        await patch(harness, "threads", threadId, { updatedAt: START - 200 * DAY });

        expect(await runDelete(job)).toBe("kept");
        expect(await isThere(threadId)).toBe(true);
    });

    it.each<[string, Record<string, unknown>]>([
        ["unarchived", { status: "active" }],
        ["unarchived and archived again", { archivedAt: START + 7 * DAY, updatedAt: START + 7 * DAY }],
        ["written in", { lastUserMessageAt: START + 7 * DAY }],
        ["answered", { lastReplyAt: START + 7 * DAY }],
        ["moved to another organization", { organizationId: ORG }],
        ["put in the trash", { deleted: true }],
    ])("is kept when it was %s since the scan", async (_name, fields) => {
        const { job, threadId } = await scannedChat();

        if (fields["organizationId"] !== undefined) {
            await joinOrganization(harness);
            await storePolicy(harness, "{ not json");
        }

        await patch(harness, "threads", threadId, fields);

        expect(await runDelete(job)).toBe("kept");
        expect(await isThere(threadId)).toBe(true);
    });

    const beginSuggestion = async (threadId: string) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(beginFollowupDispatch, { requestId: "reply-1", threadId }));

    // Each kind takes its claim the way its request does; the sweep asks the one question for all of them (`agent/model-requests.ts`).
    const beginRequest = {
        memory: async (threadId: string) => await harness.run(async (ctx: any) => await takeRememberDispatch(ctx, threadId, "prompt-1", 1)),
        suggestion: beginSuggestion,
        title: async (threadId: string) => await harness.run(async (ctx: any) => await ctx.runMutation(beginTitleDispatch, { requestId: "title-1", threadId })),
    };

    it.each(["suggestion", "title", "memory"] as const)("waits when a %s request is being sent for it, and goes with the next sweep", async (kind) => {
        const { job, threadId } = await scannedChat();

        expect(await beginRequest[kind](threadId)).toBeTruthy();

        expect(await runDelete(job)).toBe("later");
        expect(await isThere(threadId)).toBe(true);

        vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
        await runSweep();

        expect(await isThere(threadId)).toBe(false);
    });

    it.each(["suggestion", "title"] as const)("sends no %s request's messages to a model once the delete has begun", async (kind) => {
        const { job, threadId } = await scannedChat();

        expect(await runDelete(job)).toBe("deleted");
        expect(await beginRequest[kind](threadId)).toBeNull();
    });

    it("is left alone while the account is being deleted, which takes it with its own steps", async () => {
        const { job, threadId } = await scannedChat();

        await insert(harness, "gdprRequests", { createdAt: Date.now(), requestType: "deletion", status: "processing", updatedAt: Date.now(), userId: OWNER });

        expect(await runDelete(job)).toBe("kept");
        expect(await isThere(threadId)).toBe(true);
    });
});

describe("the delete itself", () => {
    it("takes a long chat in the same chain of pages as every other delete, and puts the delete on record", async () => {
        const threadId = await archivedChat(harness, "Long", 200);

        for (let index = 1; index <= 150; index += 1) {
            await insert(harness, "messages", {
                message: { content: "x", role: "user" },
                order: index,
                status: "success",
                stepOrder: 0,
                threadId,
                tool: false,
                userId: OWNER,
            });
        }

        await patch(harness, "threads", threadId, { lastUserMessageAt: START - 200 * DAY, updatedAt: START - 200 * DAY });
        await chooseWindow(harness, 90, START - DAY);
        await runSweep();
        waitDays(7);

        expect(await runSweep()).toStrictEqual(["deleted"]);
        expect(await getRow(harness, "threads", threadId)).toMatchObject({ deletingAt: Date.now() });

        const pages = () => harness.scheduler.list().filter((job) => (job.args as { messagesDone?: boolean }).messagesDone !== undefined);

        for (let ran = 0; ran < pages().length; ran += 1) {
            await harness.run(async (ctx: any) => await ctx.runMutation(deleteAllForThreadIdAsync, pages()[ran]?.args));
        }

        expect(await getRow(harness, "threads", threadId)).toBeNull();
        expect(await harness.run(async (ctx: any) => await ctx.db.query("messages").collect())).toStrictEqual([]);
        expect(
            await harness.run(async (ctx: any) => await ctx.db.documentHistory.findFirst({ where: { documentId: threadId, isDeleted: true } })),
        ).toMatchObject({
            attribution: { action: "delete", source: "retention" },
            userId: OWNER,
        });
    });
});

describe("the batch", () => {
    it("never deletes more than its batch in one sweep", async () => {
        await chooseWindow(harness, 90, START - DAY);

        for (let index = 0; index < RETENTION_DELETE_BATCH + 5; index += 1) {
            await archivedChat(harness, `Chat ${String(index)}`, 200);
        }

        await runSweep();
        waitDays(7);

        expect(await sweepOnly()).toHaveLength(RETENTION_DELETE_BATCH);
    });

    it("a chat whose delete keeps failing holds up no other", async () => {
        await chooseWindow(harness, 90, START - DAY);

        const total = RETENTION_DELETE_BATCH + 5;

        for (let index = 0; index < total; index += 1) {
            await archivedChat(harness, `Chat ${String(index)}`, 200);
        }

        await runSweep();
        waitDays(7);

        // None of the first batch's jobs gets anywhere.
        const first = await sweepOnly();

        vi.setSystemTime(Date.now() + 61 * 60 * 1000);

        const second = await sweepOnly();
        const tried = new Set([...first, ...second].map((job) => job.threadId));

        expect(tried.size).toBe(total);
    });

    it("stays inside the statements one call may spend on global tables, in the scan and in the delete", async () => {
        await joinOrganization(harness);
        await storePolicy(harness, orgPolicy(90), START - DAY);

        for (let index = 0; index < 270; index += 1) {
            await archivedChat(harness, `Chat ${String(index)}`, 200, inOrganization);
        }

        const { cost: scan } = await measureDb(async () => await sweepOnly());

        expect(await announcedCounts()).toStrictEqual(["200"]);
        // Two for the window's own check, two for the organization, three for each of the three pages (no chat is in a project).
        expect(scan.global, JSON.stringify(scan.byTable)).toBeLessThanOrEqual(20);

        waitDays(7);

        const [job] = await sweepOnly();
        const { cost: deletion } = await measureDb(async () => await runDelete(job as DeleteArgs));

        expect(deletion.global, JSON.stringify(deletion.byTable)).toBeLessThanOrEqual(20);
    });

    it("reads no archive, and no organization's rows but its policy, for a person who chose nothing", async () => {
        await joinOrganization(harness);
        await storePolicy(harness, { permissionCap: "ask", schemaVersion: 1 });
        await archivedChat(harness, "Work", 4000, inOrganization);

        const { cost } = await measureDb(async () => await sweepOnly());

        expect(cost.byTable).not.toHaveProperty("threads");
        expect(cost.global, JSON.stringify(cost.byTable)).toBe(2);
    });

    it("runs at most once an hour", async () => {
        const threadId = await archivedChat(harness, "Old", 200);

        await chooseWindow(harness, 90, START - DAY);
        await runSweep();
        waitDays(7);
        expect(await sweepOnly()).toHaveLength(1);
        expect(await sweepOnly()).toHaveLength(0);
        expect(await isThere(threadId)).toBe(true);
    });

    it("finds a due chat behind many that are not, in jobs of its own", async () => {
        await chooseWindow(harness, 90, START - DAY);

        const old = await archivedChat(harness, "Old", 200);
        const pinned = await archivedChat(harness, "Pinned", 200, { pinnedAt: 1 });

        // The scan goes from the newest row back.
        vi.setSystemTime(START + 1000);

        for (let index = 0; index < 520; index += 1) {
            await archivedChat(harness, `Fresh ${String(index)}`, 5);
        }

        await runSweep();

        const scan = harness.scheduler.list().find((job) => (job.args as { cursor?: string }).cursor !== undefined);
        const { continueArchivedScan } = await import("./archive-retention-sweep");

        expect(await notices()).toStrictEqual([]);
        expect(scan).toBeDefined();

        const goOn = async () => await harness.run(async (ctx: any) => await ctx.runMutation(continueArchivedScan, scan?.args));

        await goOn();

        expect(await rows()).toMatchObject([{ threadId: old }]);

        // The same job delivered again, with one more chat to announce by then: that one waits for the next scan and its notice.
        await patch(harness, "threads", pinned, { pinnedAt: null });
        await goOn();

        expect(await notices()).toHaveLength(1);
        expect(await rows()).toHaveLength(1);
    });
});
