/** What the retention settings page reads and writes: the default, the preview before anything is on, the setting itself and "keep". */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import {
    countMemberArchivedChats,
    getArchivedRetention,
    keepArchivedChat,
    listRetentionForExport,
    listScheduledArchivedChats,
    previewArchivedRetention,
    retentionPreviewMembers,
    setArchivedRetention,
} from "./archive-retention";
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
    OTHER,
    OWNER,
    patch,
    START,
    storePolicy,
} from "./archive-retention.fixture";
import { eraseThreadPinsAndTagsBatch } from "./gdpr";

const session = vi.hoisted(() => {
    return { impersonatedBy: undefined as string | undefined, restricted: false };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? {
                  activeOrganization: { id: "org-1", role: "member" },
                  id: context.auth.userId,
                  impersonatedBy: session.impersonatedBy,
                  userId: context.auth.userId,
              }
            : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("./lib/new-chat-mode", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/new-chat-mode")>()), callerRestrictsFull: async () => session.restricted };
});

let harness: Harness;

beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    session.impersonatedBy = undefined;
    session.restricted = false;
    harness.close();
    vi.useRealTimers();
});

const as = (userId = OWNER) => harness.withIdentity({ userId });

const preview = async (days: number, cursor?: string) =>
    (await as().query(previewArchivedRetention as never, { days, ...(cursor !== undefined && { cursor }) } as never)) as {
        continueCursor: string | null;
        count: number;
        isDone: boolean;
        locked: number;
        titles: { threadId: string; title?: string }[];
    };

/** The titles a window would delete, in the order they are listed. */
const titlesFor = async (days: number) => {
    const { titles } = await preview(days);

    return titles.map((chat) => chat.title);
};

const countFor = async (days: number) => {
    const { count } = await preview(days);

    return count;
};

const choose = async (days: number | null) => await as().mutation(setArchivedRetention as never, { days } as never);

const storedSetting = async () => await harness.run(async (ctx: any) => await ctx.db.userSettings.findFirst({ where: { userId: OWNER } }));

describe("previewArchivedRetention", () => {
    it("shows what a window would delete before anything is on, by the person's own titles, and changes nothing", async () => {
        await archivedChat(harness, "Old plan", 200);
        await archivedChat(harness, "Newer plan", 40);
        await archivedChat(harness, "Fresh", 3);

        expect(await preview(90)).toMatchObject({ count: 1, isDone: true, locked: 0, titles: [{ title: "Old plan" }] });
        expect(new Set(await titlesFor(30))).toStrictEqual(new Set(["Newer plan", "Old plan"]));
        expect(await countFor(365)).toBe(0);
        expect(await storedSetting()).toBeNull();
    });

    it("counts a locked chat and never names it", async () => {
        await archivedChat(harness, "Secret", 200, { lockedAt: 1 });

        const shown = await preview(90);

        expect(shown).toMatchObject({ count: 1, locked: 1, titles: [] });
        expect(JSON.stringify(shown)).not.toContain("Secret");
    });

    it("walks a long archive by its cursor", async () => {
        for (let index = 0; index < 120; index += 1) {
            await archivedChat(harness, `Chat ${String(index)}`, 200);
        }

        const first = await preview(90);
        const second = await preview(90, first.continueCursor ?? undefined);

        expect(first).toMatchObject({ count: 100, isDone: false });
        expect(second).toMatchObject({ count: 20, isDone: true });
    });

    it.each(KEEPERS)("leaves out a chat that %s", async (_name, keep) => {
        const kept = await archivedChat(harness, "Kept", 200);

        await archivedChat(harness, "Goes", 200);
        await keep(harness, kept);

        // The write that keeps the chat may be activity itself; the age alone must not be what saves it.
        await patch(harness, "threads", kept, { updatedAt: START - 200 * DAY });

        expect(await titlesFor(90)).toStrictEqual(["Goes"]);
    });
});

describe("an organization's window", () => {
    const inOrganization = { organizationId: ORG };
    const policy = (archivedDays: unknown) => {
        return { retention: { archivedDays }, schemaVersion: 1 };
    };

    it("never touches a personal chat, and wins on the organization's own chats when it is the shorter one", async () => {
        await joinOrganization(harness);
        await storePolicy(harness, policy(30));
        await archivedChat(harness, "Personal", 100);
        await archivedChat(harness, "Work", 100, inOrganization);

        expect(await titlesFor(365)).toStrictEqual(["Work"]);
    });

    it.each<[string, unknown, number | undefined]>([
        ["does not parse", "{ not json", START],
        ["names a window it does not know", policy(45), START],
        ["says when nothing about its last change", policy(30), undefined],
    ])("keeps every chat of the organization when its policy %s", async (_name, document, changedAt) => {
        await joinOrganization(harness);
        await insert(harness, "organizationPolicies", {
            document: typeof document === "string" ? document : JSON.stringify(document),
            organizationId: ORG,
            revision: 1,
            schemaVersion: 1,
            updatedAt: 1,
            ...(changedAt !== undefined && { retentionChangedAt: changedAt }),
        });
        await archivedChat(harness, "Work", 400, inOrganization);
        await archivedChat(harness, "Personal", 400);

        // Even though the person asks for a window of their own: the organization's cannot be read.
        expect(await titlesFor(30)).toStrictEqual(["Personal"]);
    });

    it("says nothing about the chats of a person who left", async () => {
        await storePolicy(harness, policy(30));
        await archivedChat(harness, "Mine alone", 100, inOrganization);

        expect(await countFor(365)).toBe(0);
    });

    it("answers its owner's preview with a number, for the organization's chats of that member only", async () => {
        await archivedChat(harness, "Work", 100, inOrganization);
        await archivedChat(harness, "Personal", 100);

        const counted = await harness.run(async (ctx: any) => await ctx.runQuery(countMemberArchivedChats, { days: 90, organizationId: ORG, userId: OWNER }));

        expect(counted).toStrictEqual({ continueCursor: counted.continueCursor, count: 1, isDone: true });
    });

    it("counts members in fixed groups, so no page names a few of them apart from the rest", async () => {
        const join = async (from: number, to: number) => {
            for (let index = from; index < to; index += 1) {
                await joinOrganization(harness, `user-${String(index).padStart(2, "0")}`, index === 0 ? "owner" : "member");
            }
        };
        const sizes = async () =>
            await harness.run(async (ctx: any) => {
                const pages = [];

                for (const page of [0, 1, 2]) {
                    const { more, userIds } = await ctx.runQuery(retentionPreviewMembers, { organizationId: ORG, page, userId: "user-00" });

                    pages.push([userIds.length, more]);
                }

                return pages;
            });

        await join(0, 39);
        expect(await sizes()).toStrictEqual([
            [39, false],
            [0, false],
            [0, false],
        ]);

        await join(39, 59);
        expect(await sizes()).toStrictEqual([
            [20, true],
            [39, false],
            [0, false],
        ]);

        for (const page of [1.95, -1, 50]) {
            await expect(
                harness.run(async (ctx: any) => await ctx.runQuery(retentionPreviewMembers, { organizationId: ORG, page, userId: "user-00" })),
            ).rejects.toThrow("Unknown page");
        }
    });

    it("hands the member list to the owner alone", async () => {
        await joinOrganization(harness, OWNER, "owner");
        await joinOrganization(harness, OTHER, "admin");

        const members = async (userId: string) =>
            await harness.run(async (ctx: any) => await ctx.runQuery(retentionPreviewMembers, { organizationId: ORG, page: 0, userId }));

        expect(await members(OWNER)).toStrictEqual({ more: false, userIds: [OTHER, OWNER] });
        expect(await members(OTHER)).toBeNull();
        expect(await members("user-outsider")).toBeNull();
    });
});

describe("setArchivedRetention", () => {
    it("stores the window with the time it was chosen, and a repeated choice does not move that time", async () => {
        await choose(90);

        expect(await storedSetting()).toMatchObject({ deleteArchivedAfterDays: 90, deleteArchivedChangedAt: START });

        vi.setSystemTime(START + DAY);
        await choose(90);

        expect(await storedSetting()).toMatchObject({ deleteArchivedChangedAt: START });

        await choose(30);

        expect(await storedSetting()).toMatchObject({ deleteArchivedAfterDays: 30, deleteArchivedChangedAt: START + DAY });
    });

    it("is turned on only from the person's own session, and off from any", async () => {
        session.restricted = true;

        await expect(choose(90)).rejects.toThrow("cannot be turned on");
        expect(await storedSetting()).toBeNull();

        session.restricted = false;
        await choose(90);
        session.restricted = true;
        await choose(null);

        expect(await storedSetting()).toMatchObject({ deleteArchivedAfterDays: 0 });
    });

    it("tells the page what holds, and that nothing does while a stored value cannot be used", async () => {
        const shown = async () => await as().query(getArchivedRetention as never, {} as never);

        expect(await shown()).toStrictEqual({ unreadable: false });

        const settingsId = await chooseWindow(harness, 90);

        await joinOrganization(harness);
        await storePolicy(harness, { retention: { archivedDays: 30 }, schemaVersion: 1 });
        expect(await shown()).toStrictEqual({ organizationDays: 30, ownDays: 90, unreadable: false });

        await patch(harness, "userSettings", settingsId, { deleteArchivedAfterDays: 45 });
        expect(await shown()).toStrictEqual({ organizationDays: 30, unreadable: true });
    });
});

describe("announced and kept chats", () => {
    const announced = async (title: string, noticeAt: number, fields: Record<string, unknown> = {}): Promise<string> => {
        const threadId = await archivedChat(harness, title, 200, fields);

        await insert(harness, "archivedChatRetention", { noticeAt, quietSince: START - 200 * DAY, state: "announced", threadId, userId: OWNER });

        return threadId;
    };
    const scheduled = async () =>
        (
            (await as().query(listScheduledArchivedChats as never, {} as never)) as {
                page: { deletesAt: number; isLocked: boolean; threadId: string; title?: string }[];
            }
        ).page;

    it("lists what a standing notice covers, a locked chat without its title, and nothing once the setting is off", async () => {
        await chooseWindow(harness, 90, START - 10 * DAY);

        const open = await announced("Open", START - 2 * DAY);
        const locked = await announced("Secret", START - DAY, { lockedAt: 1 });

        expect(await scheduled()).toStrictEqual([
            { deletesAt: START + 5 * DAY, isLocked: false, threadId: open, title: "Open" },
            { deletesAt: START + 6 * DAY, isLocked: true, threadId: locked },
        ]);

        await choose(null);

        expect(await scheduled()).toStrictEqual([]);
    });

    it("keeps a chat, which ends its notice, and announces it afresh once that is taken back", async () => {
        await chooseWindow(harness, 90, START - 10 * DAY);

        const threadId = await announced("Plan", START - 2 * DAY);
        const setKeep = async (keep: boolean, userId = OWNER) => await as(userId).mutation(keepArchivedChat as never, { keep, threadId } as never);
        const rows = async () => await harness.run(async (ctx: any) => await ctx.db.query("archivedChatRetention").collect());

        await expect(setKeep(true, OTHER)).rejects.toThrow("not found");

        await setKeep(true);
        await setKeep(true);

        expect(await rows()).toMatchObject([{ state: "kept", threadId }]);
        expect(await scheduled()).toStrictEqual([]);
        expect(await countFor(90)).toBe(0);

        session.impersonatedBy = "admin";
        await expect(setKeep(false)).rejects.toThrow("while impersonating");
        session.impersonatedBy = undefined;
        await setKeep(false);

        expect(await rows()).toStrictEqual([]);
        expect(await countFor(90)).toBe(1);
        expect(await getRow(harness, "threads", threadId)).toMatchObject({ status: "archived" });
    });

    it("hands the person's own rows to their export, and erases them with the account", async () => {
        await chooseWindow(harness, 90, START - 10 * DAY);

        const threadId = await announced("Plan", START - DAY);

        await insert(harness, "archivedChatRetention", { state: "kept", threadId: await archivedChat(harness, "Theirs", 200), userId: OTHER });

        const exported = async (userId: string) => await harness.run(async (ctx: any) => await ctx.runQuery(listRetentionForExport, { cursor: null, userId }));

        expect(await exported(OWNER)).toMatchObject({ isDone: true, page: [{ noticeAt: START - DAY, state: "announced", threadId }] });

        await harness.run(async (ctx: any) => await eraseThreadPinsAndTagsBatch(ctx, OWNER));

        expect(await exported(OWNER)).toMatchObject({ page: [] });
        expect(await exported(OTHER)).toMatchObject({ page: [{ state: "kept" }] });
    });
});
