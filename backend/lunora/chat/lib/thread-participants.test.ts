/**
 * The people shown on the caller's sidebar rows (`getThreadListData.participants`): the live grantees of the caller's
 * own chats, and never a grant on somebody else's chat or an e-mail address.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../../schema";
import { getThreadListData } from "../composite";
import { GRANT_ROWS_BUDGET, MAX_PARTICIPANT_CHATS, MAX_PARTICIPANTS_SHOWN } from "./thread-participants";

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

/** Many grants in one call: the stale ones a read must get past are thousands. */
const grantMany = (rows: { expiresAt?: number; revision?: number; threadId: string; userId: string }[]) =>
    run(async (ctx) => {
        for (const row of rows) {
            await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "read", ...row });
        }
    });

const participantsOf = async (userId: string, numberItems?: number): Promise<any[]> => {
    const data: any = await harness
        .withIdentity({ userId } as never)
        .query(getThreadListData as never, (numberItems === undefined ? {} : { paginationOpts: { cursor: null, numItems: numberItems } }) as never);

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

        expect(participants).toEqual([
            { count: 1, coverage: "complete", people: [{ image: "https://img.test/ada.png", name: "ada", userId: ada }], threadId: shared },
        ]);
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

    it("lists nobody on a locked chat", async () => {
        const ada = await addUser("ada");
        const locked = await addThread(OWNER, "locked");

        await run(async (ctx) => await ctx.db.patch("threads", locked, { lockedAt: 5 }));
        await grant(locked, ada, OWNER);

        expect(await participantsOf(OWNER)).toEqual([]);
    });

    it("still shows a chat as shared behind more than 2,000 stale grants, on listed chats and others", async () => {
        const ada = await addUser("ada");
        const stale = await addThread(OWNER, "stale");
        const trashed = await addThread(OWNER, "trashed");
        const shared = await addThread(OWNER, "shared");

        await run(async (ctx) => await ctx.db.patch("threads", trashed, { deleted: true }));
        await grantMany(
            Array.from({ length: 1100 }, (_, index) => {
                return { expiresAt: 1, threadId: stale, userId: `gone-${String(index)}` };
            }),
        );
        await grantMany(
            Array.from({ length: 1100 }, (_, index) => {
                return { revision: -2, threadId: stale, userId: `going-${String(index)}` };
            }),
        );
        await grantMany(
            Array.from({ length: 300 }, (_, index) => {
                return { threadId: trashed, userId: `ghost-${String(index)}` };
            }),
        );
        await grant(shared, ada, OWNER);

        const rows = await participantsOf(OWNER);

        // The stale chat's grants are all stale, so it is read to the end and is not shared; the live one is found.
        expect(rows).toEqual([{ count: 1, coverage: "complete", people: [{ image: "https://img.test/ada.png", name: "ada", userId: ada }], threadId: shared }]);
    }, 120_000);

    it("keeps the names of a fully read chat in a busy batch, and marks the chat that ran out of budget", async () => {
        const ada = await addUser("ada");
        const [early = "", late = "", after = ""] = [await addThread(OWNER, "x"), await addThread(OWNER, "y"), await addThread(OWNER, "z")].toSorted((a, b) =>
            a.localeCompare(b),
        );

        await grant(early, ada, OWNER);
        // More live grants than the request's row budget, on the middle chat of the same batch.
        await grantMany(
            Array.from({ length: GRANT_ROWS_BUDGET + 300 }, (_, index) => {
                return { threadId: late, userId: `p-${String(index)}` };
            }),
        );
        await grant(after, ada, OWNER);

        const found = await participantsOf(OWNER);
        const byThread = new Map(found.map((row: any) => [row.threadId, row]));

        expect(byThread.get(early)).toMatchObject({ count: 1, coverage: "complete" });
        expect(byThread.get(early).people.map((person: any) => person.name)).toEqual(["ada"]);
        expect(byThread.get(late)).toMatchObject({ coverage: "incomplete" });
        expect(byThread.get(late).count).toBeGreaterThan(MAX_PARTICIPANTS_SHOWN);
        expect(byThread.get(late).count).toBeLessThanOrEqual(GRANT_ROWS_BUDGET);
        expect(byThread.has(after)).toBe(false);
    }, 120_000);

    it("reads at most a fixed number of chats per request and gives the rest no entry", async () => {
        const ada = await addUser("ada");
        const ids: string[] = [];

        await run(async (ctx) => {
            for (let index = 0; index < 200; index += 1) {
                ids.push(
                    (await ctx.db.insert("threads", {
                        createdAt: index + 1,
                        status: "active",
                        title: `c${String(index)}`,
                        updatedAt: 1,
                        userId: OWNER,
                    })) as string,
                );
            }
        });
        await grantMany(
            ids.map((threadId) => {
                return { threadId, userId: ada };
            }),
        );

        const rows = await participantsOf(OWNER, 200);
        const listedIds = new Set(rows.map((row: any) => row.threadId));

        // The chats past the cap get no entry: they show as plain rows, never as shared.
        expect(rows).toHaveLength(MAX_PARTICIPANT_CHATS);
        expect(rows.every((row: any) => row.coverage === "complete")).toBe(true);
        expect(listedIds.size).toBe(MAX_PARTICIPANT_CHATS);
    }, 120_000);

    it("never spends more than the row budget when two batches read at once", async () => {
        const ids: string[] = [];

        await run(async (ctx) => {
            for (let index = 0; index < 50; index += 1) {
                ids.push(
                    (await ctx.db.insert("threads", {
                        createdAt: index + 1,
                        status: "active",
                        title: `c${String(index)}`,
                        updatedAt: 1,
                        userId: OWNER,
                    })) as string,
                );
            }
        });
        // 50 chats in two batches, 60 distinct live grants each: 3,000 rows against a budget of 2,000.
        await grantMany(
            ids.flatMap((threadId, chat) =>
                Array.from({ length: 60 }, (_, person) => {
                    return { threadId, userId: `u-${String(chat)}-${String(person)}` };
                }),
            ),
        );

        const rows = await participantsOf(OWNER, 50);
        const total = rows.reduce((sum: number, row: any) => sum + row.count, 0);

        expect(total).toBeLessThanOrEqual(GRANT_ROWS_BUDGET);
        expect(total).toBeGreaterThan(GRANT_ROWS_BUDGET - 250);
        expect(rows.some((row: any) => row.coverage === "incomplete")).toBe(true);
    }, 120_000);

    it("refuses a page larger than the cap", async () => {
        await expect(participantsOf(OWNER, 201)).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.paginationOpts") });
        await expect(participantsOf(OWNER, 0)).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.paginationOpts") });
        await expect(participantsOf(OWNER, 200)).resolves.toEqual([]);
    });
});
