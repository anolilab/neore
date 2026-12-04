/**
 * The people shown on the caller's sidebar rows (`getThreadListData.participants`): the live grantees of the caller's
 * own chats, and never a grant on somebody else's chat or an e-mail address.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../../schema";
import { getThreadListData } from "../composite";
import { MAX_PARTICIPANTS_SHOWN } from "./thread-participants";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "user-owner";
const OTHER = "user-other";

let harness: ReturnType<typeof lunoraTest>;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const addUser = (name: string): Promise<string> =>
    run(
        async (ctx) =>
            (await ctx.db.insert("user", {
                createdAt: 1,
                email: `${name}@example.test`,
                emailVerified: true,
                image: `https://img.test/${name}.png`,
                name,
                updatedAt: 1,
            })) as string,
    );

const addThread = (userId: string, title: string): Promise<string> =>
    run(async (ctx) => (await ctx.db.insert("threads", { createdAt: 1, status: "active", title, updatedAt: 1, userId })) as string);

const grant = (threadId: string, userId: string, ownerId: string, extra: { expiresAt?: number; revision?: number } = {}) =>
    run(async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: ownerId, ownerId, permission: "read", threadId, userId, ...extra }));

const participantsOf = async (userId: string): Promise<any[]> => {
    const data: any = await harness.withIdentity({ userId } as never).query(getThreadListData as never, {} as never);

    return data.participants;
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

describe("getThreadListData participants", () => {
    it("lists a shared chat's grantees with name and picture, and no e-mail address", async () => {
        const ada = await addUser("ada");
        const shared = await addThread(OWNER, "shared");

        await addThread(OWNER, "private");
        await grant(shared, ada, OWNER);

        const participants = await participantsOf(OWNER);

        expect(participants).toEqual([{ count: 1, people: [{ image: "https://img.test/ada.png", name: "ada", userId: ada }], threadId: shared }]);
        expect(JSON.stringify(participants)).not.toContain("example.test");
    });

    it("shows the first few people and counts them all", async () => {
        const shared = await addThread(OWNER, "shared");
        const everyone: string[] = [];

        for (let index = 0; index < MAX_PARTICIPANTS_SHOWN + 2; index += 1) {
            const userId = await addUser(`guest${String(index)}`);

            everyone.push(userId);
            await grant(shared, userId, OWNER);
        }

        const [row] = await participantsOf(OWNER);

        expect(row.count).toBe(MAX_PARTICIPANTS_SHOWN + 2);
        expect(row.people).toHaveLength(MAX_PARTICIPANTS_SHOWN);
        expect(row.people.every((person: any) => everyone.includes(person.userId))).toBe(true);
    });

    it("skips an expired grant, one being deleted and the owner's own", async () => {
        const ada = await addUser("ada");
        const bob = await addUser("bob");
        const cy = await addUser("cy");
        const shared = await addThread(OWNER, "shared");

        await grant(shared, ada, OWNER, { expiresAt: Date.now() - 1000 });
        await grant(shared, bob, OWNER, { revision: -3 });
        await grant(shared, OWNER, OWNER);
        await grant(shared, cy, OWNER);

        const [row] = await participantsOf(OWNER);

        expect(row.count).toBe(1);
        expect(row.people.map((person: any) => person.name)).toEqual(["cy"]);
    });

    it("never shows the grants of a chat the caller does not own", async () => {
        const ada = await addUser("ada");
        const theirs = await addThread(OTHER, "theirs");
        const mine = await addThread(OWNER, "mine");

        // The caller is a grantee on another person's chat, and that chat has other grantees of its own.
        await grant(theirs, OWNER, OTHER);
        await grant(theirs, ada, OTHER);

        expect(await participantsOf(OWNER)).toEqual([]);
        expect(await participantsOf(OTHER)).toHaveLength(1);

        // A grant naming the caller as owner on a chat that is not in the caller's list is dropped, even with a wrong `ownerId`.
        await grant(theirs, ada, OWNER);

        expect(await participantsOf(OWNER)).toEqual([]);

        await grant(mine, ada, OWNER);

        const rows = await participantsOf(OWNER);

        expect(rows.map((row: any) => row.threadId)).toEqual([mine]);
    });

    it("reads past one page of chats and of people, and skips a grant with no owner on it", async () => {
        const ada = await addUser("ada");

        for (let index = 0; index < 30; index += 1) {
            const threadId = await addThread(OWNER, `chat${String(index)}`);

            await grant(threadId, await addUser(`p${String(index)}`), OWNER);
        }

        const orphan = await addThread(OWNER, "grant without owner");

        await run(async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, permission: "read", threadId: orphan, userId: ada }));

        const rows = await participantsOf(OWNER);

        expect(rows).toHaveLength(30);
        expect(rows.every((row: any) => row.count === 1 && row.people[0].name.startsWith("p"))).toBe(true);
        expect(rows.map((row: any) => row.threadId)).not.toContain(orphan);
    });

    it("finds the faces of the listed chats among more than 500 stale grants on chats that are not listed", async () => {
        const ada = await addUser("ada");
        const stale = await addThread(OWNER, "trashed");
        const shared = await addThread(OWNER, "shared");

        await run(async (ctx) => await ctx.db.patch("threads", stale, { deleted: true }));

        for (let index = 0; index < 520; index += 1) {
            await grant(stale, `ghost-${String(index)}`, OWNER);
        }

        await grant(shared, ada, OWNER);

        expect(await participantsOf(OWNER)).toEqual([
            { count: 1, people: [{ image: "https://img.test/ada.png", name: "ada", userId: ada }], threadId: shared },
        ]);
    }, 60_000);

    it("lists nobody on a locked chat", async () => {
        const ada = await addUser("ada");
        const locked = await addThread(OWNER, "locked");

        await run(async (ctx) => await ctx.db.patch("threads", locked, { lockedAt: 5 }));
        await grant(locked, ada, OWNER);

        expect(await participantsOf(OWNER)).toEqual([]);
    });

    it("follows the cursor past 500 stale grants to the live ones, and counts across listed chats", async () => {
        const ada = await addUser("ada");
        const bob = await addUser("bob");
        const first = await addThread(OWNER, "first");
        const second = await addThread(OWNER, "second");

        for (let index = 0; index < 510; index += 1) {
            await grant(first, `gone-${String(index)}`, OWNER, { expiresAt: 1 });
        }

        await grant(first, ada, OWNER);
        await grant(second, bob, OWNER);

        for (let index = 0; index < 500; index += 1) {
            await grant(second, `later-${String(index)}`, OWNER, { revision: -1 });
        }

        const rows = await participantsOf(OWNER);
        const byThread = new Map(rows.map((row: any) => [row.threadId, row]));

        expect(byThread.get(first)).toEqual({ count: 1, people: [{ image: "https://img.test/ada.png", name: "ada", userId: ada }], threadId: first });
        expect(byThread.get(second)).toEqual({ count: 1, people: [{ image: "https://img.test/bob.png", name: "bob", userId: bob }], threadId: second });
    }, 120_000);
});
