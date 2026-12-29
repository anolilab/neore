import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import { linksToLockedThread, lockedThreadIdsForLinks, redactForLockedThread } from "./locked-link";
import { getNotificationInbox, toRedactedNotificationViews } from "./functions";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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

const USER = "u";
const OTHER = "other-user";

let harness: ReturnType<typeof lunoraTest>;
let lockedId: string;
let openId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    lockedId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 1, status: "active", title: "Salary", userId: USER }));
    openId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Open", userId: USER }));
});

const isLocked = (link: string | undefined) => harness.run(async (ctx: any) => await linksToLockedThread(ctx.db, link));
const lockedIdsFor = (links: (string | undefined)[]) => harness.run(async (ctx: any) => await lockedThreadIdsForLinks(ctx.db, links));

describe("locked chat notifications", () => {
    it("recognises a link to a locked chat only", async () => {
        expect(await isLocked(`/chat/${lockedId}`)).toBe(true);
        expect(await isLocked(`/chat/${openId}`)).toBe(false);
        expect(await isLocked("/dashboard")).toBe(false);
        expect(await isLocked(undefined)).toBe(false);
    });

    it("resolves repeated links to one locked id, ignoring open and non-chat links", async () => {
        const secondLockedId = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 2, status: "active", title: "Second", userId: USER }),
        );

        expect(await lockedIdsFor([`/chat/${lockedId}`, `/chat/${lockedId}`, `/chat/${openId}`, `/chat/${secondLockedId}`, "/dashboard", undefined])).toEqual(
            new Set([lockedId, secondLockedId]),
        );
    });

    it("treats a missing thread and a thread hidden by RLS as not locked", async () => {
        const foreignLockedId = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 1, status: "active", title: "Theirs", userId: OTHER }),
        );
        const goneLink = "/chat/k17a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("notifications", {
                body: "their reply",
                createdAt: 1,
                link: `/chat/${foreignLockedId}`,
                title: "Theirs",
                type: "task",
                userId: USER,
            });
            await ctx.db.insert("notifications", {
                body: "gone reply",
                createdAt: 2,
                link: goneLink,
                title: "Gone",
                type: "task",
                userId: USER,
            });
        });

        const { items } = (await harness.withIdentity({ userId: USER } as never).query(getNotificationInbox as never, {} as never)) as {
            items: { body?: string; link?: string; title: string }[];
        };
        const byLink = new Map(items.map((item) => [item.link, item]));

        expect(byLink.get(`/chat/${foreignLockedId}`)).toMatchObject({ body: "their reply", title: "Theirs" });
        expect(byLink.get(goneLink)).toMatchObject({ body: "gone reply", title: "Gone" });
    });

    it("replaces the subject and drops the body", () => {
        expect(redactForLockedThread({ body: "reply text", title: "Salary", type: "x" })).toEqual({ body: undefined, title: LOCKED_THREAD_TITLE, type: "x" });
    });

    it("redacts every notification row that links to a locked chat, on any surface", async () => {
        const rows = await harness.run(async (ctx: any) => {
            const base = { createdAt: 1, type: "task", userId: "u" };
            const locked = await ctx.db.insert("notifications", { ...base, body: "reply text", link: `/chat/${lockedId}`, title: "Salary" });
            const open = await ctx.db.insert("notifications", { ...base, body: "fine", link: `/chat/${openId}`, title: "Open" });

            return [await ctx.db.get("notifications", locked), await ctx.db.get("notifications", open)];
        });
        const views = await harness.run(async (ctx: any) => await toRedactedNotificationViews(ctx.db, rows));

        expect(views[0]).toMatchObject({ title: LOCKED_THREAD_TITLE });
        expect(views[0]?.body).toBeUndefined();
        expect(views[1]).toMatchObject({ body: "fine", title: "Open" });
    });
});
