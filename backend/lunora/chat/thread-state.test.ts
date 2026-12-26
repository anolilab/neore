/**
 * The owner's unread / snooze / "needs you" state on a thread: who may write it, what clears it, and who may read it.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { patchThread } from "../agent/table-writes";
import { getThread, updateThread } from "../agent/threads";
import schema from "../schema";
import { isSnoozeInRange, SNOOZE_MAX_MS, SNOOZE_NO_END } from "./lib/thread-state-logic";
import { COMPARISON_COLUMN_MODE_CODE } from "./lib/thread-permission-mode";
import { getEffectivePermissionMode, markThreadUnread, markThreadViewed, setThreadPermissionMode, snoozeThread, unsnoozeThread } from "./thread-state";
import { threadModeForApp } from "./tool-permissions";

const OWNER = "user-owner";
const GRANTEE = "user-grantee";
const STRANGER = "user-stranger";
const NOT_FOUND_PATTERN = /Thread not found/;
const DAY = 24 * 60 * 60 * 1000;

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, userId: context.auth.userId } : null,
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

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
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
let threadId: string;

const as = (userId: string) => harness.withIdentity({ userId });
const read = async (): Promise<any> => await harness.run(async (context: any) => await context.db.get("threads", threadId));

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await harness.run(
        async (context: any) =>
            await context.db.insert("threads", {
                awaitingInput: "approval",
                lastReplyAt: 2000,
                status: "active",
                title: "Shared",
                updatedAt: 111,
                userId: OWNER,
            }),
    );
});

describe("snooze range", () => {
    it("accepts a future time up to 366 days out and nothing else", () => {
        expect(isSnoozeInRange(1001, 1000)).toBe(true);
        expect(isSnoozeInRange(1000 + SNOOZE_MAX_MS, 1000)).toBe(true);
        expect(isSnoozeInRange(1000, 1000)).toBe(false);
        expect(isSnoozeInRange(500, 1000)).toBe(false);
        expect(isSnoozeInRange(1001 + SNOOZE_MAX_MS, 1000)).toBe(false);
        expect(isSnoozeInRange(NaN, 1000)).toBe(false);
        expect(isSnoozeInRange(Infinity, 1000)).toBe(false);
    });
});

describe("awaitingInput leaves with the pause", () => {
    it("is removed by patchThread when the thread goes back to running, and kept for other writes", async () => {
        await harness.run(async (context: any) => {
            await patchThread(context.db, threadId as never, { updatedAt: 5 });
        });
        const rowAfter83 = await read();

        expect(rowAfter83.awaitingInput).toBe("approval");

        await harness.run(async (context: any) => {
            await patchThread(context.db, threadId as never, { status: "running", updatedAt: 6 });
        });

        const row = await read();

        expect(row.status).toBe("running");
        expect(row.updatedAt).toBe(6);
        expect(row.awaitingInput).toBeUndefined();
        expect(row.lastReplyAt).toBe(2000);
    });

    it("is removed by updateThread going to running, and set by a run that pauses", async () => {
        await harness.run(
            async (context: any) => await context.runMutation(updateThread as never, { patch: { status: "running", updatedAt: 7 }, threadId } as never),
        );
        const rowAfter100 = await read();

        expect(rowAfter100.awaitingInput).toBeUndefined();

        await harness.run(
            async (context: any) =>
                await context.runMutation(updateThread as never, { patch: { awaitingInput: "question", status: "active", updatedAt: 8 }, threadId } as never),
        );

        const row = await read();

        expect(row).toMatchObject({ awaitingInput: "question", status: "active" });
    });
});

describe("a snoozed thread wakes early", () => {
    const SNOOZED_UNTIL = 9_000_000_000_000;

    // One row per write a run makes. `patchThread` owns the rule and `updateThread` delegates to it, so a row through each
    // proves both paths. A pause for the owner or a failure removes the snooze in the same write; anything else keeps it.
    it.each([
        ["an approval pause wakes it", "patchThread", { awaitingInput: "approval", status: "active", updatedAt: 9 }, false, true],
        ["a question pause wakes it", "updateThread", { awaitingInput: "question", status: "active", updatedAt: 9 }, false, true],
        ["a run that failed in place wakes it, though the thread goes back to active", "updateThread", { status: "active", updatedAt: 9 }, true, true],
        ["an ordinary write keeps the snooze", "patchThread", { updatedAt: 9 }, false, false],
        ["a finished reply keeps the snooze", "updateThread", { lastReplyAt: 3000, status: "active", updatedAt: 9 }, false, false],
    ] as const)("%s", async (_name, via, patch, failed, wakes) => {
        await harness.run(
            async (context: any) => await context.db.replace("threads", threadId, { snoozedUntil: SNOOZED_UNTIL, status: "running", userId: OWNER }),
        );

        await harness.run(async (context: any) => {
            if (via === "patchThread") {
                await patchThread(context.db, threadId as never, patch, { failed });
            } else {
                await context.runMutation(updateThread as never, { ...(failed && { failed }), patch, threadId } as never);
            }
        });

        const row = await read();

        expect(row).toMatchObject(patch);
        expect(row.snoozedUntil).toBe(wakes ? undefined : SNOOZED_UNTIL);
    });
});

describe("markThreadViewed", () => {
    it("stamps lastViewedAt for the owner without touching updatedAt, and only while a reply is unseen", async () => {
        const first: any = await as(OWNER).mutation(markThreadViewed as never, { threadId } as never);
        const viewed = await read();

        expect(first).toStrictEqual({ updated: true });
        expect(viewed.lastViewedAt).toBeGreaterThanOrEqual(2000);
        expect(viewed.updatedAt).toBe(111);

        const again: any = await as(OWNER).mutation(markThreadViewed as never, { threadId } as never);

        expect(again).toStrictEqual({ updated: false });
        const rowAfter126 = await read();

        expect(rowAfter126.lastViewedAt).toBe(viewed.lastViewedAt);
    });

    it("is a no-op for a thread that never replied", async () => {
        await harness.run(async (context: any) => {
            await context.db.replace("threads", threadId, { status: "active", userId: OWNER });
        });

        expect(await as(OWNER).mutation(markThreadViewed as never, { threadId } as never)).toStrictEqual({ updated: false });
        const rowAfter136 = await read();

        expect(rowAfter136.lastViewedAt).toBeUndefined();
    });

    it("refuses anyone but the owner", async () => {
        await expect(as(STRANGER).mutation(markThreadViewed as never, { threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
        const rowAfter142 = await read();

        expect(rowAfter142.lastViewedAt).toBeUndefined();
    });
});

describe("markThreadUnread", () => {
    it("puts a seen reply back to unseen without touching updatedAt, and lets it be seen again", async () => {
        await as(OWNER).mutation(markThreadViewed as never, { threadId } as never);

        expect(await as(OWNER).mutation(markThreadUnread as never, { threadId } as never)).toStrictEqual({ updated: true });

        const unread = await read();

        expect(unread.lastViewedAt).toBeLessThan(unread.lastReplyAt);
        expect(unread.updatedAt).toBe(111);
        expect(await as(OWNER).mutation(markThreadUnread as never, { threadId } as never)).toStrictEqual({ updated: false });
        expect(await as(OWNER).mutation(markThreadViewed as never, { threadId } as never)).toStrictEqual({ updated: true });
    });

    it("is a no-op for a thread that never replied", async () => {
        await harness.run(async (context: any) => {
            await context.db.replace("threads", threadId, { status: "active", userId: OWNER });
        });

        expect(await as(OWNER).mutation(markThreadUnread as never, { threadId } as never)).toStrictEqual({ updated: false });
    });

    it("refuses anyone but the owner", async () => {
        await expect(as(STRANGER).mutation(markThreadUnread as never, { threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
    });
});

describe("snooze and unsnooze", () => {
    it("snoozes for the owner, then removes the column, leaving updatedAt alone", async () => {
        const until = Date.now() + DAY;

        // An older client sends no stamp: the server stamps it now.
        await as(OWNER).mutation(snoozeThread as never, { threadId, until } as never);
        expect(await read()).toMatchObject({ snoozedUntil: until, updatedAt: 111 });

        await as(OWNER).mutation(unsnoozeThread as never, { threadId } as never);

        const row = await read();

        expect("snoozedUntil" in row).toBe(false);
        expect(row.updatedAt).toBe(111);
        // Removing it again is quiet.
        await as(OWNER).mutation(unsnoozeThread as never, { threadId } as never);
    });

    it("snoozes with no end, and wakes when the thread needs its owner", async () => {
        await as(OWNER).mutation(snoozeThread as never, { threadId, until: SNOOZE_NO_END } as never);
        expect(await read()).toMatchObject({ snoozedUntil: SNOOZE_NO_END });

        await harness.run(async (context: any) => {
            await patchThread(context.db, threadId as never, { awaitingInput: "question", updatedAt: 9 });
        });

        const row = await read();

        expect(row.snoozedUntil).toBeUndefined();
    });

    it("rejects a past time or one beyond 366 days, and any non-owner", async () => {
        await expect(as(OWNER).mutation(snoozeThread as never, { threadId, until: Date.now() - 1000 } as never)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "A snooze must end in the future, within a year",
        });
        await expect(as(OWNER).mutation(snoozeThread as never, { threadId, until: Date.now() + 400 * DAY } as never)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "A snooze must end in the future, within a year",
        });
        await expect(as(STRANGER).mutation(snoozeThread as never, { threadId, until: Date.now() + DAY } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
        await expect(as(STRANGER).mutation(unsnoozeThread as never, { threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
        const rowAfter169 = await read();

        expect(rowAfter169.snoozedUntil).toBeUndefined();
    });
});

describe("snooze choices apply in the order they were made", () => {
    const snooze = async (chosenAt: number, until: number): Promise<unknown> =>
        await as(OWNER).mutation(snoozeThread as never, { chosenAt, threadId, until } as never);

    it("drops a choice that reaches the server after a later one, even one stamped a millisecond before it", async () => {
        const now = Date.now();

        // Two rapid choices on one device are stamped strictly apart (`nextSnoozeChoiceAt`); the later one arrives first.
        expect(await snooze(now - 500, now + 2 * DAY)).toStrictEqual({ applied: true });
        expect(await snooze(now - 501, now + DAY)).toStrictEqual({ applied: false });
        expect(await as(OWNER).mutation(unsnoozeThread as never, { chosenAt: now - 501, threadId } as never)).toStrictEqual({ applied: false });
        const row = await read();

        expect(row.snoozedUntil).toBe(now + 2 * DAY);
    });

    it("keeps a fast clock's choices in order, and a wake after them is not undone by a redelivered one", async () => {
        // A device 10 s ahead of the server: both stamps are in the future, inside the allowance.
        const ahead = Date.now() + 10_000;

        expect(await snooze(ahead + 1, Date.now() + 2 * DAY)).toStrictEqual({ applied: true });
        expect(await snooze(ahead, Date.now() + DAY)).toStrictEqual({ applied: false });

        await harness.run(async (context: any) => await patchThread(context.db, threadId as never, { status: "error" }));

        expect(await snooze(ahead + 1, Date.now() + 2 * DAY)).toStrictEqual({ applied: false });

        const row = await read();

        expect(row.snoozedUntil).toBeUndefined();
    });

    it("drops a snooze queued before a wake, so it does not hide the thread again, and one whose time has since passed", async () => {
        const chosenAt = Date.now() - 1000;

        // The run fails with nothing snoozed; the snooze chosen before the failure arrives after it.
        await harness.run(async (context: any) => await patchThread(context.db, threadId as never, { status: "error" }));

        expect(await snooze(chosenAt, Date.now() + DAY)).toStrictEqual({ applied: false });
        expect(await snooze(chosenAt, Date.now() - 1)).toStrictEqual({ applied: false });
        const row = await read();

        expect(row.snoozedUntil).toBeUndefined();

        // A choice made after the wake applies.
        expect(await snooze(Date.now(), Date.now() + DAY)).toStrictEqual({ applied: true });
    });
});

describe("setThreadPermissionMode", () => {
    it("stores the mode for the owner, shows it to the owner only, and leaves updatedAt alone", async () => {
        await as(OWNER).mutation(setThreadPermissionMode as never, { mode: "supervised", threadId } as never);
        expect(await read()).toMatchObject({ permissionMode: "supervised", updatedAt: 111 });

        await as(OWNER).mutation(setThreadPermissionMode as never, { mode: "full", threadId } as never);
        await harness.run(async (context: any) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "read", threadId, userId: GRANTEE });
        });

        const asOwner: any = await as(OWNER).query(getThread as never, { threadId } as never);
        const asGrantee: any = await as(GRANTEE).query(getThread as never, { threadId } as never);

        expect(asOwner.permissionMode).toBe("full");
        expect(asGrantee.permissionMode).toBeUndefined();
    });

    it("refuses a stranger, an unknown mode and a host thread", async () => {
        await expect(as(STRANGER).mutation(setThreadPermissionMode as never, { mode: "full", threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
        await expect(as(OWNER).mutation(setThreadPermissionMode as never, { mode: "yolo", threadId } as never)).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.mode"),
        });
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { runner: "host" });
        });
        await expect(as(OWNER).mutation(setThreadPermissionMode as never, { mode: "full", threadId } as never)).rejects.toThrow(
            "A host thread has no permission mode",
        );
        const row = await read();

        expect(row.permissionMode).toBeUndefined();
    });

    it("refuses a grantee with write or admin access, and an admin impersonating the owner", async () => {
        for (const permission of ["write", "admin"]) {
            await harness.run(async (context: any) => {
                await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission, threadId, userId: GRANTEE });
            });
            await expect(as(GRANTEE).mutation(setThreadPermissionMode as never, { mode: "full", threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
        }

        impersonation.by = "admin-1";

        try {
            await expect(as(OWNER).mutation(setThreadPermissionMode as never, { mode: "full", threadId } as never)).rejects.toThrow("while impersonating");
        } finally {
            impersonation.by = undefined;
        }

        const unchanged = await read();

        expect(unchanged.permissionMode).toBeUndefined();
    });

    it("tells the effective mode to the owner only", async () => {
        await as(OWNER).mutation(setThreadPermissionMode as never, { mode: "supervised", threadId } as never);
        await harness.run(async (context: any) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: GRANTEE });
        });

        expect(await as(OWNER).query(getEffectivePermissionMode as never, { threadId } as never)).toBe("supervised");
        await expect(as(GRANTEE).query(getEffectivePermissionMode as never, { threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
        await expect(as(STRANGER).query(getEffectivePermissionMode as never, { threadId } as never)).rejects.toThrow(NOT_FOUND_PATTERN);
    });

    it("refuses a comparison column, whose runs take the comparison's mode, and stores nothing on it", async () => {
        const column: string = await harness.run(
            async (context: any) => await context.db.insert("threads", { status: "active", title: "Column", updatedAt: 1, userId: OWNER }),
        );

        await harness.run(async (context: any) => {
            await context.db.insert("threadRelationships", {
                branchType: "comparison",
                createdAt: 1,
                parentThreadId: threadId,
                threadId: column,
                userId: OWNER,
            });
        });

        await expect(as(OWNER).mutation(setThreadPermissionMode as never, { mode: "full", threadId: column } as never)).rejects.toMatchObject({
            data: { code: COMPARISON_COLUMN_MODE_CODE },
        });

        const row = await harness.run(async (context: any) => await context.db.get("threads", column));

        expect(row.permissionMode).toBeUndefined();
    });

    it("accepts a mode on a column whose comparison parent is in the trash, and runs it under that mode", async () => {
        const column: string = await harness.run(
            async (context: any) => await context.db.insert("threads", { status: "active", title: "Column", updatedAt: 1, userId: OWNER }),
        );

        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { deleted: true, permissionMode: "supervised" });
            await context.db.insert("threadRelationships", {
                branchType: "comparison",
                createdAt: 1,
                parentThreadId: threadId,
                threadId: column,
                userId: OWNER,
            });
        });

        await as(OWNER).mutation(setThreadPermissionMode as never, { mode: "full", threadId: column } as never);

        expect(await as(OWNER).query(getEffectivePermissionMode as never, { threadId: column } as never)).toBe("full");
    });

    it("accepts a mode on an orphaned column, whose comparison parent has been deleted", async () => {
        const gone: string = await harness.run(
            async (context: any) => await context.db.insert("threads", { status: "active", title: "Gone", updatedAt: 1, userId: OWNER }),
        );
        const column: string = await harness.run(
            async (context: any) => await context.db.insert("threads", { status: "active", title: "Orphan", updatedAt: 1, userId: OWNER }),
        );

        await harness.run(async (context: any) => {
            await context.db.insert("threadRelationships", { branchType: "comparison", createdAt: 1, parentThreadId: gone, threadId: column, userId: OWNER });
            await context.db.delete("threads", gone);
        });

        await as(OWNER).mutation(setThreadPermissionMode as never, { mode: "full", threadId: column } as never);

        const row = await harness.run(async (context: any) => await context.db.get("threads", column));

        expect(row.permissionMode).toBe("full");
    });
});

describe("who can read the state", () => {
    it("shows it to the owner and strips it for a grantee", async () => {
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { lastViewedAt: 3000, snoozeChosenAt: 1, snoozedUntil: Date.now() + DAY });
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "read", threadId, userId: GRANTEE });
        });

        const asOwner: any = await as(OWNER).query(getThread as never, { threadId } as never);
        const asGrantee: any = await as(GRANTEE).query(getThread as never, { threadId } as never);

        expect(asOwner).toMatchObject({ awaitingInput: "approval", lastReplyAt: 2000, lastViewedAt: 3000 });
        expect(asOwner.snoozedUntil).toBeDefined();
        expect(asGrantee).toMatchObject({ title: "Shared", userId: OWNER });

        for (const key of ["awaitingInput", "lastReplyAt", "lastViewedAt", "snoozeChosenAt", "snoozedUntil"]) {
            expect(key in asGrantee).toBe(false);
        }
    });
});

describe("threadModeForApp", () => {
    const readFor = async (userId: string) => await harness.run(async (context: any) => await threadModeForApp(context, threadId, userId));

    beforeEach(async () => {
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { permissionMode: "supervised" });
        });
    });

    it("answers the owner of a locked chat, a grantee of an open one, and nobody else; a grantee never gets the owner's full", async () => {
        await harness.run(async (context: any) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: GRANTEE });
        });

        expect(await readFor(GRANTEE)).toStrictEqual({
            allowed: true,
            connectorAccess: [],
            disabledServers: [],
            mode: "supervised",
            organizationId: null,
            projectId: null,
            toolSelection: null,
        });
        expect(await readFor(STRANGER)).toStrictEqual({
            allowed: false,
            connectorAccess: [],
            disabledServers: [],
            mode: null,
            organizationId: null,
            projectId: null,
            toolSelection: null,
        });

        // An open chat whose owner chose full: the grantee gets the defaults, never the owner's full.
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { permissionMode: "full" });
        });

        expect(await readFor(GRANTEE)).toStrictEqual({
            allowed: true,
            connectorAccess: [],
            disabledServers: [],
            mode: null,
            organizationId: null,
            projectId: null,
            toolSelection: null,
        });

        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { lockedAt: 2 });
        });

        expect(await readFor(OWNER)).toStrictEqual({
            allowed: true,
            connectorAccess: [],
            disabledServers: [],
            mode: "full",
            organizationId: null,
            projectId: null,
            toolSelection: null,
        });
        expect(await readFor(GRANTEE)).toStrictEqual({
            allowed: false,
            connectorAccess: [],
            disabledServers: [],
            mode: null,
            organizationId: null,
            projectId: null,
            toolSelection: null,
        });
    });

    it("gives a grantee of a bot's chat that bot's tool selection", async () => {
        const toolSelection = { exclude: ["connector=notion:*"] };

        await harness.run(async (context: any) => {
            const botId = await context.db.insert("bots", {
                computerEnabled: false,
                instructions: "x",
                model: "m",
                name: "Bot",
                toolSelection,
                updatedAt: 0,
                userId: OWNER,
            });

            await context.db.patch("threads", threadId, { botId });
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: GRANTEE });
        });

        expect(await readFor(GRANTEE)).toMatchObject({ allowed: true, toolSelection: { ownerId: OWNER, selection: toolSelection } });
    });

    it("gives a grantee the servers the owner turned off for the chat, and a sub-agent child's those of its lead chat too", async () => {
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { disabledConnectors: ["connector:notion"] });
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: GRANTEE });
        });

        expect(await readFor(GRANTEE)).toMatchObject({ allowed: true, disabledServers: ["connector:notion"] });

        const childId: string = await harness.run(async (context: any) => {
            const id = await context.db.insert("threads", { disabledConnectors: ["server:Docs"], status: "active", title: "Child", userId: OWNER });

            await context.db.insert("subAgentRuns", {
                childThreadId: id,
                createdAt: 0,
                depth: 1,
                parentThreadId: threadId,
                status: "running",
                task: "t",
                updatedAt: 0,
                userId: OWNER,
            });

            return id;
        });

        const child = await harness.run(async (context: any) => await threadModeForApp(context, childId, OWNER));

        expect(new Set(child.disabledServers)).toEqual(new Set(["connector:notion", "server:Docs"]));
    });

    it("names the organization whose cap holds the chat: the one it is filed under, else the one a temporary chat started in", async () => {
        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { capOrganizationId: "org-started" });
        });

        expect(await readFor(OWNER)).toMatchObject({ allowed: true, organizationId: "org-started" });

        await harness.run(async (context: any) => {
            await context.db.patch("threads", threadId, { organizationId: "org-filed" });
        });

        expect(await readFor(OWNER)).toMatchObject({ allowed: true, organizationId: "org-filed" });
    });
});
