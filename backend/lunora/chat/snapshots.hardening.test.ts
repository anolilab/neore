/* eslint-disable unicorn/no-await-expression-member */
/**
 * Snapshot links under pressure, on the harness: the content of tool details (a JSON null, media), a read that spends the byte budget on
 * its last row, the maker's cap when creates on different owners' shards race, the reader's failures (a session that cannot be read,
 * the per-link rate limit) and a lock that must not move a chat's cutoff back. The basics are in `snapshots.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { ADMIN, asText, createSnapshotKit, NOW, ORG, OWNER, STRANGER } from "../../test/snapshot-test-kit";

const registry = vi.hoisted(() => new Map<string, unknown>());
const shard = vi.hoisted(() => {
    return { harness: undefined as unknown as { run: (body: (ctx: any) => Promise<unknown>) => Promise<unknown> } };
});

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: { kind?: string }, args: never) =>
            await shard.harness.run(async (ctx: any) =>
                reference.kind === "mutation" ? await ctx.runMutation(reference, args) : await ctx.runQuery(reference, args),
            ),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { session, sessionFrom } = vi.hoisted(() => {
    const state = { failing: false };

    return {
        session: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            if (state.failing) {
                throw new Error("the session store is down");
            }

            const { userId } = context.auth;

            return userId
                ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, impersonatedBy: undefined, isAdmin: false, name: userId, userId }
                : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const limiter = vi.hoisted(() => {
    return { calls: [] as unknown[] };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async (context: unknown) => {
            limiter.calls.push(context);
        },
    };
});

// A create that races another, or that dies: a hook before its first write (what another shard's create or an account's erasure does in
// that window), the maker's first read of their own links one short (another shard's create landing after it), the second read of
// them failing with the deletes after it too (a worker that stops between its insert and its look), and places other creates take
// just before this one's insert. Every `.global()` statement a create makes through `systemDb` is counted (a write is two).
const race = vi.hoisted(() => {
    return {
        beforeFirstInsert: undefined as ((db: any) => Promise<unknown>) | undefined,
        clashSlotInserts: 0,
        crashAfterFirstMadeRead: false,
        failDeletes: false,
        hideOneMadeLink: false,
        madeReads: 0,
        statements: 0,
    };
});

/** What each write of a `.global()` table costs in D1 statements: it reads the row, then writes it. */
const WRITE_STATEMENTS: Readonly<Record<string, number>> = { delete: 2, insert: 1, patch: 2 };

vi.mock("../lib/rls/scope", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/rls/scope")>();

    return {
        ...original,
        systemDb: (context: never) => {
            const db = original.systemDb(context);

            return new Proxy(db as object, {
                get: (target, property) => {
                    const value = Reflect.get(target, property, target);

                    if (property === "delete" && race.failDeletes) {
                        return async () => {
                            throw new Error("the worker stopped");
                        };
                    }

                    if (typeof property === "string" && property in WRITE_STATEMENTS && typeof value === "function") {
                        return async (...writeArguments: unknown[]) => {
                            race.statements += WRITE_STATEMENTS[property] ?? 1;

                            if (property === "insert") {
                                // The first write of a create, run after it was authorised: what an account's erasure does in that window.
                                const hook = race.beforeFirstInsert;

                                race.beforeFirstInsert = undefined;
                                await hook?.(target as never);

                                // Another create takes the place this one is about to insert, as one on another shard can.
                                if (writeArguments[0] === "chatSnapshotSlots" && race.clashSlotInserts > 0) {
                                    race.clashSlotInserts -= 1;
                                    await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, [
                                        "chatSnapshotSlots",
                                        { ...(writeArguments[1] as object), claimedAt: NOW - 1 },
                                    ]);
                                }
                            }

                            return await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, writeArguments);
                        };
                    }

                    if (typeof value !== "object" || value === null) {
                        return typeof value === "function" ? value.bind(target) : value;
                    }

                    return new Proxy(value as object, {
                        get: (table, method) => {
                            const member = Reflect.get(table, method, table);

                            if (method !== "findMany" && method !== "findFirst") {
                                return typeof member === "function" ? member.bind(table) : member;
                            }

                            return async (query: { where?: { createdBy?: string } }) => {
                                race.statements += 1;

                                if (property === "chatSnapshots" && method === "findMany" && query.where?.createdBy !== undefined) {
                                    race.madeReads += 1;

                                    if (race.crashAfterFirstMadeRead && race.madeReads > 1) {
                                        race.failDeletes = true;

                                        throw new Error("the worker stopped");
                                    }
                                }

                                const result = (await (member as (arguments_: unknown) => Promise<{ page?: unknown[] }>).call(table, query)) as {
                                    page?: unknown[];
                                };

                                if (property === "chatSnapshots" && race.hideOneMadeLink && query.where?.createdBy !== undefined && result.page) {
                                    race.hideOneMadeLink = false;

                                    return { ...result, page: result.page.slice(0, -1) };
                                }

                                return result;
                            };
                        },
                    });
                },
            });
        },
    };
});

const { default: schema } = await import("../schema");
const snapshots = await import("./snapshots");
const { enableThreadLock, lockThread } = await import("../agent/thread-lock");
const { softDeleteThread } = await import("../agent/threads");
const { ONE_DAY_MS: DAY_MS } = await import("../lib/constants");
const { REDACTED } = await import("../lib/secret-redaction");

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const { addMember, addMessage, as, create, draftOf, insertLink, read, rows, seedChat } = createSnapshotKit({
    harness: () => harness,
    snapshots,
    threadId: () => threadId,
});

beforeAll(async () => {
    registerModule(registry, "chat_snapshots", snapshots);
}, 60_000);

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "p".repeat(40);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    shard.harness = harness as never;
    threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Keys", userId: OWNER }))) as string;
});

afterEach(() => {
    session.failing = false;
    race.hideOneMadeLink = false;
    race.clashSlotInserts = 0;
    race.crashAfterFirstMadeRead = false;
    race.failDeletes = false;
    race.madeReads = 0;
    race.statements = 0;
    race.beforeFirstInsert = undefined;
    limiter.calls.length = 0;
    vi.useRealTimers();
    harness.close();
});

describe("what a tool's details hold", () => {
    it("keeps a JSON null in tool details as null, not as a withheld value", async () => {
        await addMessage(0, "user", [asText("go")]);
        await addMessage(1, "assistant", [{ input: { page: null }, toolCallId: "t1", toolName: "lookup", type: "tool-call" }]);
        await addMessage(1, "tool", [{ output: { type: "json", value: { value: null } }, toolCallId: "t1", toolName: "lookup", type: "tool-result" }], {
            stepOrder: 1,
            tool: true,
        });

        const text = JSON.stringify(await draftOf(OWNER, true));

        expect(text).toContain(String.raw`{\"value\":null}`);
        expect(text).not.toContain(REDACTED);
    });

    it("hides the media of a tool result, inline or stored, and keeps the details around it", async () => {
        const svg = "<svg xmlns='http://www.w3.org/2000/svg'><text>private chart</text></svg>";

        await addMessage(0, "user", [asText("draw")]);
        await addMessage(1, "assistant", [{ input: { code: "plot()" }, toolCallId: "t1", toolName: "codeExecution", type: "tool-call" }]);
        await addMessage(
            1,
            "tool",
            [
                {
                    output: {
                        type: "json",
                        value: {
                            results: [
                                { format: "svg", type: "image", value: svg },
                                { format: "png", type: "image", url: "storage:uploads/u/chart.png", value: "" },
                                { type: "text", value: "42" },
                            ],
                            screenshot: "iVBORw0KGgoAAAANSUhEUgAA",
                            stdout: "done",
                        },
                    },
                    toolCallId: "t1",
                    toolName: "codeExecution",
                    type: "tool-result",
                },
            ],
            { stepOrder: 1, tool: true },
        );

        const text = JSON.stringify(await draftOf(OWNER, true));

        expect(text).not.toContain("private chart");
        expect(text).not.toContain("chart.png");
        expect(text).not.toContain("iVBOR");
        expect(text).toContain("[media hidden]");
        expect(text).toContain("done");
        expect(text).toContain("42");
    });
});

describe("reading a chat whose stored rows spend the budget", () => {
    it("refuses a chat whose last read took the budget over though it then reached the top of the path", async () => {
        // The oldest row is the big one: the read crosses the 16 MiB budget on it and finds nothing after it, so "reached the top" is
        // true while the budget is spent. What a reader would see is small (the tool output is not shown without tool details).
        await addMessage(
            0,
            "tool",
            [{ output: { type: "text", value: "x".repeat(1_900_000) }, toolCallId: "call-0", toolName: "fetch", type: "tool-result" }],
            {
                stepOrder: 0,
                tool: true,
            },
        );
        await addMessage(1, "user", [asText("question")]);

        for (let step = 1; step <= 9; step += 1) {
            await addMessage(
                2,
                "tool",
                [{ output: { type: "text", value: "x".repeat(1_750_000) }, toolCallId: `call-${String(step)}`, toolName: "fetch", type: "tool-result" }],
                { stepOrder: step, tool: true },
            );
        }

        await expect(as(OWNER).query(snapshots.previewSnapshot as never, { includeToolDetails: false, threadId } as never)).rejects.toMatchObject({
            data: { code: "SNAPSHOT_TOO_LONG" },
        });
    });
});

describe("the maker's cap across shards", () => {
    /** The grantee holds admin access on `threadId`; `count` live links of theirs on another owner's chat each hold a place (0 … count - 1). */
    const grantAdminWithLinks = async (count: number, extra: { expiresAt?: number; skip?: number } = {}) => {
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );
        const otherChat = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: STRANGER }),
        )) as string;

        for (let index = 0; index < count; index += 1) {
            await insertLink(
                {
                    createdAt: NOW,
                    createdBy: ADMIN,
                    ...(index === extra.skip && extra.expiresAt !== undefined && { expiresAt: extra.expiresAt }),
                    ownerId: STRANGER,
                    slot: index,
                    tokenHash: `made-${String(index)}`,
                },
                otherChat,
            );
        }
    };

    const madeByAdmin = async () => ((await rows("chatSnapshots")) as { createdBy: string }[]).filter((row) => row.createdBy === ADMIN);

    const createAsAdmin = async () => {
        const { digest } = await draftOf(ADMIN);

        return await as(ADMIN).mutation(
            snapshots.createSnapshot as never,
            { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
        );
    };

    it("never holds a 51st link when a create stops between its insert and its look, as the old recount let it", async () => {
        await seedChat();
        await grantAdminWithLinks(50);

        // The count read one link short, the insert in, then the worker stops before it can look again or take its rows back out.
        race.hideOneMadeLink = true;
        race.crashAfterFirstMadeRead = true;

        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        expect(await madeByAdmin()).toHaveLength(50);
        expect(await rows("chatSnapshotSlots")).toHaveLength(50);
    });

    it("refuses the create that loses a race for the last place, and takes nothing of it", async () => {
        await seedChat();
        await grantAdminWithLinks(49);

        const before = { bodies: (await rows("chatSnapshotBodies")).length, links: (await rows("chatSnapshots")).length };

        // Another shard's create takes place 49 and its link after this one read the places and before it writes its own.
        race.beforeFirstInsert = async (db) => {
            const slotId = await db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: ADMIN, expiresAt: NOW + 30 * DAY_MS, slot: 49 });
            const bodyId = await db.insert("chatSnapshotBodies", { createdBy: ADMIN, expiresAt: NOW + 30 * DAY_MS, messages: [], ownerId: STRANGER });

            await db.insert("chatSnapshots", {
                audience: "anyone",
                bodyId,
                createdAt: NOW,
                createdBy: ADMIN,
                expiresAt: NOW + 30 * DAY_MS,
                includesToolDetails: false,
                messageCount: 0,
                ownerId: STRANGER,
                slotId,
                threadId,
                tokenHash: "raced",
            });
        };

        // Refused for want of a place, which it only is because its claim of 49 clashed with the other create's: with no clash it would have
        // been the 50th link. The harness rolls a failed mutation back whole, the other create's rows (written inside it) with its own.
        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        expect(await rows("chatSnapshots")).toHaveLength(before.links);
        expect(await rows("chatSnapshotBodies")).toHaveLength(before.bodies);
        expect(await rows("chatSnapshotSlots")).toHaveLength(49);
    });

    it("takes the next free place after a lost race when one is left", async () => {
        await seedChat();
        await grantAdminWithLinks(48);

        // The place this create read as free (48) is taken by another create before it writes; 49 is still free.
        race.beforeFirstInsert = async (db) => {
            await db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: ADMIN, expiresAt: NOW + 30 * DAY_MS, slot: 48 });
        };

        await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });

        const slots = ((await rows("chatSnapshotSlots")) as { slot: number }[]).map((row) => row.slot).toSorted((a, b) => a - b);

        expect(slots).toEqual(Array.from({ length: 50 }, (_unused, index) => index));
    });

    it("hands out no place twice to creates that run at once", async () => {
        await seedChat();
        await grantAdminWithLinks(40);

        const attempts = await Promise.allSettled(Array.from({ length: 15 }, () => createAsAdmin()));

        expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(10);
        expect(await madeByAdmin()).toHaveLength(50);

        const slots = ((await rows("chatSnapshotSlots")) as { slot: number }[]).map((row) => row.slot);

        expect(new Set(slots).size).toBe(slots.length);
    });

    it("stays within the Worker's 50 `.global()` statements in its worst case: three rounds for a place, an expired holder, the back-out", async () => {
        await seedChat();
        await grantAdminWithLinks(48, { expiresAt: NOW - 1, skip: 20 });

        // The two free places (48, 49) are each taken just before it writes, so it goes a third round and takes the expired link's (20), whose
        // row it deletes; the maker's grant is then withdrawn, so it backs out the three rows it wrote.
        race.clashSlotInserts = 2;
        race.beforeFirstInsert = async (db) => {
            const grants = await db.threadAccess.findMany({ consistency: "primary", where: { userId: ADMIN } });

            for (const grant of grants.page as { _id: string }[]) {
                await db.delete("threadAccess", grant._id);
            }
        };
        race.statements = 0;

        await expect(createAsAdmin()).rejects.toMatchObject({ code: "FORBIDDEN" });
        // What the create itself writes and reads through `systemDb`; the draft's and the checks' reads of other tables (access, membership, the erasing mark, twice) are about 16 more, so the worst case is about 35 of the 50.
        expect(race.statements).toBeGreaterThan(15);
        expect(race.statements).toBeLessThanOrEqual(34);
    });

    it("gives the place of a link that has lapsed to the next create, before the sweep has taken it", async () => {
        await seedChat();
        await grantAdminWithLinks(50, { expiresAt: NOW - 1, skip: 7 });

        await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });

        const slots = ((await rows("chatSnapshotSlots")) as { expiresAt: number; slot: number }[]).filter((row) => row.slot === 7);

        expect(slots).toHaveLength(1);
        expect(slots[0]?.expiresAt).toBeGreaterThan(NOW);
    });

    it("frees the place of a revoked link, so the next create fits", async () => {
        await seedChat();
        await grantAdminWithLinks(50);

        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });

        const [first] = (await rows("chatSnapshots")) as { _id: string }[];

        await as(ADMIN).mutation(snapshots.revokeSnapshot as never, { snapshotId: first?._id } as never);

        await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
        expect(await rows("chatSnapshotSlots")).toHaveLength(50);
    });

    it("counts a link made before places existed against the cap, and leaves the places above it", async () => {
        await seedChat();
        await grantAdminWithLinks(40);

        // Ten links with no place: only the 40 places 0 … 39 fit beside them, and they are all taken.
        for (let index = 0; index < 10; index += 1) {
            await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, tokenHash: `legacy-${String(index)}` });
        }

        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        expect(await as(ADMIN).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(50);
    });

    describe("links a guest merge moved to the maker, which keep the places the guest made them under", () => {
        const otherChat = async () =>
            (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: STRANGER }))) as string;

        it("counts them against the cap, so the account cannot hold 50 of its own beside them", async () => {
            await seedChat();
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );
            const chat = await otherChat();

            for (let index = 0; index < 10; index += 1) {
                await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, tokenHash: `own-${String(index)}` }, chat);
            }

            for (let index = 0; index < 39; index += 1) {
                await insertLink(
                    { createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, slotOwner: "guest-merged", tokenHash: `merged-${String(index)}` },
                    chat,
                );
            }

            // 49 live links: one more fits, and it takes a place below the range the merged ones left (50 less 39).
            await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
            expect(await madeByAdmin()).toHaveLength(50);
            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        });

        it("refuses a create while a place the maker holds lies above the range the merged links left", async () => {
            await seedChat();
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );
            const chat = await otherChat();

            // Place 45 is the maker's own; 20 merged links shrink the range to 30, and places 0 … 29 are free below the one held above it.
            await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: 45, tokenHash: "high" }, chat);

            for (let index = 0; index < 20; index += 1) {
                await insertLink(
                    { createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, slotOwner: "guest-merged", tokenHash: `merged-${String(index)}` },
                    chat,
                );
            }

            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        });

        it("lets the account create again once its merged links are revoked", async () => {
            await seedChat();
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );
            const chat = await otherChat();

            for (let index = 0; index < 50; index += 1) {
                await insertLink(
                    { createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, slotOwner: "guest-merged", tokenHash: `merged-${String(index)}` },
                    chat,
                );
            }

            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });

            const [first] = (await rows("chatSnapshots")) as { _id: string }[];

            await as(ADMIN).mutation(snapshots.revokeSnapshot as never, { snapshotId: first?._id } as never);

            await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
            // The merged link's place (the guest's) went with it; the new link's is the account's own.
            expect(((await rows("chatSnapshotSlots")) as { createdBy: string }[]).filter((row) => row.createdBy === ADMIN)).toHaveLength(1);
        });
    });

    it("reclaims the places an expired link and an unused claim left, with the sweep", async () => {
        await grantAdminWithLinks(3);
        await harness.run(async (ctx: any) => {
            // A create that claimed a place and stopped before its link: only the place, lapsing with the expiry it named.
            await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW - 2 * DAY_MS, createdBy: ADMIN, expiresAt: NOW - 1, slot: 10 });
            await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: ADMIN, expiresAt: NOW + DAY_MS, slot: 11 });
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(snapshots.sweepExpiredSnapshots, {}));

        expect(((await rows("chatSnapshotSlots")) as { slot: number }[]).map((row) => row.slot).toSorted((a, b) => a - b)).toEqual([0, 1, 2, 11]);
    });

    describe("an account being erased", () => {
        const markErasing = async (userId: string) =>
            await harness.run(async (ctx: any) => await ctx.db.insert("accountMoves", { createdAt: NOW, kind: "erasing", userId }));

        const grantAdmin = async () =>
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );

        const attempt = async (userId: string) => {
            const { digest } = await draftOf(userId);

            return await as(userId).mutation(
                snapshots.createSnapshot as never,
                { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
            );
        };

        it("refuses to preview or make a snapshot while the maker's account is being erased", async () => {
            await seedChat();
            await grantAdmin();
            await markErasing(ADMIN);

            await expect(draftOf(ADMIN)).rejects.toMatchObject({ data: { code: "SNAPSHOT_NOT_SHAREABLE" } });
            await expect(
                as(ADMIN).mutation(
                    snapshots.createSnapshot as never,
                    { audience: "anyone", days: 7, digest: "x", includeToolDetails: false, threadId } as never,
                ),
            ).rejects.toMatchObject({ data: { code: "SNAPSHOT_NOT_SHAREABLE" } });
            expect(await rows("chatSnapshots")).toHaveLength(0);
            expect(await rows("chatSnapshotSlots")).toHaveLength(0);
        });

        it("refuses a snapshot of a chat whose owner's account is being erased, whoever asks", async () => {
            await seedChat();
            await grantAdmin();
            await markErasing(OWNER);

            await expect(draftOf(ADMIN)).rejects.toMatchObject({ data: { code: "SNAPSHOT_NOT_SHAREABLE" } });
            await expect(draftOf(OWNER)).rejects.toMatchObject({ data: { code: "SNAPSHOT_NOT_SHAREABLE" } });
        });

        it("backs out every row of a create the erasing mark overtakes after it was authorised, maker's or owner's", async () => {
            await seedChat();
            await grantAdmin();

            for (const erased of [ADMIN, OWNER]) {
                const { digest } = await draftOf(ADMIN);

                race.beforeFirstInsert = async (db) => {
                    await db.insert("accountMoves", { createdAt: NOW, kind: "erasing", userId: erased });
                };

                await expect(
                    as(ADMIN).mutation(
                        snapshots.createSnapshot as never,
                        { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
                    ),
                ).rejects.toMatchObject({ code: "FORBIDDEN" });
                expect(await rows("chatSnapshots")).toHaveLength(0);
                expect(await rows("chatSnapshotBodies")).toHaveLength(0);
                expect(await rows("chatSnapshotSlots")).toHaveLength(0);
            }
        });

        it("still makes a snapshot for an account no erasure has marked", async () => {
            await seedChat();
            await grantAdmin();
            await markErasing(STRANGER);

            await expect(attempt(ADMIN)).resolves.toMatchObject({ token: expect.any(String) });
        });
    });

    it("backs out both rows when the maker's grant is removed after the create was authorised, as an account's erasure does", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );

        const { digest } = await draftOf(ADMIN);

        // The erasure removes the grant, and drains the maker's snapshot rows (none yet), while this create sits between its check and its inserts.
        race.beforeFirstInsert = async (db) => {
            const grants = await db.threadAccess.findMany({ consistency: "primary", where: { userId: ADMIN } });

            for (const grant of grants.page as { _id: string }[]) {
                await db.delete("threadAccess", grant._id);
            }
        };

        await expect(
            as(ADMIN).mutation(snapshots.createSnapshot as never, { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);
    });

    it("backs out an organization link when the maker leaves the organization after the create was authorised, though the grant stays", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { organizationId: ORG });
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN });
        });
        await addMember(OWNER);
        await addMember(ADMIN);

        const { digest } = await draftOf(ADMIN);

        race.beforeFirstInsert = async (db) => {
            const memberships = await db.member.findMany({ consistency: "primary", where: { userId: ADMIN } });

            for (const membership of memberships.page as { _id: string }[]) {
                await db.delete("member", membership._id);
            }
        };

        await expect(
            as(ADMIN).mutation(snapshots.createSnapshot as never, { audience: "organization", days: 7, digest, includeToolDetails: false, threadId } as never),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await rows("chatSnapshots")).toHaveLength(0);
        expect(await rows("chatSnapshotBodies")).toHaveLength(0);
    });

    it("keeps an organization link whose maker is still a member when it looks again", async () => {
        await seedChat();
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { organizationId: ORG });
            await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN });
        });
        await addMember(OWNER);
        await addMember(ADMIN);

        await expect(create({ audience: "organization" }, ADMIN)).resolves.toMatchObject({ token: expect.any(String) });
        expect(await rows("chatSnapshots")).toHaveLength(1);
    });

    it("keeps the rows of a create whose maker still holds the grant when it looks again", async () => {
        await seedChat();
        await harness.run(
            async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
        );

        await expect(create({}, ADMIN)).resolves.toMatchObject({ token: expect.any(String) });
        expect(await rows("chatSnapshots")).toHaveLength(1);
        expect(await rows("chatSnapshotBodies")).toHaveLength(1);
    });

    it("lists a maker's links past the cap, so an account that got over it can revoke them all", async () => {
        const otherChat = (await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Theirs", userId: STRANGER }),
        )) as string;

        for (let index = 0; index < 120; index += 1) {
            await insertLink({ createdAt: NOW - index, createdBy: ADMIN, ownerId: STRANGER, tokenHash: `many-${String(index)}` }, otherChat);
        }

        expect(await as(ADMIN).query(snapshots.listSnapshots as never, {} as never)).toHaveLength(120);
    });
});

describe("reading a link", () => {
    it("fails with the error, not as unavailable, when the viewer's session cannot be read", async () => {
        await seedChat();
        const { token } = await create();

        session.failing = true;

        await expect(read(token)).rejects.toThrow("the session store is down");

        session.failing = false;

        expect(await read(token)).not.toBeNull();
    });

    it("spends the link's own rate limit only for a link that shows its chat", async () => {
        await seedChat();
        const { token } = await create();

        limiter.calls.length = 0;
        await read(token);

        const live = limiter.calls.length;

        await harness.run(async (ctx: any) => await ctx.runMutation(softDeleteThread, { threadId } as never));
        limiter.calls.length = 0;

        expect(await read(token)).toBeNull();
        expect(limiter.calls).toHaveLength(live - 1);
    });
});

describe("the end of a chat's links when it is locked again", () => {
    it("never moves the cutoff back when `lockThread` runs after a later stamp", async () => {
        await seedChat();
        await as(OWNER).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never);

        const later = NOW + 5000;

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { snapshotsEndedAt: later }));
        await as(OWNER).mutation(lockThread as never, { threadId } as never);

        const thread = (await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { snapshotsEndedAt?: number };

        expect(thread.snapshotsEndedAt).toBe(later);
    });
});
