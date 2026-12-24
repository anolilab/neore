/**
 * The four views of the history: what each one returns and to whom, that no row is repeated or skipped across pages when rows share a
 * time, and that a response names people and chats only as far as the viewer may see them.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DELETED_USER_MARKER } from "../gdpr/constants";
import { compareStrings } from "../lib/collections";
import schema from "../schema";
import { listSharingHistory } from "./functions";

const { organizations, sessionFrom } = vi.hoisted(() => {
    const memberOf = new Map<string, { id: string; role: string }>();

    return {
        organizations: memberOf,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: memberOf.get(userId) ?? null, id: userId, isAdmin: false, userId } : null;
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const NOW = 1_900_000_000_000;
const ALICE = "user-alice";
const BOB = "user-bob";
const CAROL = "user-carol";
const ORG = "org-1";

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);

const list = async (userId: string, args: Record<string, unknown>): Promise<any> => await as(userId).query(listSharingHistory as never, args as never);

const event = async (fields: Record<string, unknown>): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("sharingEvents", {
                actorId: ALICE,
                at: NOW,
                itemId: "thread-1",
                itemKind: "thread",
                kind: "thread.made_public",
                ownerId: ALICE,
                ...fields,
            }),
    );

const person = async (name: string): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("user", { createdAt: NOW, email: `${name}@example.com`, emailVerified: true, name, updatedAt: NOW }));

const member = async (userId: string, role: string, organizationId = ORG): Promise<void> => {
    await run(async (ctx) => await ctx.db.insert("member", { createdAt: NOW - 1000, organizationId, role, userId }));
    organizations.set(userId, { id: organizationId, role });
};

const ids = (result: { page: { id: string }[] }) => result.page.map((row) => row.id);

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    organizations.clear();
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("a person's own view", () => {
    it("holds the rows they are the actor, subject or owner of, newest first, each once, and no one else's", async () => {
        const actor = await event({ actorId: ALICE, at: NOW - 3, ownerId: BOB });
        const subject = await event({ actorId: BOB, at: NOW - 2, ownerId: BOB, subjectId: ALICE });
        const all = await event({ actorId: ALICE, at: NOW - 1, ownerId: ALICE, subjectId: ALICE });

        await event({ actorId: BOB, ownerId: CAROL, subjectId: CAROL });

        expect(ids(await list(ALICE, { view: "mine" }))).toStrictEqual([all, subject, actor]);
    });

    it("pages through rows that share a time without repeating or skipping one, whatever index names them", async () => {
        const written: string[] = [];

        for (let index = 0; index < 23; index += 1) {
            // Three times for 23 rows, so every page boundary falls inside a run of equal times; the column that names Alice varies.
            const column = [{ ownerId: BOB }, { actorId: BOB, ownerId: BOB, subjectId: ALICE }, { actorId: BOB, ownerId: ALICE }][index % 3];

            written.push(await event({ at: NOW - (index % 3), ...column }));
        }

        for (const limit of [1, 2, 5, 7, 23, 50]) {
            const seen: string[] = [];
            let cursor: string | null = null;

            do {
                const result: any = await list(ALICE, { cursor, limit, view: "mine" });

                expect(result.page.length).toBeLessThanOrEqual(limit);
                seen.push(...ids(result));
                cursor = result.continueCursor;
            } while (cursor !== null);

            expect(seen).toHaveLength(written.length);
            expect(new Set(seen)).toStrictEqual(new Set(written));
        }
    });

    it("filters by kind, item type and person", async () => {
        const invite = await event({ actorId: ALICE, kind: "thread.invite_accepted", subjectId: BOB });
        const skill = await event({ actorId: ALICE, itemId: "skill-1", itemKind: "skill", kind: "skill.shared" });

        await event({ actorId: ALICE });

        expect(ids(await list(ALICE, { kind: "thread.invite_accepted", view: "mine" }))).toStrictEqual([invite]);
        expect(ids(await list(ALICE, { itemKind: "skill", view: "mine" }))).toStrictEqual([skill]);
        expect(ids(await list(ALICE, { personId: BOB, view: "mine" }))).toStrictEqual([invite]);
        await expect(list(ALICE, { kind: "thread.bogus", view: "mine" })).rejects.toThrow("Unknown kind");
    });

    it("refuses a cursor it did not make", async () => {
        await expect(list(ALICE, { cursor: "nonsense", view: "mine" })).rejects.toThrow("Invalid cursor");
    });
});

describe("the organization view", () => {
    it("is the owner's, holds the organization's events and no per-person grant", async () => {
        await member(ALICE, "owner");
        const shared = await event({ actorId: BOB, at: NOW - 1, kind: "thread.org_shared", organizationId: ORG, ownerId: BOB });

        // A per-person grant event carries no organization key; another organization's row is not this one's.
        await event({ actorId: BOB, kind: "thread.invite_accepted", ownerId: BOB, subjectId: CAROL });
        await event({ actorId: BOB, kind: "thread.org_shared", organizationId: "org-2", ownerId: BOB });

        expect(ids(await list(ALICE, { view: "organization" }))).toStrictEqual([shared]);
    });

    it("pages its own rows with a filter on, however many share a time", async () => {
        await member(ALICE, "owner");
        const written: string[] = [];

        for (let index = 0; index < 9; index += 1) {
            written.push(await event({ actorId: BOB, kind: "thread.org_shared", organizationId: ORG, ownerId: BOB }));
            await event({ actorId: BOB, kind: "thread.org_unshared", organizationId: ORG, ownerId: BOB });
        }

        const seen: string[] = [];
        let cursor: string | null = null;

        do {
            const result: any = await list(ALICE, { cursor, kind: "thread.org_shared", limit: 4, view: "organization" });

            seen.push(...ids(result));
            cursor = result.continueCursor;
        } while (cursor !== null);

        expect(seen.toSorted(compareStrings)).toStrictEqual(written.toSorted(compareStrings));
    });

    it("is refused to an admin, to a member, to someone with no organization, and to an owner since demoted", async () => {
        await member(ALICE, "admin");
        await member(BOB, "member");

        for (const userId of [ALICE, BOB, CAROL]) {
            await expect(list(userId, { view: "organization" })).rejects.toThrow("Only organization owners");
        }

        // The session still says owner, the stored membership does not.
        organizations.set(BOB, { id: ORG, role: "owner" });
        await expect(list(BOB, { view: "organization" })).rejects.toThrow("Only organization owners");
    });
});

describe("the project view", () => {
    it("is the project owner's alone", async () => {
        const projectId = await run(async (ctx) => await ctx.db.insert("projects", { createdAt: NOW, title: "P", updatedAt: NOW, userId: ALICE }));
        const row = await event({ actorId: BOB, itemId: projectId, itemKind: "ruleFile", kind: "ruleFile.access_changed", ownerId: ALICE, projectId });

        expect(ids(await list(ALICE, { projectId, view: "project" }))).toStrictEqual([row]);
        await expect(list(BOB, { projectId, view: "project" })).rejects.toThrow("Project not found");
        await expect(list(ALICE, { view: "project" })).rejects.toThrow("Project not found");
    });
});

describe("one chat's view", () => {
    it("shows the chat's owner every event and anyone else only what they are part of", async () => {
        const invited = await event({ actorId: ALICE, at: NOW - 2, kind: "thread.invited" });
        const accepted = await event({ actorId: BOB, at: NOW - 1, kind: "thread.invite_accepted", subjectId: BOB });

        await event({ itemId: "thread-2" });

        expect(ids(await list(ALICE, { threadId: "thread-1", view: "thread" }))).toStrictEqual([accepted, invited]);
        expect(ids(await list(BOB, { threadId: "thread-1", view: "thread" }))).toStrictEqual([accepted]);
        expect(ids(await list(CAROL, { threadId: "thread-1", view: "thread" }))).toStrictEqual([]);
        await expect(list(ALICE, { view: "thread" })).rejects.toThrow("A chat is needed");
    });
});

describe("what a response holds", () => {
    it("names people without an address, marks the viewer, the system, an erased account and an administrator", async () => {
        const bob = await person("Bob");

        await event({ actorId: "system", at: NOW - 1, kind: "thread.org_unshared" });
        await event({ actorId: DELETED_USER_MARKER, at: NOW - 2 });
        await event({ actorId: bob, at: NOW - 3, subjectId: ALICE, viaAdmin: true });

        const { page } = await list(ALICE, { view: "mine" });

        expect(page.map((row: any) => row.actor)).toStrictEqual([{ type: "system" }, { type: "deleted" }, { name: "Bob", type: "person" }]);
        expect(page[2]).toMatchObject({ subject: { type: "you" }, viaAdmin: true });
        expect(JSON.stringify(page)).not.toContain("example.com");
    });

    it("gives a chat's title only where the viewer can still read the chat", async () => {
        const thread = async (userId: string, title: string, extra: Record<string, unknown> = {}): Promise<string> =>
            await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title, userId, ...extra }));
        const own = await thread(ALICE, "Own chat");
        const locked = await thread(ALICE, "Locked chat", { lockedAt: NOW });
        const invited = await thread(BOB, "Invited chat");
        const gone = await thread(BOB, "Removed chat");

        for (const threadId of [invited, gone]) {
            await run(
                async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: BOB, threadId, title: "Card title", updatedAt: NOW }),
            );
        }

        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: NOW, grantedBy: BOB, ownerId: BOB, permission: "read", threadId: invited, userId: ALICE }),
        );

        for (const [index, itemId] of [own, locked, invited, gone].entries()) {
            await event({ actorId: ALICE, at: NOW - index, itemId });
        }

        const { page } = await list(ALICE, { view: "mine" });

        expect(page.map((row: any) => row.itemTitle)).toStrictEqual(["Own chat", undefined, "Card title", undefined]);
    });

    it("names a skill and a project only for a viewer who can read them", async () => {
        const skill = async (userId: string, name: string, visibility: string): Promise<string> =>
            await run(
                async (ctx) =>
                    await ctx.db.insert("skills", {
                        createdAt: NOW,
                        description: "",
                        instructions: "x",
                        name,
                        organizationId: ORG,
                        slug: name,
                        source: { type: "editor" },
                        updatedAt: NOW,
                        userId,
                        visibility,
                    }),
            );
        const project = async (userId: string): Promise<string> =>
            await run(async (ctx) => await ctx.db.insert("projects", { createdAt: NOW, title: `${userId} project`, updatedAt: NOW, userId }));
        const own = await skill(ALICE, "mine", "private");
        const shared = await skill(BOB, "shared", "organization");
        const hidden = await skill(BOB, "secret", "private");
        const ownProject = await project(ALICE);
        const otherProject = await project(BOB);

        await member(ALICE, "member");

        for (const [index, [itemId, itemKind]] of [
            [own, "skill"],
            [shared, "skill"],
            [hidden, "skill"],
            [ownProject, "ruleFile"],
            [otherProject, "ruleFile"],
        ].entries()) {
            await event({ actorId: ALICE, at: NOW - index, itemId, itemKind, kind: "skill.shared" });
        }

        const { page } = await list(ALICE, { view: "mine" });

        expect(page.map((row: any) => row.itemTitle)).toStrictEqual(["mine", "shared", undefined, `${ALICE} project`, undefined]);
    });

    it("gives no title for a grant that ended, and one for a share only while viewer and owner are members", async () => {
        const chat = async (): Promise<string> => {
            const threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: BOB }));

            await run(async (ctx) => await ctx.db.insert("threadShareCards", { lastActivityAt: NOW, ownerId: BOB, threadId, title: "Card", updatedAt: NOW }));

            return threadId;
        };
        const grant = async (threadId: string, extra: Record<string, unknown>): Promise<void> => {
            await run(
                async (ctx) =>
                    await ctx.db.insert("threadAccess", {
                        grantedAt: NOW,
                        grantedBy: BOB,
                        ownerId: BOB,
                        permission: "read",
                        threadId,
                        userId: ALICE,
                        ...extra,
                    }),
            );
        };
        const expired = await chat();
        const tombstoned = await chat();
        const shared = await chat();

        await grant(expired, { expiresAt: NOW - 1 });
        await grant(tombstoned, { revision: -2 });
        await run(
            async (ctx) =>
                await ctx.db.insert("threadShares", {
                    organizationId: ORG,
                    orgPermission: "read",
                    orgSharedAt: NOW,
                    ownerId: BOB,
                    shareId: "s1",
                    threadId: shared,
                }),
        );
        await member(ALICE, "member");
        await member(BOB, "member");

        for (const [index, itemId] of [expired, tombstoned, shared].entries()) {
            await event({ actorId: ALICE, at: NOW - index, itemId });
        }

        const titles = async () => {
            const { page } = await list(ALICE, { view: "mine" });

            return page.map((row: any) => row.itemTitle);
        };

        expect(await titles()).toStrictEqual([undefined, undefined, "Card"]);

        // The viewer leaves: the share row is still there and names nothing.
        await run(async (ctx) => {
            const { page } = await ctx.db.member.findMany({ where: { userId: ALICE } });

            await ctx.db.delete("member", page[0]._id);
        });

        expect(await titles()).toStrictEqual([undefined, undefined, undefined]);
    });
});
