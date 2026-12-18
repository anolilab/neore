/**
 * The move marker names an account whose pins are being moved or erased. It belongs to the operation that wrote it, is removed when that
 * operation ends, and never outlives every move. A pin write checks the marker, renews the account's lease and checks again; a refused
 * write renews nothing, and a move waits while a lease is in flight.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { beginCleanupErasure } from "../admin/cleanup";
import { markGuestHandedOver, recordGuestMerge } from "./account-merge";
import { ORPHAN_MARKER_GRACE_MS, ORPHAN_MARKER_SWEEP_PAGE, sweepOrphanedEraseMarkers } from "./account-moves-sweep";
import schema from "../schema";
import {
    ADMISSION_RECLAIM_BATCH,
    PIN_WRITE_LEASE_MS,
    admitPinWrite,
    admitPinWriteAs,
    beginAccountMove,
    CLEANUP_ADMISSION_MS,
    erasureStateOf,
    heartbeatCleanupMarker,
    keepCleanupMarker,
    markCleanupDeletionBegun,
    reclaimStaleCleanupCandidates,
    confirmCleanupMarker,
    insertCleanupMarker,
    endAccountMove,
    endAccountMoveFor,
    eraseWaitUntil,
    fencePinsOnShard,
    unfencePinsOnShard,
    isErasing,
    MERGE_MARKER_MAX_AGE_MS,
    isAccountMoving,
    pinWritesInFlightUntil,
    reclaimPinWriteLeases,
    refusesPinWrite,
} from "./account-moves";

describe("the account move marker", () => {
    it("marks an account while its move runs, and leaves no marker once the move ends", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-guest", "merging", 1));

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-guest", 1))).toBe(true);

            await harness.run(async (context: any) => await endAccountMove(context, "user-guest", "merging"));

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-guest", 1))).toBe(false);

            const rows = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ where: { userId: "user-guest" } }));

            expect(rows.page).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("keeps an erasure's marker when an overlapping merge of the same account ends", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await beginAccountMove(context, "user-both", "erasing", 1);
                await beginAccountMove(context, "user-both", "merging", 2);
            });
            await harness.run(async (context: any) => await endAccountMove(context, "user-both", "merging"));

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-both", 1))).toBe(true);

            const rows = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ where: { userId: "user-both" } }));

            expect(rows.page.map((row: { kind: string }) => row.kind)).toStrictEqual(["erasing"]);
        } finally {
            harness.close();
        }
    });

    it("keeps a live merge's marker when a failed cleanup releases only its own erasing marker", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await beginAccountMove(context, "user-cleanup", "merging", Date.now());
                await beginAccountMove(context, "user-cleanup", "erasing", Date.now());
            });
            await harness.run(async (context: any) => await endAccountMove(context, "user-cleanup", "erasing", true));

            const rows = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ where: { userId: "user-cleanup" } }));

            expect(rows.page.map((row: { kind: string }) => row.kind)).toStrictEqual(["merging"]);

            // The success path still clears every marker, once the account record is gone.
            await harness.run(async (context: any) => await beginAccountMove(context, "user-cleanup", "erasing", Date.now()));
            await harness.run(async (context: any) => await endAccountMove(context, "user-cleanup", "erasing"));

            const after = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ where: { userId: "user-cleanup" } }));

            expect(after.page).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("does not add a second marker for a retry of the same operation", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await beginAccountMove(context, "user-guest", "merging", 1);
                await beginAccountMove(context, "user-guest", "merging", 2);
            });

            const rows = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ where: { userId: "user-guest" } }));

            expect(rows.page).toHaveLength(1);
        } finally {
            harness.close();
        }
    });
});

describe("the pin-write lease", () => {
    it("is in flight from the moment a pin write admits itself until its lease runs out", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await admitPinWrite(context, "user-writer", 1000));

            expect(await harness.run(async (context: any) => await pinWritesInFlightUntil(context, "user-writer", 1000))).toBe(1000 + PIN_WRITE_LEASE_MS);
            expect(await harness.run(async (context: any) => await pinWritesInFlightUntil(context, "user-writer", 1000 + PIN_WRITE_LEASE_MS))).toBeNull();
        } finally {
            harness.close();
        }
    });

    it("reclaims at most one batch of expired rows per admission, so a busy account's writes stay within budget", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 50; index += 1) {
                    await context.db.insert("pinWriteLeases", { expiresAt: 1, userId: "user-busy", writerId: `old-${String(index)}` });
                }
            });

            await harness.run(async (context: any) => await admitPinWrite(context, "user-busy", 1000));

            const rows = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-busy" } }));

            // One admission's batch of the fifty expired rows goes, and the admitted write's own row is added.
            expect(rows.page).toHaveLength(50 - ADMISSION_RECLAIM_BATCH + 1);
        } finally {
            harness.close();
        }
    });

    it("the erasure's reclaim deletes one batch per call until no row of the account is left", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 45; index += 1) {
                    await context.db.insert("pinWriteLeases", { expiresAt: 1, userId: "user-erased", writerId: `old-${String(index)}` });
                }
            });

            const rowsOf = async () => {
                const { page } = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-erased" } }));

                return page;
            };

            const first = await harness.run(async (context: any) => await reclaimPinWriteLeases(context, "user-erased"));

            expect(first).toBe(true);
            expect(await rowsOf()).toHaveLength(25);

            // Repeated until the reclaim reports nothing left: each call goes at most one batch.
            let more = first;

            while (more) {
                more = await harness.run(async (context: any) => await reclaimPinWriteLeases(context, "user-erased"));
            }

            expect(await rowsOf()).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("adds one row per admitted write, and removes a row once it has expired", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await admitPinWrite(context, "user-writer", 1000));

            const afterFirst = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-writer" } }));

            expect(afterFirst.page).toHaveLength(1);

            // The first write's lease has run out by 70 000, so the next admission removes it and adds its own.
            await harness.run(async (context: any) => await admitPinWrite(context, "user-writer", 70_000));

            const rows = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-writer" } }));

            expect(rows.page).toHaveLength(1);
            expect(rows.page[0].expiresAt).toBe(70_000 + PIN_WRITE_LEASE_MS);
        } finally {
            harness.close();
        }
    });

    it("is removed with the last marker when the moves end", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await admitPinWrite(context, "user-guest", 1000);
                await beginAccountMove(context, "user-guest", "erasing", 1);
                await beginAccountMove(context, "user-guest", "merging", 2);
            });
            await harness.run(async (context: any) => await endAccountMove(context, "user-guest", "merging"));

            const kept = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-guest" } }));

            expect(kept.page).toHaveLength(1);

            await harness.run(async (context: any) => await endAccountMove(context, "user-guest", "erasing"));

            const rows = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-guest" } }));

            expect(rows.page).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("is not renewed by a write the marker refuses", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-guest", "merging", 1));

            // Repeated refused attempts: each is refused, and none renews a lease.
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const refused = await harness.run(async (context: any) => await admitPinWriteAs(context, "user-guest", 1000 + attempt));

                expect(refused).toBeNull();
            }

            const rows = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: "user-guest" } }));

            expect(rows.page).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("judges a writer's own lease by the wall clock, so a write that stalled past its lease is refused whatever time it started at", async () => {
        const harness = lunoraTest(schema as never);

        try {
            // Each writer has an account row, so the only reason a refusal can come from is its lease.
            const [stalled, live] = (await harness.run(async (context: any) => {
                const ids: string[] = [];

                for (const name of ["stalled", "live"]) {
                    ids.push(await context.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 }));
                }

                await context.db.insert("pinWriteLeases", { expiresAt: Date.now() - 1000, userId: ids[0], writerId: "w-stalled" });
                await context.db.insert("pinWriteLeases", { expiresAt: Date.now() + 60_000, userId: ids[1], writerId: "w-live" });

                return ids;
            })) as [string, string];

            // The write started before its lease ran out, so its own start time still sees the lease as live. The check must not use it.
            const started = Date.now() - 120_000;

            expect(await harness.run(async (context: any) => await refusesPinWrite(context, stalled, started, "w-stalled"))).toBe(true);
            expect(await harness.run(async (context: any) => await refusesPinWrite(context, live, started, "w-live"))).toBe(false);
        } finally {
            harness.close();
        }
    });
});

describe("an erasure against a guest merge", () => {
    it("is seen by the merge, and waits while the merge still moves the account's pins", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-both", "erasing", 1));

            expect(await harness.run(async (context: any) => await isErasing(context, "user-both"))).toBe(true);
            expect(await harness.run(async (context: any) => await eraseWaitUntil(context, "user-both", 5000))).toBeNull();

            await harness.run(async (context: any) => await beginAccountMove(context, "user-both", "merging", 2));

            expect(await harness.run(async (context: any) => await eraseWaitUntil(context, "user-both", 5000))).toBe(5000 + PIN_WRITE_LEASE_MS);

            await harness.run(async (context: any) => await endAccountMove(context, "user-both", "merging"));

            expect(await harness.run(async (context: any) => await eraseWaitUntil(context, "user-both", 5000))).toBeNull();
        } finally {
            harness.close();
        }
    });
});

describe("a merge marker that outlives its merge", () => {
    it("stops fencing the account and blocking the erasure once it is older than the bound", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-stale", "merging", 1));

            const later = 1 + MERGE_MARKER_MAX_AGE_MS + 1;

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-stale", later))).toBe(false);
            expect(await harness.run(async (context: any) => await eraseWaitUntil(context, "user-stale", later))).toBeNull();
        } finally {
            harness.close();
        }
    });

    it("is cleared by the erasure of the account, so no marker of it outlives the erasure", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-stale", "merging", 1));
            await harness.run(async (context: any) => await endAccountMove(context, "user-stale", "erasing"));

            const rows = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ where: { userId: "user-stale" } }));

            expect(rows.page).toHaveLength(0);
        } finally {
            harness.close();
        }
    });
});

describe("an importing marker on the destination of a merge", () => {
    it("does not block the destination's own pin writes, but its erasure waits for the merge", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-dest", "importing", 1));

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-dest", 1))).toBe(false);
            expect(await harness.run(async (context: any) => await eraseWaitUntil(context, "user-dest", 1))).toBe(1 + PIN_WRITE_LEASE_MS);

            await harness.run(async (context: any) => await endAccountMove(context, "user-dest", "importing"));

            expect(await harness.run(async (context: any) => await eraseWaitUntil(context, "user-dest", 1))).toBeNull();
        } finally {
            harness.close();
        }
    });
});

describe("the owner-shard fence", () => {
    it("refuses an account's pin writes on a fenced shard, and lets them through again once the fence is lifted", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await fencePinsOnShard(context, "user-fenced", 1));

            expect(await harness.run(async (context: any) => await admitPinWriteAs(context, "user-fenced", 1))).toBeNull();

            await harness.run(async (context: any) => await unfencePinsOnShard(context, "user-fenced"));

            expect(await harness.run(async (context: any) => await admitPinWriteAs(context, "user-fenced", 2))).not.toBeNull();
        } finally {
            harness.close();
        }
    });

    it("refuses a write admitted before the sweep at its last check, once the fence is on the shard", async () => {
        const harness = lunoraTest(schema as never);

        try {
            // The write is admitted while the shard is open, so its lease is in flight when the sweep fences the shard.
            const writerId = await harness.run(async (context: any) => await admitPinWriteAs(context, "user-window", 1));

            expect(writerId).not.toBeNull();

            await harness.run(async (context: any) => await fencePinsOnShard(context, "user-window", 2));

            // The write's insert follows this check in the same transaction, so the pin it would commit after the sweep is refused.
            expect(await harness.run(async (context: any) => await refusesPinWrite(context, "user-window", 3))).toBe(true);
        } finally {
            harness.close();
        }
    });
});

describe("a stale marker a late delivery meets", () => {
    it("is renewed by the late delivery, so the account is fenced again", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-late", "merging", 1));

            const late = 1 + MERGE_MARKER_MAX_AGE_MS + 1;

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-late", late))).toBe(false);

            await harness.run(async (context: any) => await beginAccountMove(context, "user-late", "merging", late));

            expect(await harness.run(async (context: any) => await isAccountMoving(context, "user-late", late))).toBe(true);
        } finally {
            harness.close();
        }
    });
});

describe("ending an importing marker", () => {
    it("keeps the destination's own pin-write lease, which is still in flight", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await admitPinWrite(context, "user-dest", 1000));
            await harness.run(async (context: any) => await beginAccountMove(context, "user-dest", "importing", 1000));
            await harness.run(async (context: any) => await endAccountMove(context, "user-dest", "importing"));

            expect(await harness.run(async (context: any) => await pinWritesInFlightUntil(context, "user-dest", 1000))).toBe(1000 + PIN_WRITE_LEASE_MS);
        } finally {
            harness.close();
        }
    });
});

describe("the admin cleanup's erasing marker", () => {
    const markers = async (harness: ReturnType<typeof lunoraTest>, userId: string): Promise<string[]> => {
        const { page } = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } }));

        return page.map((row: { kind: string }) => row.kind);
    };

    it("marks an account that no merge is moving", async () => {
        const harness = lunoraTest(schema as never);

        try {
            expect(
                await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "user-idle" })),
            ).toStrictEqual({ deletionBegun: false, started: true });
            expect(await markers(harness, "user-idle")).toStrictEqual(["erasing"]);
        } finally {
            harness.close();
        }
    });

    it("leaves a guest alone while its hand-over retry record has not expired, and erases it once the record has lapsed", async () => {
        const harness = lunoraTest(schema as never);
        const now = Date.now();

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("verification", {
                    createdAt: now,
                    expiresAt: now + 60_000,
                    identifier: "guest-merge-retry:guest:guest-pending",
                    updatedAt: now,
                    value: JSON.stringify({ destinationId: "user-new" }),
                });
                await context.db.insert("verification", {
                    createdAt: now,
                    expiresAt: now - 60_000,
                    identifier: "guest-merge-retry:guest:guest-lapsed",
                    updatedAt: now,
                    value: JSON.stringify({ destinationId: "user-new" }),
                });
            });

            expect(
                await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "guest-pending" })),
            ).toStrictEqual({ deletionBegun: false, started: false });
            expect(await markers(harness, "guest-pending")).toStrictEqual([]);
            expect(
                await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-b", userId: "guest-lapsed" })),
            ).toStrictEqual({ deletionBegun: false, started: true });
        } finally {
            harness.close();
        }
    });

    it("leaves a guest alone while a live merge is moving it, and sets no marker", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await beginAccountMove(context, "user-merging", "merging", Date.now()));

            expect(
                await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "user-merging" })),
            ).toStrictEqual({ deletionBegun: false, started: false });
            expect(await markers(harness, "user-merging")).toStrictEqual(["merging"]);
        } finally {
            harness.close();
        }
    });

    const begin = async (harness: ReturnType<typeof lunoraTest>, userId: string, runId: string) =>
        await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId, userId }));

    it("refuses a second run while the first run's marker is there", async () => {
        const harness = lunoraTest(schema as never);

        try {
            expect(await begin(harness, "user-lease", "run-a")).toStrictEqual({ deletionBegun: false, started: true });
            expect(await begin(harness, "user-lease", "run-b")).toStrictEqual({ deletionBegun: false, started: false });
            expect(await markers(harness, "user-lease")).toStrictEqual(["erasing"]);
        } finally {
            harness.close();
        }
    });

    it("lets a failing run release only its own marker", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await begin(harness, "user-own", "run-a");

            await harness.run(
                async (context: any) => await context.runMutation(endAccountMoveFor, { kind: "erasing", ownOnly: true, runId: "run-b", userId: "user-own" }),
            );
            expect(await markers(harness, "user-own")).toStrictEqual(["erasing"]);

            await harness.run(
                async (context: any) => await context.runMutation(endAccountMoveFor, { kind: "erasing", ownOnly: true, runId: "run-a", userId: "user-own" }),
            );
            expect(await markers(harness, "user-own")).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("lets only one of two starts that both read no marker proceed, even when the first has already acted on its confirmation", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const step = async (run: (context: any) => Promise<boolean>) => await harness.run(async (context: any) => await run(context));
            const now = Date.now();

            // A and B both read the account and found no marker. A inserts and confirms, and goes on to erase.
            const aInserted = await step(async (context) => await insertCleanupMarker(context, "user-race", "run-a", now));
            const aConfirmed = await step(async (context) => await confirmCleanupMarker(context, "user-race", "run-a", now));
            // B inserts after A has acted: the unique index refuses it, whatever its id would sort as.
            const bInserted = await step(async (context) => await insertCleanupMarker(context, "user-race", "run-b", now));

            expect([aInserted && aConfirmed, bInserted]).toStrictEqual([true, false]);
            expect(await markers(harness, "user-race")).toStrictEqual(["erasing"]);
        } finally {
            harness.close();
        }
    });

    it("refuses and removes its marker when a merge marked the guest between the read and the insert", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const now = Date.now();

            await harness.run(async (context: any) => await insertCleanupMarker(context, "guest-race", "run-a", now));
            // The merge's marker lands after the cleanup's read, before its confirmation.
            await harness.run(async (context: any) => await beginAccountMove(context, "guest-race", "merging", now));

            expect(await harness.run(async (context: any) => await confirmCleanupMarker(context, "guest-race", "run-a", now))).toBe(false);
            expect(await markers(harness, "guest-race")).toStrictEqual(["merging"]);
        } finally {
            harness.close();
        }
    });

    it("leaves the account's pin leases alone when a cleanup run releases its marker", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await begin(harness, "user-leases", "run-a");
            await harness.run(async (context: any) => {
                await context.db.insert("pinWriteLeases", { expiresAt: Date.now() + 60_000, userId: "user-leases", writerId: "writer-live" });
            });
            await harness.run(
                async (context: any) => await context.runMutation(endAccountMoveFor, { kind: "erasing", ownOnly: true, runId: "run-a", userId: "user-leases" }),
            );

            const leases = await harness.run(
                async (context: any) => await context.db.pinWriteLeases.findMany({ consistency: "primary", where: { userId: "user-leases" } }),
            );

            expect(leases.page).toHaveLength(1);
            expect(await markers(harness, "user-leases")).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("keeps an account deletion's erasing marker apart from a cleanup's: neither reuses the other, and the cleanup's release lifts only its own", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await begin(harness, "user-both", "run-a");
            // The account deletion begins meanwhile: its own marker, not the cleanup's.
            await harness.run(async (context: any) => await beginAccountMove(context, "user-both", "erasing", Date.now()));

            expect(await markers(harness, "user-both")).toStrictEqual(["erasing", "erasing"]);

            await harness.run(
                async (context: any) => await context.runMutation(endAccountMoveFor, { kind: "erasing", ownOnly: true, runId: "run-a", userId: "user-both" }),
            );

            // The deletion's fence stays.
            expect(await markers(harness, "user-both")).toStrictEqual(["erasing"]);
        } finally {
            harness.close();
        }
    });

    it("removes a stale unconfirmed candidate, and leaves a confirmed one, when a merge reclaims", async () => {
        const harness = lunoraTest(schema as never);
        const start = 1_800_000_000_000;

        vi.useFakeTimers({ now: start, toFake: ["Date"] });

        try {
            await harness.run(async (context: any) => await insertCleanupMarker(context, "user-dead", "run-dead", start));
            await begin(harness, "user-live", "run-live");

            vi.setSystemTime(start + CLEANUP_ADMISSION_MS + 1000);

            for (const userId of ["user-dead", "user-live"]) {
                await harness.run(async (context: any) => await reclaimStaleCleanupCandidates(context, userId, Date.now()));
            }

            expect(await markers(harness, "user-dead")).toStrictEqual([]);
            expect(await markers(harness, "user-live")).toStrictEqual(["erasing"]);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("does not confirm a candidate a merge reclaimed after the read, and does not bring the row back", async () => {
        const harness = lunoraTest(schema as never);
        const start = 1_800_000_000_000;

        vi.useFakeTimers({ now: start, toFake: ["Date"] });

        try {
            await harness.run(async (context: any) => await insertCleanupMarker(context, "user-reclaimed", "run-a", start));

            vi.setSystemTime(start + CLEANUP_ADMISSION_MS + 1000);

            // The merge's reclaim lands after the confirmation's read, before its write.
            const confirmed = await harness.run(async (context: any) => {
                const racing = {
                    db: Object.create(context.db, {
                        accountMoves: {
                            value: {
                                findMany: async (query: unknown) => {
                                    const read = await context.db.accountMoves.findMany(query);

                                    await reclaimStaleCleanupCandidates(context, "user-reclaimed", Date.now());

                                    return read;
                                },
                            },
                        },
                    }),
                };

                return await confirmCleanupMarker(racing, "user-reclaimed", "run-a", Date.now());
            });

            expect(confirmed).toBe(false);
            expect(await markers(harness, "user-reclaimed")).toStrictEqual([]);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("lets only one next pass take on a marker the last pass kept, and a merge still stops for it meanwhile", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await begin(harness, "user-kept", "run-a");
            // The pass began to delete the guest: the row says so, and keeps saying so through the keep and the takeover.
            expect(await harness.run(async (context: any) => await markCleanupDeletionBegun(context, "user-kept", "run-a", Date.now()))).toBe(true);
            expect(await harness.run(async (context: any) => await keepCleanupMarker(context, "user-kept", "run-a", Date.now()))).toBe(true);
            // Kept for the next pass, it is still an erasure: a merge stops for it, so none copies the partial guest.
            expect(await harness.run(async (context: any) => await erasureStateOf(context, "user-kept", Date.now()))).toBe("erasing");
            // A different run cannot keep it, and one new run takes it on; a second finds it taken.
            expect(await harness.run(async (context: any) => await keepCleanupMarker(context, "user-kept", "run-x", Date.now()))).toBe(false);
            // The pass that takes it on is told it is a kept one; a fresh marker is not.
            expect(await begin(harness, "user-kept", "run-b")).toStrictEqual({ deletionBegun: true, started: true });
            expect(await begin(harness, "user-kept", "run-c")).toStrictEqual({ deletionBegun: false, started: false });
            expect(await begin(harness, "user-fresh", "run-d")).toStrictEqual({ deletionBegun: false, started: true });
            expect(await markers(harness, "user-kept")).toStrictEqual(["erasing"]);
        } finally {
            harness.close();
        }
    });

    it("does not release a marker that says deletion has begun when its run did not finish, so a lost reply changes nothing for the next pass", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await begin(harness, "user-lost", "run-a");
            await harness.run(async (context: any) => await markCleanupDeletionBegun(context, "user-lost", "run-a", Date.now()));
            await harness.run(async (context: any) => await keepCleanupMarker(context, "user-lost", "run-a", Date.now()));

            // Run b takes the marker over, but its reply is lost: it believes the start failed and releases as a pass that did not finish.
            expect(await begin(harness, "user-lost", "run-b")).toStrictEqual({ deletionBegun: true, started: true });
            await harness.run(
                async (context: any) => await context.runMutation(endAccountMoveFor, { kind: "erasing", ownOnly: true, runId: "run-b", userId: "user-lost" }),
            );

            // The marker is still there, kept for the next pass, which reads the same field from the row.
            expect(await markers(harness, "user-lost")).toStrictEqual(["erasing"]);
            expect(await begin(harness, "user-lost", "run-c")).toStrictEqual({ deletionBegun: true, started: true });

            // A run that finished the guest does release it.
            await harness.run(
                async (context: any) =>
                    await context.runMutation(endAccountMoveFor, { finished: true, kind: "erasing", ownOnly: true, runId: "run-c", userId: "user-lost" }),
            );
            expect(await markers(harness, "user-lost")).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("refuses a new run while a lapsed marker is there, whoever left it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", leaseId: "run-crashed", userId: "user-lapsed" });
                await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "user-deleting" });
            });

            expect(await begin(harness, "user-lapsed", "run-b")).toStrictEqual({ deletionBegun: false, started: false });
            expect(await begin(harness, "user-deleting", "run-b")).toStrictEqual({ deletionBegun: false, started: false });
        } finally {
            harness.close();
        }
    });
});

describe("a guest whose merge is handed off", () => {
    const begin = async (harness: ReturnType<typeof lunoraTest>, userId: string) =>
        await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId }));

    it("is refused by the cleanup from the hand-off on, before the merge job has marked it", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest-queued", to: "user-new" }));

            expect(await begin(harness, "guest-queued")).toStrictEqual({ deletionBegun: false, started: false });
        } finally {
            harness.close();
        }
    });

    it("is refused from the marker alone, written when the progress record could not be", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await context.runMutation(markGuestHandedOver, { from: "guest-marked" }));

            expect(await begin(harness, "guest-marked")).toStrictEqual({ deletionBegun: false, started: false });
        } finally {
            harness.close();
        }
    });

    it("is not refused when no merge was handed off", async () => {
        const harness = lunoraTest(schema as never);

        try {
            expect(await begin(harness, "guest-idle")).toStrictEqual({ deletionBegun: false, started: true });
        } finally {
            harness.close();
        }
    });

    it("is cleaned up once the marker lapses, when the job never ran", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest-stale", to: "user-new" }));
            await harness.run(async (context: any) => {
                const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId: "guest-stale" } });

                await context.db.patch("accountMoves", page[0]._id, { createdAt: Date.now() - MERGE_MARKER_MAX_AGE_MS - 1000 });
            });

            expect(await begin(harness, "guest-stale")).toStrictEqual({ deletionBegun: false, started: true });
        } finally {
            harness.close();
        }
    });
});

describe("the orphan sweep of the cleanup's erasing markers", () => {
    const sweep = async (harness: ReturnType<typeof lunoraTest>, cursor?: string): Promise<{ cursor: string | null; deleted: number }> =>
        (await harness.run(async (context: any) => await context.runMutation(sweepOrphanedEraseMarkers, cursor === undefined ? {} : { cursor }))) as {
            cursor: string | null;
            deleted: number;
        };
    const left = async (harness: ReturnType<typeof lunoraTest>): Promise<string[]> => {
        const { page } = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary" }));

        return page
            .map((row: { kind: string; userId: string }) => `${row.kind}:${row.userId}`)
            .toSorted((first: string, second: string) => first.localeCompare(second));
    };

    it("clears an orphan marker, and leaves a marker whose user exists, the account deletion's marker and other kinds", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const alive = await context.db.insert("user", { createdAt: 0, email: "a@example.com", emailVerified: false, name: "A", updatedAt: 0 });

                await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", leaseId: "run-1", userId: alive });
                // A well-formed id of a user that does not exist: the record was deleted, the release failed.
                await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", leaseId: "run-2", userId: "k17gone0000000000000000000000000" });
                await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "k17gone1000000000000000000000000" });
                await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "merging", userId: "k17gone0000000000000000000000000" });
            });

            const swept = await sweep(harness);

            expect(swept.deleted).toBe(1);
            const remaining = await left(harness);

            expect(remaining.filter((entry) => entry.startsWith("erasing:k17gone0"))).toStrictEqual([]);
            expect(remaining).toHaveLength(3);
        } finally {
            harness.close();
        }
    });

    it("keeps a marker younger than the grace period on a deleted user, and clears it once the clock is past the grace", async () => {
        const harness = lunoraTest(schema as never);
        // One fake clock for the fixture and the sweeps: advanced past the grace for the second.
        const start = 1_800_000_000_000;

        vi.useFakeTimers({ now: start, toFake: ["Date"] });

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("accountMoves", { createdAt: start, kind: "erasing", leaseId: "run", userId: "k17gone0000000000000000000000000" });
            });

            const kept = await sweep(harness);

            expect(kept.deleted).toBe(0);
            expect(await left(harness)).toHaveLength(1);

            vi.setSystemTime(start + ORPHAN_MARKER_GRACE_MS + 1000);

            const cleared = await sweep(harness);

            expect(cleared.deleted).toBe(1);
            expect(await left(harness)).toHaveLength(0);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("keeps a marker that is older than the grace while its run's heartbeat is recent, and clears it once the heartbeat is older too", async () => {
        const harness = lunoraTest(schema as never);
        const gone = "k17gone0000000000000000000000000";
        const start = 1_800_000_000_000;

        vi.useFakeTimers({ now: start, toFake: ["Date"] });

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("accountMoves", { createdAt: start - 3 * ORPHAN_MARKER_GRACE_MS, kind: "erasing", leaseId: "run", userId: gone });
            });
            // The run's heartbeat renews the marker's time, to the clock's.
            expect(await harness.run(async (context: any) => await heartbeatCleanupMarker(context, gone, "run", start))).toBe(true);
            expect(await harness.run(async (context: any) => await heartbeatCleanupMarker(context, gone, "other-run", start))).toBe(false);

            const kept = await sweep(harness);

            expect(kept.deleted).toBe(0);

            vi.setSystemTime(start + ORPHAN_MARKER_GRACE_MS + 1000);

            const cleared = await sweep(harness);

            expect(cleared.deleted).toBe(1);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("stops at its page bound with a cursor, and the next run continues from it without skipping an orphan", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const total = ORPHAN_MARKER_SWEEP_PAGE * 2 + 5;

            await harness.run(async (context: any) => {
                for (let index = 0; index < total; index += 1) {
                    await context.db.insert("accountMoves", {
                        createdAt: 1,
                        kind: "erasing",
                        leaseId: "run",
                        userId: `k17gone${String(index).padStart(25, "0")}`,
                    });
                }
            });

            // The first run reads one page and hands back where the next starts.
            const first = await sweep(harness);

            expect(first.cursor).not.toBeNull();
            expect(first.deleted).toBe(ORPHAN_MARKER_SWEEP_PAGE);
            expect(await left(harness)).toHaveLength(total - ORPHAN_MARKER_SWEEP_PAGE);

            // The next run starts from that cursor, as the scheduled one does, and so on to the end.
            let { cursor, deleted } = first;

            for (let run = 0; cursor !== null && run < 10; run += 1) {
                const next = await sweep(harness, cursor);

                deleted += next.deleted;
                cursor = next.cursor;
            }

            expect(cursor).toBeNull();
            expect(deleted).toBe(total);
            expect(await left(harness)).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });
});
