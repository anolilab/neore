/**
 * The maker's cap of snapshot links when creates on different owners' shards race, a revoke or a guest merge lands between a claim's two
 * reads, and the places a merge moved or a sweep reclaimed. The hooks and the link fixture are in `test/snapshot-race.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { insertPlacedLink, race, resetRace, shard } from "../../test/snapshot-race";
import { ADMIN, createSnapshotKit, NOW, OWNER, STRANGER } from "../../test/snapshot-test-kit";

/** What the worst create measures (31), with a few to spare: well under `INVOCATION_D1_QUERIES`, so a regression shows before the limit. */
const WORST_CREATE_STATEMENTS = 35;

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../lib/cross-shard", async () => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.crossShardMock();
});
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.sessionHelpersMock(await importOriginal());
});
vi.mock("../auth", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.authMock(await importOriginal());
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.rateLimiterMock(await importOriginal());
});
vi.mock("../lib/rls/scope", async (importOriginal) => {
    const helpers = await import("../../test/snapshot-race");

    return helpers.rlsScopeMock(await importOriginal());
});

/** What the create deletes to take back its three rows, in the order that leaves nothing unreachable (`snapshot-store.ts#deleteSnapshotRows`): the link last. */
const BACKED_OUT = ["chatSnapshotBodies", "chatSnapshotSlots", "chatSnapshots"];

const { default: schema } = await import("../schema");
const snapshots = await import("./snapshots");
const { ONE_DAY_MS: DAY_MS } = await import("../lib/constants");

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const { as, create, insertLink, rows, seedChat } = createSnapshotKit({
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
    resetRace();
    vi.useRealTimers();
    harness.close();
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
            await insertPlacedLink(db, { createdBy: ADMIN, ownerId: STRANGER, slot: 49, threadId, tokenHash: "raced" });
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
        // runs inside this call (a deployed create runs none of them). A delete is two statements (it reads the row, then removes it), and
        // the harness's D1 runs both, so each is measured. Measured at 32 (31 when a delete counted as one statement and the create's
        // own deletes were added by hand): the one more is the racing grant delete above, which only the harness runs.
        expect(cost.global).toBeLessThanOrEqual(WORST_CREATE_STATEMENTS);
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
        const takePlace = async (db: any, slot: number) =>
            await insertPlacedLink(db, { createdBy: ADMIN, ownerId: STRANGER, slot, threadId, tokenHash: `raced-${String(slot)}` });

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
                await insertPlacedLink(db, { createdBy: ADMIN, ownerId: STRANGER, threadId, tokenHash: `merged-late-${String(index)}` });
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
});
