/**
 * Snapshot links and an account's erasure, on the harness: a create the erasing mark overtakes, the wait before the erasure's last drain,
 * and a create whose maker loses access after it was authorised. The hooks and the link fixture are in `test/snapshot-race.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { insertPlacedLink, race, resetRace, shard } from "../../test/snapshot-race";
import { ADMIN, createSnapshotKit, NOW, ORG, OWNER, STRANGER } from "../../test/snapshot-test-kit";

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
const { eraseChatSnapshotsBatch } = await import("./gdpr");
const deletionSteps = await import("../gdpr/steps/deletion-steps");
const { SNAPSHOT_REMOVAL_BATCH } = await import("./lib/snapshot-store");
const { ONE_DAY_MS: DAY_MS } = await import("../lib/constants");
const { SNAPSHOT_CREATE_LEASE_MS, SNAPSHOT_ERASE_MARGIN_MS, snapshotCreatesInFlightUntil } = await import("./lib/snapshot-lease");

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const { addMember, as, create, draftOf, insertLink, rows, seedChat } = createSnapshotKit({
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

describe("a create beside an erasure or a removed grant", () => {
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

                // The mark is a `.global()` row the refused create does not take back (the erasure that wrote it is still running), so
                // it is cleared here for the next case, which asks for a draft from an account that is not being erased.
                await harness.run(async (ctx: any) => {
                    const { page } = await ctx.db.accountMoves.findMany({});

                    for (const move of page as { _id: string }[]) {
                        await ctx.db.delete("accountMoves", move._id);
                    }
                });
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
                    await insertPlacedLink(ctx.db, {
                        claimedAt: Date.now(),
                        createdAt: Date.now(),
                        createdBy: ADMIN,
                        expiresAt: Date.now() + 7 * DAY_MS,
                        ownerId: OWNER,
                        slot: 0,
                        ...(written === 1 && { stopAfter: "place" as const }),
                        ...(written === 2 && { stopAfter: "body" as const }),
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
                    await insertPlacedLink(ctx.db, {
                        createdBy: STRANGER,
                        expiresAt: NOW + 7 * DAY_MS,
                        ownerId: STRANGER,
                        slot: 0,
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
                                const all = (await ctx.db[table].findMany({}).then((found: { page: any[] }) => found.page)) as { _id: string }[];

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

                let calls = 0;

                for (;;) {
                    const { cost, result } = await measureDb(async () => await harness.run(async (ctx: any) => await eraseChatSnapshotsBatch(ctx, OWNER)));

                    // A delete reads the row and removes it, two statements the harness's D1 runs and measures.
                    expect(cost.global).toBeLessThanOrEqual(50);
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
});
