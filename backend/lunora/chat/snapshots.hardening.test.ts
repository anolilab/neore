/**
 * Snapshot links under pressure, on the harness: the content of tool details (a JSON null, media), a read that spends the byte budget on
 * its last row, the maker's cap when creates on different owners' shards race, the reader's failures (a session that cannot be read,
 * the per-link rate limit) and a lock that must not move a chat's cutoff back. The basics are in `snapshots.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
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

// A create that races another: a hook before its first write (what another shard's create or an account's erasure does in that
// window), and places other creates take just before this one's insert. Every delete a create makes through `systemDb` is recorded, so a
// test can tell a back-out the create did from a rollback the harness does on any rejected mutation.
const race = vi.hoisted(() => {
    return {
        /** Runs right after the next insert into the named table, once. */
        afterInsertInto: new Map<string, () => void>(),
        /** Runs right before the named table's next `findMany`, every time while set: what another shard writes between a claim's two reads. */
        beforeFind: new Map<string, (db: any) => Promise<unknown>>(),
        beforeFirstInsert: undefined as ((db: any) => Promise<unknown>) | undefined,
        clashSlotInserts: 0,
        deletes: [] as string[],
        /** A table whose next delete throws, as a `.global()` write that fails part-way through a removal does. */
        failDeleteOf: undefined as string | undefined,
        /** Runs the next time the named table is opened for a read or write, once. */
        onOpen: new Map<string, () => void>(),
    };
});

vi.mock("../lib/rls/scope", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/rls/scope")>();

    return {
        ...original,
        systemDb: (context: never) => {
            const db = original.systemDb(context);

            return new Proxy(db as object, {
                get: (target, property) => {
                    const value = Reflect.get(target, property, target);

                    if ((property === "insert" || property === "delete") && typeof value === "function") {
                        return async (...writeArguments: unknown[]) => {
                            if (property === "delete") {
                                race.deletes.push(String(writeArguments[0]));

                                if (race.failDeleteOf === writeArguments[0]) {
                                    race.failDeleteOf = undefined;

                                    throw new Error("the delete failed");
                                }
                            } else {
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

                            const written = await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, writeArguments);

                            // Time passing right after a given write: a create that stalled before its next one.
                            const stall = property === "insert" ? race.afterInsertInto.get(String(writeArguments[0])) : undefined;

                            if (stall !== undefined) {
                                race.afterInsertInto.delete(String(writeArguments[0]));
                                stall();
                            }

                            return written;
                        };
                    }

                    // Time passing when the create first opens a table to read: a create that stalled before a claim's round.
                    const opened = typeof property === "string" ? race.onOpen.get(property) : undefined;

                    if (opened !== undefined) {
                        race.onOpen.delete(property as string);
                        opened();
                    }

                    const beforeFind = typeof property === "string" ? race.beforeFind.get(property) : undefined;

                    if (beforeFind !== undefined && value !== null && typeof value === "object") {
                        return new Proxy(value as object, {
                            get: (table, method) => {
                                const member = Reflect.get(table, method, table);

                                if (method !== "findMany" || typeof member !== "function") {
                                    return typeof member === "function" ? member.bind(table) : member;
                                }

                                return async (...findArguments: unknown[]) => {
                                    await beforeFind(target as never);

                                    return await (member as (...rest: unknown[]) => Promise<unknown>).apply(table, findArguments);
                                };
                            },
                        });
                    }

                    return typeof value === "function" ? value.bind(target) : value;
                },
            });
        },
    };
});

/** What the create deletes to take back its three rows, in the order that leaves nothing unreachable (`snapshot-store.ts#deleteSnapshotRows`): the link last. */
const BACKED_OUT = ["chatSnapshotBodies", "chatSnapshotSlots", "chatSnapshots"];

const { default: schema } = await import("../schema");
const snapshots = await import("./snapshots");
const { eraseChatSnapshotsBatch } = await import("./gdpr");
const deletionSteps = await import("../gdpr/steps/deletion-steps");
const { SNAPSHOT_CREATE_LEASE_MS, SNAPSHOT_ERASE_MARGIN_MS, snapshotCreatesInFlightUntil } = await import("./lib/snapshot-lease");
const { SNAPSHOT_REMOVAL_BATCH } = await import("./lib/snapshot-store");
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
    race.clashSlotInserts = 0;
    race.failDeleteOf = undefined;
    race.beforeFirstInsert = undefined;
    race.afterInsertInto.clear();
    race.beforeFind.clear();
    race.onOpen.clear();
    race.deletes.length = 0;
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
    const grantAdminWithLinks = async (count: number, extra: { expiresAt?: number; lapsedIndex?: number } = {}) => {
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
                    ...(index === extra.lapsedIndex && extra.expiresAt !== undefined && { expiresAt: extra.expiresAt }),
                    ownerId: STRANGER,
                    slot: index,
                    tokenHash: `made-${String(index)}`,
                },
                otherChat,
            );
        }
    };

    const madeByAdmin = async () => ((await rows("chatSnapshots")) as { createdBy: string }[]).filter((row) => row.createdBy === ADMIN);

    const createAsAdmin = async () => await create({}, ADMIN);

    it("refuses the create that loses a race for the last place, having written nothing of its own to take back", async () => {
        await seedChat();
        await grantAdminWithLinks(49);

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
        // been the 50th link. The refusal is the check; the harness rolls any rejected mutation back whole, so the rows left show nothing, and a
        // refusal that comes before the create has written anything has nothing to take back.
        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        expect(race.deletes).toEqual([]);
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

    it("stays within the Worker's 50 `.global()` statements in its worst case: three rounds for a place, an expired holder, the back-out", async () => {
        await seedChat();
        await grantAdminWithLinks(48, { expiresAt: NOW - 1, lapsedIndex: 20 });

        // The two free places (48, 49) are each taken just before it writes, so it goes a third round and takes the expired link's (20), whose
        // row it deletes; the maker's grant is then withdrawn, so it backs out the three rows it wrote.
        race.clashSlotInserts = 2;
        race.beforeFirstInsert = async (db) => {
            const grants = await db.threadAccess.findMany({ consistency: "primary", where: { userId: ADMIN } });

            for (const grant of grants.page as { _id: string }[]) {
                await db.delete("threadAccess", grant._id);
            }
        };

        const { cost } = await measureDb(async () => await expect(createAsAdmin()).rejects.toMatchObject({ code: "FORBIDDEN" }));

        // Every statement on a `.global()` table, whoever makes it: the create's own, and the few of the racing writes above that the harness
        // runs inside this call (a deployed create runs none of them). A delete is two statements deployed (it reads the row, then removes
        // it) and one here, so each delete the create made counts once more.
        expect(cost.global + race.deletes.length).toBeLessThanOrEqual(50);
    });

    it("gives the place of a link that has lapsed to the next create, before the sweep has taken it", async () => {
        await seedChat();
        await grantAdminWithLinks(50, { expiresAt: NOW - 1, lapsedIndex: 7 });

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

    it("keeps a link that a failed removal could not free the place of, so a retry finds it and frees the place", async () => {
        await seedChat();
        await grantAdminWithLinks(50);

        const [first] = (await rows("chatSnapshots")) as { _id: string; bodyId: string; slotId: string }[];
        const { deleteSnapshotRows } = await import("./lib/snapshot-store");

        // The `.global()` deletes are not one transaction, and the harness rolls back a mutation that throws, so the removal runs inside a
        // `run` that catches the failure: what it had written before the throw is what a deployed one leaves behind.
        race.failDeleteOf = "chatSnapshotSlots";
        await harness.run(async (ctx: any) => {
            await expect(deleteSnapshotRows(ctx, [first as never])).rejects.toThrow("the delete failed");
        });

        // The content is gone, the place still counts, and the link is still there to be revoked again.
        expect(((await rows("chatSnapshots")) as { _id: string }[]).some((row) => row._id === first!._id)).toBe(true);
        expect(((await rows("chatSnapshotSlots")) as { _id: string }[]).some((row) => row._id === first!.slotId)).toBe(true);

        await expect(as(ADMIN).mutation(snapshots.revokeSnapshot as never, { snapshotId: first!._id } as never)).resolves.toBeNull();

        expect(((await rows("chatSnapshots")) as { _id: string }[]).some((row) => row._id === first!._id)).toBe(false);
        expect(((await rows("chatSnapshotSlots")) as { _id: string }[]).some((row) => row._id === first!.slotId)).toBe(false);
        await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
    });

    it("counts a link whose place a failed removal already freed, so the maker does not exceed the cap while it waits for the retry", async () => {
        await seedChat();
        await grantAdminWithLinks(49);

        const [first] = (await rows("chatSnapshots")) as { _id: string; bodyId: string; slotId: string }[];

        // The link's place and body are gone and the link is not: it holds no place, and is counted against the range.
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("chatSnapshotBodies", first!.bodyId);
            await ctx.db.delete("chatSnapshotSlots", first!.slotId);
        });

        // 49 links, one of them holding no place: one more fits, taking the freed place's number, and then the cap is held at 50.
        await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        expect(await madeByAdmin()).toHaveLength(50);
    });

    it("answers a create that lost its race for a place three times, with places still free, as busy and not as a full cap", async () => {
        await seedChat();
        await grantAdminWithLinks(10);

        // Each round another create takes the very place this one is about to insert; 40 are free throughout.
        race.clashSlotInserts = 3;

        await expect(createAsAdmin()).rejects.toMatchObject({ code: "CONFLICT", data: { code: "SNAPSHOT_BUSY" } });
        expect(await madeByAdmin()).toHaveLength(10);
        // Nothing stood in its way once the race was over: the retry succeeds without a revoke.
        await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
    });

    describe("a revoke or another create landing between the claim's two reads", () => {
        /** What a revoke on another shard does: the body, the place, then the link (`snapshot-store.ts#deleteSnapshotRows`). */
        const revokeLink = async (db: any, tokenHash: string) => {
            const { page } = await db.chatSnapshots.findMany({ consistency: "primary", limit: 60, where: { createdBy: ADMIN } });
            const link = (page as { _id: string; bodyId: string; slotId: string; tokenHash: string }[]).find((row) => row.tokenHash === tokenHash)!;

            await db.delete("chatSnapshotBodies", link.bodyId);
            await db.delete("chatSnapshotSlots", link.slotId);
            await db.delete("chatSnapshots", link._id);
        };

        /** What a create on another shard leaves once it is through: a place, a body and a link. */
        const takePlace = async (db: any, slot: number) => {
            const slotId = await db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: ADMIN, expiresAt: NOW + 30 * DAY_MS, slot });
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
                tokenHash: `raced-${String(slot)}`,
            });
        };

        it("makes the link the create read and a revoke then removed not count against the places, so the create that fits is not refused", async () => {
            await seedChat();
            await grantAdminWithLinks(49);

            // The create has read 49 links in places 0 … 48. Before it reads the places, another create takes 49 and a revoke removes the link
            // and the place at 0: the places it reads are 1 … 49, and its links still name the revoked one, which holds none of them.
            race.beforeFind.set("chatSnapshotSlots", async (db) => {
                race.beforeFind.delete("chatSnapshotSlots");
                await takePlace(db, 49);
                await revokeLink(db, "made-0");
            });

            // 49 links remain (48 and the one that took 49): room for one at place 0, and a fresh attempt would have made it without a revoke.
            await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
            expect(await madeByAdmin()).toHaveLength(50);
            expect(((await rows("chatSnapshotSlots")) as { slot: number }[]).map((row) => row.slot).toSorted((a, b) => a - b)).toEqual(
                Array.from({ length: 50 }, (_unused, index) => index),
            );
        });

        it("answers busy, not a full cap, when the two reads keep disagreeing through every round", async () => {
            await seedChat();
            await grantAdminWithLinks(49);

            // Each round, between the create's read of the links and of the places, a revoke removes a link and another create takes a place
            // (49, then each place the last revoke freed): the cap stays full by the places while the links it read never match them.
            let rounds = 0;

            race.beforeFind.set("chatSnapshotSlots", async (db) => {
                await takePlace(db, rounds === 0 ? 49 : rounds - 1);
                await revokeLink(db, `made-${String(rounds)}`);
                rounds += 1;
            });

            await expect(createAsAdmin()).rejects.toMatchObject({ code: "CONFLICT", data: { code: "SNAPSHOT_BUSY" } });
            expect(rounds).toBe(3);

            // Nothing is in its way once the revokes stop: the retry succeeds without another one.
            race.beforeFind.clear();
            await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });
        });

        it("still answers a full cap when every link the create counted as holding no place is still there", async () => {
            await seedChat();
            await grantAdminWithLinks(49);

            const [first] = (await rows("chatSnapshots")) as { bodyId: string; slotId: string }[];

            // A failed removal freed this link's place and body and left the link: it is counted, and another create takes the last place.
            await harness.run(async (ctx: any) => {
                await ctx.db.delete("chatSnapshotBodies", first!.bodyId);
                await ctx.db.delete("chatSnapshotSlots", first!.slotId);
            });
            race.beforeFind.set("chatSnapshotSlots", async (db) => {
                race.beforeFind.delete("chatSnapshotSlots");
                await takePlace(db, 49);
            });

            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        });
    });

    it("takes back a create that a guest merge pushed over the cap between its claim and its insert", async () => {
        await seedChat();
        await grantAdminWithLinks(40);

        // After the create read the maker's 40 links and chose place 40, a merge moves ten links that hold none of the maker's places.
        race.beforeFirstInsert = async (db) => {
            for (let index = 0; index < 10; index += 1) {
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
                    threadId,
                    tokenHash: `merged-late-${String(index)}`,
                });
            }
        };

        await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        // The create took back its own three rows (the harness then rolls the refused mutation back whole, merge and all).
        expect(race.deletes).toEqual(BACKED_OUT);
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

        // A chat holds at most ten links, so each link a create makes is moved to the other chat before the next create.
        const createAndFile = async (chat: string) => {
            await expect(createAsAdmin()).resolves.toMatchObject({ token: expect.any(String) });

            const made = ((await rows("chatSnapshots")) as { _id: string; createdBy: string; threadId: string }[]).filter(
                (row) => row.createdBy === ADMIN && row.threadId === threadId,
            );

            for (const row of made) {
                await harness.run(async (ctx: any) => await ctx.db.patch("chatSnapshots", row._id, { threadId: chat }));
            }
        };

        it("lets a maker with room create beside a place held above the range the merged links left, up to the cap and no further", async () => {
            await seedChat();
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );
            const chat = await otherChat();

            // Place 45 is the maker's own; 20 merged links shrink the range to 30. The maker holds 21 live links, far under the cap of 50.
            await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: 45, tokenHash: "high" }, chat);

            for (let index = 0; index < 20; index += 1) {
                await insertLink(
                    { createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, slotOwner: "guest-merged", tokenHash: `merged-${String(index)}` },
                    chat,
                );
            }

            // The place held above the range counts against it: 21 + 29 links fill the cap, and the 30th place is not handed out.
            for (let created = 0; created < 29; created += 1) {
                await createAndFile(chat);
            }

            expect(await madeByAdmin()).toHaveLength(50);
            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
            expect(await madeByAdmin()).toHaveLength(50);
        });

        it("keeps every place the maker holds inside what the merged links left, with two held above the range", async () => {
            await seedChat();
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );
            const chat = await otherChat();

            for (const slot of [45, 46]) {
                await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot, tokenHash: `high-${String(slot)}` }, chat);
            }

            for (let index = 0; index < 20; index += 1) {
                await insertLink(
                    { createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, slotOwner: "guest-merged", tokenHash: `merged-${String(index)}` },
                    chat,
                );
            }

            // 22 live links: 28 more fit, one place each below slot 28, and the places held above never push the total over 50.
            for (let created = 0; created < 28; created += 1) {
                await createAndFile(chat);
            }

            expect(await madeByAdmin()).toHaveLength(50);
            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
        });

        it("refuses a create whose place would run the maker's places past what the merged links left, though the links alone are under the cap", async () => {
            await seedChat();
            await harness.run(
                async (ctx: any) => await ctx.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "admin", threadId, userId: ADMIN }),
            );
            const chat = await otherChat();

            // 20 merged links leave room for 30 places. The maker holds one link at place 45 and 29 places (0 … 28) that no link has taken yet
            // (creates that claimed and have not written): 21 links, far under the cap, but 30 places fill the range with the one held above it.
            await insertLink({ createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: 45, tokenHash: "high" }, chat);

            for (let index = 0; index < 20; index += 1) {
                await insertLink(
                    { createdAt: NOW, createdBy: ADMIN, ownerId: STRANGER, slot: index, slotOwner: "guest-merged", tokenHash: `merged-${String(index)}` },
                    chat,
                );
            }

            await harness.run(async (ctx: any) => {
                for (let slot = 0; slot < 29; slot += 1) {
                    await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: ADMIN, expiresAt: NOW + 30 * DAY_MS, slot });
                }
            });

            await expect(createAsAdmin()).rejects.toMatchObject({ data: { code: "SNAPSHOT_TOO_MANY" } });
            expect(await madeByAdmin()).toHaveLength(21);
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

        const attempt = async (userId: string) => await create({}, userId);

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

                race.deletes.length = 0;
                race.beforeFirstInsert = async (db) => {
                    await db.insert("accountMoves", { createdAt: NOW, kind: "erasing", userId: erased });
                };

                await expect(
                    as(ADMIN).mutation(
                        snapshots.createSnapshot as never,
                        { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
                    ),
                ).rejects.toMatchObject({ code: "FORBIDDEN" });
                expect(race.deletes).toEqual(BACKED_OUT);
            }
        });

        it("still makes a snapshot for an account no erasure has marked", async () => {
            await seedChat();
            await grantAdmin();
            await markErasing(STRANGER);

            await expect(attempt(ADMIN)).resolves.toMatchObject({ token: expect.any(String) });
        });

        it("answers the create's own refusal, and leaves the link in place, when the back-out of a written link fails at its place", async () => {
            await seedChat();
            await grantAdmin();

            const { digest } = await draftOf(ADMIN);

            race.deletes.length = 0;
            race.failDeleteOf = "chatSnapshotSlots";
            race.beforeFirstInsert = async (db) => {
                await db.insert("accountMoves", { createdAt: NOW, kind: "erasing", userId: ADMIN });
            };

            await expect(
                as(ADMIN).mutation(snapshots.createSnapshot as never, { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never),
            ).rejects.toMatchObject({ code: "FORBIDDEN" });

            // The ordered removal stopped at the place, before the link: the link is still there for a revoke or the sweep to find.
            expect(race.deletes).toEqual(["chatSnapshotBodies", "chatSnapshotSlots"]);
        });

        describe("a create that began before the mark, against the erasure's last drain", () => {
            const LAPSED = NOW + SNAPSHOT_CREATE_LEASE_MS + 1;
            const DRAINABLE = NOW + SNAPSHOT_CREATE_LEASE_MS + SNAPSHOT_ERASE_MARGIN_MS;
            const TABLES = ["chatSnapshotSlots", "chatSnapshotBodies", "chatSnapshots"] as const;

            /** Rows of the three tables that name the account, as the erasure's drain looks for them. */
            const naming = async (userId: string) => {
                const named: unknown[] = [];

                for (const table of TABLES) {
                    const all = (await rows(table)) as { createdBy: string; ownerId?: string }[];

                    named.push(...all.filter((row) => row.createdBy === userId || row.ownerId === userId));
                }

                return named;
            };

            const drain = async (userId: string) => {
                for (let round = 0; round < 40; round += 1) {
                    const { hasMore } = (await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, userId))) as { hasMore: boolean };

                    if (!hasMore) {
                        return;
                    }
                }

                throw new Error("the drain never finished");
            };

            const waitUntil = async (userId: string) =>
                (await harness.run(async (ctx: any) => await snapshotCreatesInFlightUntil(ctx, userId, Date.now()))) as number | null;

            /** What a create that died after its `written`th write left: its place, then its body, then its link, as `createSnapshot` writes them. */
            const leaveRows = async (written: 1 | 2 | 3) =>
                await harness.run(async (ctx: any) => {
                    const expiresAt = Date.now() + 7 * DAY_MS;
                    const slotId = await ctx.db.insert("chatSnapshotSlots", { claimedAt: Date.now(), createdBy: ADMIN, expiresAt, slot: 0 });

                    if (written === 1) {
                        return;
                    }

                    const bodyId = await ctx.db.insert("chatSnapshotBodies", { createdBy: ADMIN, expiresAt, messages: [], ownerId: OWNER });

                    if (written === 2) {
                        return;
                    }

                    await ctx.db.insert("chatSnapshots", {
                        audience: "anyone",
                        bodyId,
                        createdAt: Date.now(),
                        createdBy: ADMIN,
                        expiresAt,
                        includesToolDetails: false,
                        messageCount: 0,
                        ownerId: OWNER,
                        slotId,
                        threadId,
                        tokenHash: "late",
                    });
                });

            it.each([
                ["its place", "open", "chatSnapshotSlots", []],
                ["its body", "after", "chatSnapshotSlots", ["chatSnapshotSlots"]],
                ["its link", "after", "chatSnapshotBodies", ["chatSnapshotBodies", "chatSnapshotSlots"]],
            ] as const)(
                "writes nothing past its lease: stalled before %s, it takes back what it wrote and answers busy",
                async (_label, when, table, written) => {
                    await seedChat();
                    await grantAdmin();

                    const { digest } = await draftOf(ADMIN);

                    race.deletes.length = 0;
                    (when === "open" ? race.onOpen : race.afterInsertInto).set(table, () => vi.setSystemTime(LAPSED));

                    await expect(
                        as(ADMIN).mutation(
                            snapshots.createSnapshot as never,
                            { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
                        ),
                    ).rejects.toMatchObject({ data: { code: "SNAPSHOT_BUSY" } });

                    // The create's own back-out, in the order that leaves nothing unreachable (a rollback by the harness deletes nothing through here).
                    expect(race.deletes).toEqual(written);
                    expect(await naming(ADMIN)).toEqual([]);
                },
            );

            it.each([
                ["body", "chatSnapshotBodies"],
                ["place", "chatSnapshotSlots"],
            ] as const)(
                "answers busy, and still tries to take back the other row, when the delete of the %s fails before the link was written",
                async (_label, failing) => {
                    await seedChat();
                    await grantAdmin();

                    const { digest } = await draftOf(ADMIN);

                    race.deletes.length = 0;
                    race.failDeleteOf = failing;
                    race.afterInsertInto.set("chatSnapshotBodies", () => vi.setSystemTime(LAPSED));

                    // The retryable answer is the create's own, not the cleanup's failure.
                    await expect(
                        as(ADMIN).mutation(
                            snapshots.createSnapshot as never,
                            { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
                        ),
                    ).rejects.toMatchObject({ code: "CONFLICT", data: { code: "SNAPSHOT_BUSY" } });

                    // Neither delete waited for the other: both ran, the body's first.
                    expect(race.deletes).toEqual(["chatSnapshotBodies", "chatSnapshotSlots"]);
                },
            );

            it("keeps a create that finishes inside its lease, whatever the clock did in between", async () => {
                await seedChat();
                await grantAdmin();

                const { digest } = await draftOf(ADMIN);

                race.afterInsertInto.set("chatSnapshotSlots", () => vi.setSystemTime(NOW + SNAPSHOT_CREATE_LEASE_MS - 1000));

                await expect(
                    as(ADMIN).mutation(
                        snapshots.createSnapshot as never,
                        { audience: "anyone", days: 7, digest, includeToolDetails: false, threadId } as never,
                    ),
                ).resolves.toMatchObject({ token: expect.any(String) });
                expect(await rows("chatSnapshots")).toHaveLength(1);
            });

            /**
             * The erasure's last phase as the workflow runs it (`deletion-workflow.ts`): ask the real step whether a create that began before the
             * mark could still write, sleep a minute while it names a time, drain only once it answers null. `late` is a write that lands when
             * the clock reaches its time, in the middle of a sleep or after the drain if the step let the drain start before it.
             */
            const finalPhase = async (erased: string, late: { at: number; run: () => Promise<unknown> }) => {
                let pending: typeof late | undefined = late;

                for (let round = 0; round < 6; round += 1) {
                    const { until } = (await harness.run(
                        async (ctx: any) => await ctx.runMutation(deletionSteps.snapshotCreatesInFlight, { userId: erased }),
                    )) as { until: number | null };

                    if (until === null) {
                        break;
                    }

                    const wake = Date.now() + 60_000;

                    if (pending !== undefined && pending.at <= wake) {
                        vi.setSystemTime(pending.at);
                        await pending.run();
                        pending = undefined;
                    }

                    vi.setSystemTime(wake);
                }

                await drain(erased);

                if (pending !== undefined) {
                    vi.setSystemTime(Math.max(Date.now(), pending.at));
                    await pending.run();
                }
            };

            const seedStranger = async () =>
                await harness.run(async (ctx: any) => {
                    const expiresAt = NOW + 7 * DAY_MS;
                    const slotId = await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: STRANGER, expiresAt, slot: 0 });
                    const bodyId = await ctx.db.insert("chatSnapshotBodies", { createdBy: STRANGER, expiresAt, messages: [], ownerId: STRANGER });

                    await ctx.db.insert("chatSnapshots", {
                        audience: "anyone",
                        bodyId,
                        createdAt: NOW,
                        createdBy: STRANGER,
                        expiresAt,
                        includesToolDetails: false,
                        messageCount: 0,
                        ownerId: STRANGER,
                        slotId,
                        threadId,
                        tokenHash: "stranger",
                    });
                });

            it.each([ADMIN, OWNER])(
                "leaves no row naming %s after the erasure: its last drain waits out a create that began before the mark, whichever write the create died after",
                async (erased) => {
                    for (const written of [1, 2, 3] as const) {
                        await harness.run(async (ctx: any) => {
                            for (const table of [...TABLES, "accountMoves"] as const) {
                                const all = (await ctx.db.query(table).collect()) as { _id: string }[];

                                for (const row of all) {
                                    await ctx.db.delete(table, row._id);
                                }
                            }
                        });
                        vi.setSystemTime(NOW);
                        await seedStranger();
                        await markErasing(erased);
                        // The first drain, before the create writes.
                        await drain(erased);

                        // The create began before the mark and writes inside its lease, after that drain; its process dies, so no look and no back-out.
                        vi.setSystemTime(NOW + 5000);
                        await finalPhase(erased, { at: NOW + 30_000, run: async () => await leaveRows(written) });

                        expect(await naming(erased)).toEqual([]);
                        // An account no erasure marks keeps its place, body and link.
                        expect(await naming(STRANGER)).toHaveLength(3);
                    }
                },
            );

            it("waits for no account that no erasure marks, and for no longer than the earliest mark's lease and margin", async () => {
                expect(await waitUntil(STRANGER)).toBeNull();

                await markErasing(ADMIN);
                await harness.run(async (ctx: any) => await ctx.db.insert("accountMoves", { createdAt: NOW + 30_000, kind: "erasing", userId: ADMIN }));

                expect(await waitUntil(ADMIN)).toBe(DRAINABLE);
                expect(await waitUntil(STRANGER)).toBeNull();

                vi.setSystemTime(DRAINABLE - 1);
                expect(await waitUntil(ADMIN)).toBe(DRAINABLE);
            });

            it("drains a set larger than one page, each call within the 50 `.global()` statements", async () => {
                await seedChat();

                const pages = SNAPSHOT_REMOVAL_BATCH * 3;

                for (let index = 0; index < pages; index += 1) {
                    await insertLink({ createdAt: NOW, createdBy: OWNER, ownerId: OWNER, slot: index, tokenHash: `own-${String(index)}` });
                }

                // What dead creates left: bodies and places no link names, more than a page of each.
                await harness.run(async (ctx: any) => {
                    for (let index = 0; index < pages; index += 1) {
                        await ctx.db.insert("chatSnapshotBodies", { createdBy: OWNER, expiresAt: NOW + DAY_MS, messages: [], ownerId: OWNER });
                        await ctx.db.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: OWNER, expiresAt: NOW + DAY_MS, slot: pages + index });
                    }
                });

                const count = async () => {
                    let total = 0;

                    for (const table of TABLES) {
                        const all = (await rows(table)) as unknown[];

                        total += all.length;
                    }

                    return total;
                };
                let calls = 0;

                for (;;) {
                    const before = await count();
                    const { cost, result } = await measureDb(async () => await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER)));

                    // A delete reads the row and removes it deployed, so each row gone counts once more than the harness's single statement.
                    expect(cost.global + (before - (await count()))).toBeLessThanOrEqual(50);
                    calls += 1;

                    if (!(result as { hasMore: boolean }).hasMore) {
                        break;
                    }
                }

                expect(calls).toBeGreaterThan(3);
                expect(await naming(OWNER)).toEqual([]);
            });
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
        expect(race.deletes).toEqual(BACKED_OUT);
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
        expect(race.deletes).toEqual(BACKED_OUT);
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
