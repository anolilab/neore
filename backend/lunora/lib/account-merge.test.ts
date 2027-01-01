/**
 * A converting guest's rows move from the guest's shard to the new account's
 * (`account-merge.ts`). The unit harness is one database for every shard, so
 * the shards here are two in-memory maps behind a fake shard caller.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { followupDispatchInFlight } from "../agent/followup-suggestions";
import { hasEnoughTurns } from "../agent/thread-search-plan";
import { beginCleanupErasure } from "../admin/cleanup";
import { deleteMergedGuest } from "../auth/hooks";
import { FOLLOW_MERGE_PAGE_SIZE } from "../chat/follows/follow-writes";
import { requireOwnCollectionId } from "../knowledge/documents-shared";
import { patchInstallIf, STALE } from "../plugins/held-install";
import { uninstallRows } from "../plugins/uninstall";
import { deleteMemoryRows, stepMemoryCleanup } from "../memory/functions";
import type { MergeProgress, MergeReferences, ShardCall } from "./account-merge";
import { ORGANIZATION_RECORD_LATE_MS } from "../usage/activity-logic";
import { reconcileOrganizationContributor } from "../usage/organization";
import {
    abandonPinsLeft,
    acquireMergeLease,
    beginMergeRun,
    canonicalValue,
    deleteShardRows,
    DIGEST_SOURCE_BYTES_PER_PAGE,
    DIGEST_SOURCE_LOOKUPS_PER_PAGE,
    dropImportMarkersPage,
    dropRowsGoneFromGuest,
    drainTakenBackThread,
    EVENT_COPY_PAGE_SIZE,
    importShardRows,
    listRowsMissingOnGuest,
    listShardRowsPage,
    listShardRowsToClear,
    listUnclearedImports,
    MERGE_CALLS_PER_RUN,
    MERGE_FENCE_SCOPE,
    MERGE_FENCE_TTL_MS,
    MERGE_GENERATION_SCOPE,
    MERGE_LEASE_CALLS,
    MERGE_LEASE_SCOPE,
    MERGE_STOP_CALLS,
    MERGE_PAGE_SIZE,
    MERGE_PROGRESS_SCOPE,
    MERGE_STALL_MS,
    MERGE_STOPPED_SCOPE,
    MERGE_SWEEP_CENSUS_STATEMENTS,
    MERGE_SWEEP_RECORD_STATEMENTS,
    MERGE_SWEEP_STATEMENTS,
    MERGE_SWEEP_WRITE_STATEMENTS,
    MAX_MERGE_RUNS,
    noteMergeGeneration,
    recordGuestMerge,
    resumeStalledGuestMerges,
    resumeStalledMerges,
    stopMergeKeepingGuest,
} from "./account-merge";
import {
    GLOBAL_USER_COLUMNS,
    GLOBAL_USER_TABLES_NOT_REASSIGNED,
    firstTableWithGuestRows,
    handOverOrganizationContributors,
    mergePluginInstallsPage,
    markGuestMerging,
    mergeGuestInto,
    NOT_USER_REFERENCE_FIELDS,
    reassignGlobalRows,
    reassignThreadFollowsPage,
    releaseMergeLease,
    rewriteOwner,
    runGuestMerge,
    shardLocalTables,
    USER_REFERENCE_FIELDS,
} from "./account-merge";
import {
    IMPORT_MARKER_EXPIRES_AT,
    IMPORT_MARKER_SCOPE,
    legacyRowDigest,
    MERGE_CLEARED_SCOPE,
    MERGE_PINS_LEFT_SCOPE,
    pinsLeftShard,
    resolvePinsLeft,
} from "./account-merge";
import {
    clearPlanOf,
    dropMergeGeneration,
    dropPinsLeft,
    GLOBAL_CALL_QUERIES,
    GLOBAL_PRELUDE_QUERIES,
    GLOBAL_TAIL_QUERIES,
    globalRowQueries,
    mergeGenerationCurrent,
    moveSharedPinRouteOf,
} from "./account-merge";
import { eraseChatSnapshotsBatch } from "../chat/gdpr";
import { CLAIM_PURGE_BATCH, claimHeld, claimKey, purgeExpiredClaims, releaseKey } from "./claim-once";
import { CLEANUP_ADMISSION_MS, eraseWaitUntil, erasureStateOf, insertCleanupMarker, isAccountMoving } from "./account-moves";
import { runInShard } from "./shard-context";
import { schemaWithShardedTables } from "./test-schema";
import { mergedGuestTarget, setShardRoute, shardRouteOwner } from "./shard-routes";
import { isMemoryVectorScopeDone, SCOPE_CLAIM } from "../memory/vector-scope";

/** Runs once, inside the merge's grant moves: a write by the chat's owner that races them. */
const grantRace = vi.hoisted(() => {
    return { run: undefined as ((context: any) => Promise<void>) | undefined };
});

vi.mock("../agent/grant-revision", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../agent/grant-revision")>();

    return {
        ...actual,
        mergeGrantsPage: vi.fn(async (context: any, ...rest: [string, string, number]) => {
            const race = grantRace.run;

            grantRace.run = undefined;
            await race?.(context);

            return await actual.mergeGrantsPage(context, ...rest);
        }),
    };
});

// The action's own query runs in the harness, which takes the registered procedure; every other reference stays plain.
const registry = vi.hoisted(() => new Map<string, unknown>());

/**
 * New accounts that are gone (erased). The `user` table is `.global()`, which these harnesses do not hold, so whether a
 * merge's new account still exists is read from here; `isMergeDestination` itself is tested on a real `user` row below.
 */
const goneAccounts = vi.hoisted(() => new Set<string>());

/** Each `isMergeDestination` call: a D1 read in the deploy, which the sweep's statement budget counts. */
const destinationReads = vi.hoisted(() => {
    return { count: 0 };
});

vi.mock("../auth/lib/merge-destination", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../auth/lib/merge-destination")>();

    return {
        ...actual,
        isMergeDestination: async (_context: unknown, userId: string) => {
            destinationReads.count += 1;

            return !goneAccounts.has(userId);
        },
        // The guest's `user` row, `.global()` too: a guest is gone once it is in the same set. A harness that holds the
        // `user` table reads the real row; one that does not (most of them) sees a guest.
        isMergeSource: async (_context: unknown, guestId: string) => !goneAccounts.has(guestId),
        mergeSourceState: async (context: Parameters<typeof actual.mergeSourceState>[0], guestId: string) =>
            goneAccounts.has(guestId) ? "missing" : await actual.mergeSourceState(context, guestId).catch(() => "guest" as const),
    };
});

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

/** The shard the action reaches across to, and the jobs it queues: set per test. */
const transport: { call?: ShardCall; queued: { args: Record<string, unknown>; options: unknown; ref: { __lunoraRef: string } }[] } = { queued: [] };

vi.mock("./cross-shard", () => {
    return {
        callOnShard: async (reference: { __lunoraRef: string }, args: Record<string, unknown>, options: { shardKey: string }) =>
            await transport.call!(reference, args, options.shardKey),
    };
});

vi.mock("./job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./job-queue")>()),
        enqueueJob: async (ref: { __lunoraRef: string }, args: Record<string, unknown>, options: unknown) => {
            transport.queued.push({ args, options, ref });
        },
    };
});

const ref = (name: string) => {
    return { __lunoraRef: `lib_account_merge:${name}` };
};

const REFERENCES: MergeReferences = {
    abandonPinsLeft: ref("abandonPinsLeft"),
    acquireLease: ref("acquireMergeLease"),
    beginRun: ref("beginMergeRun"),
    deleteGuest: { __lunoraRef: "auth_hooks:deleteMergedGuest" },
    deleteRows: ref("deleteShardRows"),
    dropGone: ref("dropRowsGoneFromGuest"),
    dropMarkers: ref("dropImportMarkersPage"),
    handOverContributors: ref("handOverOrganizationContributors"),
    importRows: ref("importShardRows"),
    list: ref("listShardRowsPage"),
    listClear: ref("listShardRowsToClear"),
    listPinRoutes: { __lunoraRef: "chat_pins_functions:listSharedPinRoutesForExport" },
    listUncleared: ref("listUnclearedImports"),
    markProbe: ref("claimKey"),
    missingOnGuest: ref("listRowsMissingOnGuest"),
    movePinRoute: ref("moveSharedPinRouteOf"),
    nextPinRoute: ref("nextSharedPinRoute"),
    noteGeneration: ref("noteMergeGeneration"),
    pinsLeft: ref("pinsLeftShard"),
    probeHeld: ref("claimHeld"),
    reassignFollows: ref("reassignThreadFollowsPage"),
    reassignGlobal: ref("reassignGlobalRows"),
    reassignNotes: ref("reassignProjectNoteRowsPage"),
    reassignPins: { __lunoraRef: "chat_pins_functions:reassignUserPinsOnThread" },
    releaseLease: ref("releaseMergeLease"),
    releaseProbe: ref("releaseKey"),
    resolvePinsLeft: ref("resolvePinsLeft"),
    routeOwner: ref("sharedPinRouteOwner"),
    stopKeepingGuest: ref("stopMergeKeepingGuest"),
};

/** A guest's pin on a thread another user owns, and its `.global()` route, as the fake shards keep them. */
interface FakePin {
    ownerId: string;
    threadId: string;
    userId: string;
}

type Row = Record<string, unknown> & { _id: string };

/** `procedure` run for the guest's merge into "user" by the delivery holding its lease, as each merge step is. */
const asLeaseHolder = async (context: any, procedure: unknown, args: Record<string, unknown> = {}) => {
    // A lease still held hands back the generation that holds it: every call of one test is the same delivery's.
    const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

    return await context.runMutation(procedure, { from: "guest", generation, to: "user", ...args });
};

/** Guest Events past one clear page, so over many copy pages. */
const PAGED_EVENTS = MERGE_PAGE_SIZE + EVENT_COPY_PAGE_SIZE + 1;
/**
 * A run budget small enough that the copy of {@link PAGED_EVENTS} stops partway through the log, and large enough that the rest of the
 * merge takes few runs: about 70, not the 250 a budget of four calls takes, which ran past the test timeout on a loaded machine.
 */
const PAGED_EVENTS_BUDGET = MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 10;

/** Whether a run stopped inside the Events copy with more of the log to read. */
const stoppedMidEventsCopy = (runs: MergeProgress[]): boolean => runs.some((run) => run.phase === "copy" && run.table === "mcpEvents" && run.cursor !== null);

/** Every run of a merge, as the queue would chain them: each from where the last stopped, until one says it is done. */
const mergeToEnd = async (
    call: ShardCall,
    from: string,
    to: string,
    { resume: start, ...options }: { budget?: number; maxRuns?: number; resume?: MergeProgress } = {},
): Promise<{ moved: number; runs: MergeProgress[] }> => {
    const runs: MergeProgress[] = [];
    let resume: MergeProgress | undefined = start;

    for (;;) {
        const { busyUntil, moved, next } = await mergeGuestInto(call, REFERENCES, from, to, { ...options, ...(resume !== undefined && { resume }) });

        if (busyUntil !== undefined) {
            throw new Error("the merge's lease is held by another delivery");
        }

        if (next === null) {
            return { moved, runs };
        }

        runs.push(next);
        resume = next;
    }
};

/**
 * Two shards as `shardKey → table → rows`, and a caller that plays the procedures against them. `follows` is how many
 * follow rows the guest holds (`pageSize` move per call); `followsRemain` is what the guest deletion reports. `pins` are
 * the guest's pins on other owners' threads, each with its route; `onGuestDeletion` runs before each guest deletion.
 */
const fakeShards = (
    seed: Record<string, Record<string, Row[]>>,
    pageSize = 2,
    {
        follows = 0,
        followsRemain = false,
        handOverDone = true,
        notes = 0,
        onGuestDeletion,
        pins = [],
        stuck = false,
    }: {
        follows?: number;
        followsRemain?: boolean;
        /** Whether the contributor hand-over reports every entry decided. */
        handOverDone?: boolean;
        /** How many rows of the guest's project notes, grants and switches there are (`pageSize` move per call). */
        notes?: number;
        onGuestDeletion?: (pins: FakePin[], routes: FakePin[]) => void;
        pins?: FakePin[];
        /** A guest shard whose deletes take nothing, so its clear never empties it. */
        stuck?: boolean;
    } = {},
) => {
    let followsLeft = follows;
    let notesLeft = notes;
    const noteCallAt: string[] = [];
    /** Owner shards whose pin move finds an erasure of either account begun. */
    const erasingAt = new Set<string>();
    const deferringAt = new Set<string>();
    /** Owner shards whose own merge's clear has moved their pins away (`pinsLeftShard`). */
    const pinsLeft = new Set<string>();
    /** Of those, the ones whose merge stopped before re-pointing their routes (`abandonPinsLeft`). */
    const abandoned = new Set<string>();
    /** Each merge that stopped and kept its guest (`stopMergeKeepingGuest`). */
    const keptGuests: string[] = [];
    const pinRows = pins.map((pin) => {
        return { ...pin };
    });
    const routes = pins.map((pin) => {
        return { ...pin };
    });
    /** Each route move, with how many of the guest's pins on that thread were left at that moment. */
    const routeMoves: { guestPinsLeft: number; threadId: string }[] = [];
    let followPageCalls = 0;
    const shards = new Map(Object.entries(seed).map(([key, tables]) => [key, new Map(Object.entries(tables).map(([table, rows]) => [table, [...rows]]))]));
    const reassigned: { from: string; to: string }[] = [];
    /** Every procedure called, in order. */
    const calls: string[] = [];
    /** Each guest deletion, with how many rows the guest's shard still held at that moment. */
    const deletedGuests: { left: number; shardKey: string; userId: string }[] = [];
    const tableOf = (shardKey: string, table: string): Row[] => {
        const shard = shards.get(shardKey) ?? new Map<string, Row[]>();

        shards.set(shardKey, shard);

        if (!shard.has(table)) {
            shard.set(table, []);
        }

        return shard.get(table)!;
    };

    const call: ShardCall = async (reference, args, shardKey) => {
        const name = reference.__lunoraRef.split(":", 2)[1];
        const table = args.table as string;

        calls.push(String(name));

        switch (name) {
            case "abandonPinsLeft": {
                if (pinsLeft.has(args.from as string)) {
                    abandoned.add(args.from as string);
                }

                return null as never;
            }
            case "acquireMergeLease": {
                return { generation: 1 } as never;
            }
            case "beginMergeRun": {
                return { finished: false, pinWritesUntil: null, stopped: false } as never;
            }
            case "claimHeld": {
                return false as never;
            }
            // The store probe: this fake keeps the two shards on separate stores, so the marker is not seen from the guest's.
            case "claimKey": {
                return true as never;
            }
            case "deleteMergedGuest": {
                onGuestDeletion?.(pinRows, routes);

                if (followsRemain) {
                    return { deleted: false, followsRemain: true } as never;
                }

                if (routes.some((route) => route.userId === args.userId)) {
                    return { deleted: false, pinsRemain: true } as never;
                }

                const left = [...(shards.get(shardKey)?.values() ?? [])].reduce((count, rows) => count + rows.length, 0);

                deletedGuests.push({ left, shardKey, userId: args.userId as string });

                return { deleted: true } as never;
            }
            case "deleteShardRows": {
                if (stuck) {
                    return { changed: [], fenced: false, gone: [] } as never;
                }

                const shard = shards.get(shardKey) ?? new Map<string, Row[]>();

                const ids = new Set((args.rows as { id: string }[]).map((row) => row.id));

                shard.set(
                    table,
                    (shard.get(table) ?? []).filter((row) => !ids.has(row._id)),
                );

                return { changed: [], fenced: false, gone: [] } as never;
            }
            case "dropImportMarkersPage": {
                return { fenced: false, hasMore: false } as never;
            }
            case "handOverOrganizationContributors": {
                return { done: handOverDone, fenced: false } as never;
            }
            case "importShardRows": {
                const target = tableOf(shardKey, table);

                for (const row of args.rows as Row[]) {
                    const reowned = rewriteOwner(row, args.from as string, args.to as string) as Row;
                    const at = target.findIndex((existing) => existing._id === row._id);

                    if (at === -1) {
                        target.push(reowned);
                    } else {
                        target[at] = reowned;
                    }
                }

                return { fenced: false, imported: 0, present: (args.rows as Row[]).map((row) => row._id) } as never;
            }
            case "listShardRowsPage": {
                const rows = tableOf(shardKey, table);
                const start = Number(args.cursor ?? 0);
                const page = rows.slice(start, start + pageSize);
                const next = start + pageSize;

                return { continueCursor: next < rows.length ? String(next) : null, isDone: next >= rows.length, page } as never;
            }
            case "listShardRowsToClear": {
                const rows = tableOf(shardKey, table).slice(0, pageSize);

                return { digests: rows.map(() => ""), rows } as never;
            }
            case "listSharedPinRoutesForExport": {
                const page = routes
                    .filter((route) => route.userId === args.userId)
                    .map((route) => {
                        return { ownerId: route.ownerId, threadId: route.threadId };
                    });

                return { continueCursor: null, isDone: true, page } as never;
            }
            // Every copied row is read again by the clear here: no marker is left that the clear never read.
            case "listUnclearedImports": {
                return { ids: [], next: null } as never;
            }
            case "moveSharedPinRouteOf": {
                const left = pinRows.filter((pin) => pin.userId === args.from && pin.threadId === args.threadId).length;

                routeMoves.push({ guestPinsLeft: left, threadId: args.threadId as string });

                for (const route of routes) {
                    if (route.userId === args.from && route.threadId === args.threadId) {
                        route.userId = args.to as string;
                    }
                }

                return { fenced: false } as never;
            }
            case "nextSharedPinRoute": {
                const route = routes.find((each) => each.userId === args.from);

                return (route === undefined ? null : { ownerId: route.ownerId, threadId: route.threadId }) as never;
            }
            case "noteMergeGeneration": {
                return { current: true } as never;
            }
            case "pinsLeftShard": {
                return { abandoned: abandoned.has(args.ownerId as string), left: pinsLeft.has(args.ownerId as string) } as never;
            }
            case "reassignGlobalRows": {
                reassigned.push({ from: args.from as string, to: args.to as string });

                return { done: true, reassigned: 0 } as never;
            }
            case "reassignProjectNoteRowsPage": {
                const moved = Math.min(pageSize, notesLeft);

                noteCallAt.push(followsLeft === 0 ? "after the follows" : "before the follows");
                notesLeft -= moved;

                return { hasMore: notesLeft > 0, moved } as never;
            }
            case "reassignThreadFollowsPage": {
                const moved = Math.min(pageSize, followsLeft);

                followPageCalls += 1;
                followsLeft -= moved;

                return { hasMore: followsLeft > 0, moved } as never;
            }
            case "reassignUserPinsOnThread": {
                // An owner shard that sees an erasure of either account begun moves nothing.
                if (erasingAt.has(shardKey)) {
                    return { erasing: true, hasMore: false } as never;
                }

                // An owner shard that sees a young unconfirmed cleanup candidate defers and moves nothing.
                if (deferringAt.has(shardKey)) {
                    return { deferred: true, hasMore: false } as never;
                }

                // One pin per call, so a thread with several takes several steps.
                const pin = pinRows.find((each) => each.ownerId === shardKey && each.threadId === args.threadId && each.userId === args.from);

                if (pin !== undefined) {
                    pin.userId = args.to as string;
                }

                return { hasMore: pinRows.some((each) => each.ownerId === shardKey && each.threadId === args.threadId && each.userId === args.from) } as never;
            }
            case "releaseKey": {
                return null as never;
            }
            case "releaseMergeLease": {
                return null as never;
            }
            case "resolvePinsLeft": {
                pinsLeft.delete(args.from as string);
                abandoned.delete(args.from as string);

                return { fenced: false } as never;
            }
            case "sharedPinRouteOwner": {
                return (routes.find((route) => route.userId === args.userId && route.threadId === args.threadId)?.ownerId ?? null) as never;
            }
            case "stopMergeKeepingGuest": {
                keptGuests.push(args.from as string);

                return { superseded: false } as never;
            }
            default: {
                throw new Error(`unexpected ${String(name)}`);
            }
        }
    };

    return {
        abandoned,
        call,
        calls,
        deferringAt,
        deletedGuests,
        erasingAt,
        followPageCalls: () => followPageCalls,
        keptGuests,
        noteCallAt: () => noteCallAt,
        pinRows,
        pinsLeft,
        reassigned,
        routeMoves,
        routes,
        shards,
    };
};

/** A class instance and a pattern: no Lunora column holds either. */
class Custom {
    public readonly kind = "custom";
}

const ANY_PATTERN = /x/u;

describe("canonicalValue", () => {
    it("tells apart what JSON cannot: the bytes of binary, and a bigint from its digits", () => {
        expect(canonicalValue({ a: new Uint8Array([1]).buffer })).not.toBe(canonicalValue({ a: new Uint8Array([2]).buffer }));
        expect(canonicalValue({ a: 5n })).not.toBe(canonicalValue({ a: "5" }));
        expect(canonicalValue({ a: 1, b: [2] })).toBe(canonicalValue({ a: 1, b: [2] }));
    });

    it("compares a Map and a Set the store gives back by content and order, which the storage codec keeps", () => {
        const entries: [unknown, unknown][] = [
            [1n, new Set([1, 2])],
            ["b", 2],
        ];

        expect(canonicalValue(new Map(entries))).toBe(canonicalValue(new Map(entries.map(([key, item]) => [key, item instanceof Set ? new Set(item) : item]))));
        // A change of order alone is a change: a row reordered after the clear read it is not deleted on the old digest.
        expect(canonicalValue(new Map(entries))).not.toBe(canonicalValue(new Map(entries.toReversed())));
        expect(canonicalValue(new Set([1, 2]))).not.toBe(canonicalValue(new Set([1, 2].toReversed())));
        expect(canonicalValue(new Map([["a", 1]]))).not.toBe(canonicalValue(new Map([["a", 2]])));
        expect(canonicalValue(new Set(["a"]))).not.toBe(canonicalValue(new Set(["b"])));
        // Not one another, nor the `{}` and array JSON would write for them.
        const texts = [new Map([["a", 1]]), { a: 1 }, new Set(["a"]), ["a"], new Map(), new Set(), {}].map((value) => canonicalValue(value));

        expect(new Set(texts).size).toBe(texts.length);
    });

    it("tells apart every other value the storage codec revives: a URL, an Error, and a typed array's type", () => {
        expect(canonicalValue(new URL("https://example.com/a"))).not.toBe(canonicalValue(new URL("https://example.com/b")));
        expect(canonicalValue(new URL("https://example.com/a"))).not.toBe(canonicalValue("https://example.com/a"));
        expect(canonicalValue(new TypeError("x"))).not.toBe(canonicalValue(new RangeError("x")));
        expect(canonicalValue(new Error("x", { cause: 1 }))).not.toBe(canonicalValue(new Error("x", { cause: 2 })));
        const buffer = new ArrayBuffer(4);

        new Float32Array(buffer).set([1]);
        expect(canonicalValue(new Float32Array(buffer))).not.toBe(canonicalValue(new Int32Array(buffer)));
    });

    it("tells apart the same bytes held as another binary type, which the storage codec keeps apart", () => {
        const bytes = [1, 2, 3, 4];
        const buffer = (): ArrayBuffer => {
            const copy = new ArrayBuffer(bytes.length);

            new Uint8Array(copy).set(bytes);

            return copy;
        };
        const texts = [
            buffer(),
            new Uint8Array(bytes),
            new Uint8ClampedArray(bytes),
            new Int8Array(bytes),
            new Uint16Array(buffer()),
            new DataView(buffer()),
        ].map((value) => canonicalValue({ a: value }));

        // A guest's edit that only changes a value's binary type changes the row's digest, so the clear imports it again.
        expect(new Set(texts).size).toBe(texts.length);
        expect(canonicalValue({ a: buffer() })).toBe(canonicalValue({ a: buffer() }));
        expect(canonicalValue({ a: new Uint8Array(bytes) })).toBe(canonicalValue({ a: new Uint8Array([0, ...bytes]).subarray(1) }));
    });

    it("still refuses a value the store cannot hold, so a row it cannot compare is never deleted", () => {
        expect(() => canonicalValue({ a: new Custom() })).toThrow(TypeError);
        expect(() => canonicalValue({ a: ANY_PATTERN })).toThrow(TypeError);
    });
});

/** A column name that may hold a user id: each one on a shard-local table is decided in `USER_REFERENCE_FIELDS` or not. */
const USER_LIKE_COLUMN = /user|owner|by$|author|actor|member|recipient|invitee|creator|sender|editor|requester|^referenceId$/iu;

describe("rewriteOwner", () => {
    it("re-points every user-reference field naming the guest, and nothing else", () => {
        expect(rewriteOwner({ _id: "t1", resolvedBy: "guest", title: "guest notes", userId: "guest" }, "guest", "user")).toStrictEqual({
            _id: "t1",
            resolvedBy: "user",
            title: "guest notes",
            userId: "user",
        });
    });

    it("keeps a content field whose value happens to be the guest's id", () => {
        expect(rewriteOwner({ _id: "t1", createdBy: "guest", note: "guest", title: "guest", userId: "guest" }, "guest", "user")).toStrictEqual({
            _id: "t1",
            createdBy: "user",
            note: "guest",
            title: "guest",
            userId: "user",
        });
    });

    it("decides every shard-local column with a user-like name: a user reference, or not one for a stated reason", async () => {
        const { default: schema } = await vi.importActual<typeof import("../schema")>("../schema");
        const { tables } = schema as unknown as { tables: Record<string, { shape: Record<string, unknown> }> };
        const userLike = USER_LIKE_COLUMN;
        const undecided = shardLocalTables(schema).flatMap((table) =>
            Object.keys(tables[table]!.shape)
                .filter((field) => userLike.test(field) && !USER_REFERENCE_FIELDS.has(field) && !(field in NOT_USER_REFERENCE_FIELDS))
                .map((field) => `${table}.${field}`),
        );

        expect(undecided).toStrictEqual([]);
        // Each listed one is a column somewhere: a stale entry would hide nothing, but says what is no longer true.
        const columns = new Set(shardLocalTables(schema).flatMap((table) => Object.keys(tables[table]!.shape)));

        expect([...USER_REFERENCE_FIELDS, ...Object.keys(NOT_USER_REFERENCE_FIELDS)].filter((field) => !columns.has(field))).toStrictEqual([]);
    });
});

describe("shardLocalTables", () => {
    it("moves every shard-local table and no `.global()` or bookkeeping one", async () => {
        // The REAL tiers: `test/setup-harness.ts` re-declares `.global()` tables for the harness.
        const { default: schema } = await vi.importActual<typeof import("../schema")>("../schema");
        const tables = shardLocalTables(schema);

        expect(tables).toContain("threads");
        expect(tables).toContain("messages");
        expect(tables).toContain("memories");
        expect(tables).not.toContain("user");
        expect(tables).not.toContain("prompts");
        expect(tables).not.toContain("rateLimits");
        expect(tables).not.toContain("cronRuns");
        // A guest digest is checked against the memories already copied (`withoutGoneMemories`).
        expect(tables.indexOf("memories")).toBeLessThan(tables.indexOf("memoryDigests"));
    });
});

describe("mergeGuestInto", () => {
    it("copies every row to the new shard under the same id, re-owned, then empties the guest's shard", async () => {
        const threads: Row[] = [
            { _id: "t1", title: "a", userId: "guest" },
            { _id: "t2", title: "b", userId: "guest" },
            { _id: "t3", title: "c", userId: "guest" },
        ];
        const messages: Row[] = [{ _id: "m1", threadId: "t1", userId: "guest" }];
        const { call, reassigned, shards } = fakeShards({ guest: { messages, threads }, user: { threads: [{ _id: "own", title: "mine", userId: "user" }] } });

        const { moved } = await mergeToEnd(call, "guest", "user");

        expect(moved).toBe(4);
        expect(
            shards
                .get("user")
                ?.get("threads")
                ?.map((row) => [row._id, row.userId]),
        ).toStrictEqual([
            ["own", "user"],
            ["t1", "user"],
            ["t2", "user"],
            ["t3", "user"],
        ]);
        // The reference between rows survives: the message still names its thread.
        expect(shards.get("user")?.get("messages")).toStrictEqual([{ _id: "m1", threadId: "t1", userId: "user" }]);
        expect(shards.get("guest")?.get("threads")).toStrictEqual([]);
        expect(shards.get("guest")?.get("messages")).toStrictEqual([]);
        // The `global` step, then its re-check right before the guest's deletion.
        expect(reassigned).toStrictEqual([
            { from: "guest", to: "user" },
            { from: "guest", to: "user" },
        ]);
    });

    it("keeps the guest and goes back to the global step for a project the guest made after that step", async () => {
        const shards = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        let reassigns = 0;
        const call: ShardCall = async (reference, args, shardKey) => {
            const result: unknown = await shards.call(reference, args, shardKey);

            // The second re-point is the guest step's re-check: a project written under the guest's id since the first.
            if (reference.__lunoraRef.endsWith(":reassignGlobalRows")) {
                reassigns += 1;
            }

            if (reference.__lunoraRef.endsWith(":reassignGlobalRows") && reassigns === 2) {
                return { done: true, reassigned: 1 } as never;
            }

            return result as never;
        };

        await mergeToEnd(call, "guest", "user");

        expect(shards.calls.filter((name) => name === "reassignGlobalRows" || name === "deleteMergedGuest")).toStrictEqual([
            "reassignGlobalRows",
            "reassignGlobalRows",
            // Back in the `global` step, then its re-check again, which finds nothing: only now is the guest deleted.
            "reassignGlobalRows",
            "reassignGlobalRows",
            "deleteMergedGuest",
        ]);
        expect(shards.deletedGuests).toHaveLength(1);
    });

    it("keeps a run that stops the merge on its last step call within its cross-shard call budget", async () => {
        // In the first table the copy reads, so every step of the run is a two-call copy step.
        const first = shardLocalTables()[0]!;
        const rows = Array.from({ length: 80 }, (_, index) => {
            return { _id: `r${String(index)}`, userId: "guest" };
        });
        let worst = 0;

        // Every alignment of the run's steps (one to three contributor steps), stopped by an erasure at each import.
        for (let handOvers = 1; handOvers <= 3; handOvers += 1) {
            for (let stopAt = 1; stopAt <= 20; stopAt += 1) {
                const shards = fakeShards({ guest: { [first]: rows } });
                let total = 0;
                let contributorCalls = 0;
                let imports = 0;
                const call: ShardCall = async (reference, args, shardKey) => {
                    const name = reference.__lunoraRef.split(":", 2)[1];

                    total += 1;

                    if (name === "handOverOrganizationContributors") {
                        contributorCalls += 1;

                        return { done: contributorCalls >= handOvers, fenced: false } as never;
                    }

                    if (name === "importShardRows") {
                        imports += 1;
                    }

                    if (name === "importShardRows" && imports === stopAt) {
                        return { erasing: true, fenced: false, held: 0, imported: 0, present: [] } as never;
                    }

                    return await shards.call(reference, args, shardKey);
                };

                const { stopped } = await mergeGuestInto(call, REFERENCES, "guest", "user", { budget: MERGE_CALLS_PER_RUN });

                if (stopped === true) {
                    worst = Math.max(worst, total);
                }
            }
        }

        expect(worst).toBeGreaterThan(0);
        expect(worst).toBeLessThanOrEqual(MERGE_CALLS_PER_RUN);
    });

    it("hands the guest's organization contributor entries over before it copies a row, so the copy knows where ledger rows belong", async () => {
        const { call, calls } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });

        await mergeToEnd(call, "guest", "user");

        // Its own phase, under the run's lease: after the lease and the run's start, before the first page is read.
        expect(calls.slice(0, 4)).toStrictEqual(["acquireMergeLease", "noteMergeGeneration", "beginMergeRun", "handOverOrganizationContributors"]);
        expect(calls.indexOf("listShardRowsPage")).toBeGreaterThan(calls.indexOf("handOverOrganizationContributors"));
    });

    it("leaves a guest's unsent text behind: the new account never turned on that it is kept", async () => {
        const { call, shards } = fakeShards({ guest: { composerDrafts: [{ _id: "d1", draftId: "draft-one", userId: "guest" }] }, user: {} });

        await mergeToEnd(call, "guest", "user");

        expect(shards.get("user")?.get("composerDrafts") ?? []).toStrictEqual([]);
        expect(shards.get("guest")?.get("composerDrafts")).toStrictEqual([]);
    });

    it("drops the guest's pull-request scan position rather than copying it, since its cursor names links that are re-inserted", async () => {
        const { call, shards } = fakeShards({
            guest: { pullRequestStateScans: [{ _id: "s1", cursor: "old-cursor", userId: "guest" }] },
            user: {},
        });

        await mergeToEnd(call, "guest", "user");

        expect(shards.get("user")?.get("pullRequestStateScans") ?? []).toStrictEqual([]);
        expect(shards.get("guest")?.get("pullRequestStateScans")).toStrictEqual([]);
    });

    it("does not copy a guest's queued webhook deliveries, which belong to subscriptions that end with the merge", async () => {
        const { call, shards } = fakeShards({
            guest: { eventWebhookDeliveries: [{ _id: "d1", eventId: "evt-1", status: "pending", userId: "guest" }] },
            user: {},
        });

        await mergeToEnd(call, "guest", "user");

        expect(shards.get("user")?.get("eventWebhookDeliveries") ?? []).toStrictEqual([]);
        expect(shards.get("guest")?.get("eventWebhookDeliveries")).toStrictEqual([]);
    });

    it("leaves the new account's own scan position alone when both accounts have one", async () => {
        const own = { _id: "s-user", cursor: "user-cursor", userId: "user" };
        const { call, shards } = fakeShards({
            guest: { pullRequestStateScans: [{ _id: "s-guest", cursor: "guest-cursor", userId: "guest" }] },
            user: { pullRequestStateScans: [own] },
        });

        await mergeToEnd(call, "guest", "user");

        expect(shards.get("user")?.get("pullRequestStateScans")).toStrictEqual([own]);
        expect(shards.get("guest")?.get("pullRequestStateScans")).toStrictEqual([]);
    });

    it("deletes the guest once its shard is empty, on the guest's shard", async () => {
        const { call, deletedGuests } = fakeShards({
            guest: {
                threads: [
                    { _id: "t1", userId: "guest" },
                    { _id: "t2", userId: "guest" },
                    { _id: "t3", userId: "guest" },
                ],
            },
        });

        await mergeToEnd(call, "guest", "user");

        expect(deletedGuests).toStrictEqual([{ left: 0, shardKey: "guest", userId: "guest" }]);
    });

    it("moves the guest's thread follows a page per call until none are left", async () => {
        const { call, deletedGuests, followPageCalls } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, { follows: 5 });

        const { moved } = await mergeToEnd(call, "guest", "user");

        expect(followPageCalls()).toBe(3);
        expect(moved).toBe(1 + 5);
        expect(deletedGuests).toStrictEqual([{ left: 0, shardKey: "guest", userId: "guest" }]);
    });

    it("moves the guest's project notes, grants and switches a page per call, after its follows, until none are left", async () => {
        const { call, deletedGuests, noteCallAt } = fakeShards({ guest: {} }, 2, { follows: 3, notes: 5 });

        const { moved } = await mergeToEnd(call, "guest", "user");

        expect(noteCallAt()).toStrictEqual(["after the follows", "after the follows", "after the follows"]);
        expect(moved).toBe(3 + 5);
        expect(deletedGuests).toStrictEqual([{ left: 0, shardKey: "guest", userId: "guest" }]);
    });

    it("keeps the guest and fails once the run cap leaves thread follows behind", async () => {
        const { call, deletedGuests, followPageCalls } = fakeShards({ guest: {} }, 2, { follows: Infinity });

        await expect(mergeToEnd(call, "guest", "user", { maxRuns: 20 })).rejects.toThrow("did not finish in 20 runs");

        expect(followPageCalls()).toBeGreaterThan(1);
        expect(deletedGuests).toStrictEqual([]);
    });

    it("moves the follows again when one still names the guest at its deletion, and keeps the guest while one does", async () => {
        const { call, deletedGuests, followPageCalls } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, { followsRemain: true });

        await expect(mergeToEnd(call, "guest", "user", { maxRuns: 20 })).rejects.toThrow("did not finish in 20 runs");

        expect(followPageCalls()).toBeGreaterThan(1);
        expect(deletedGuests).toStrictEqual([]);
    });

    it("never clears, and keeps the guest, when the copy of a table does not end within the run cap", async () => {
        const { call, deletedGuests } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const clears: unknown[] = [];

        await expect(
            mergeToEnd(
                async (reference, args, shardKey) => {
                    if (reference.__lunoraRef.endsWith(":listShardRowsToClear") || reference.__lunoraRef.endsWith(":deleteShardRows")) {
                        clears.push(args);
                    }

                    // A page that never ends.
                    if (reference.__lunoraRef.endsWith(":listShardRowsPage") && args.table === "threads") {
                        return { continueCursor: "next", isDone: false, page: [{ _id: "t1", userId: "guest" }] } as never;
                    }

                    return await call(reference, args, shardKey);
                },
                "guest",
                "user",
                { maxRuns: 5 },
            ),
        ).rejects.toThrow("did not finish in 5 runs");

        expect(clears).toStrictEqual([]);
        expect(deletedGuests).toStrictEqual([]);
    });

    it("resumes a copy across runs from the cursor it stopped at, and clears only after every table is copied", async () => {
        const threads = Array.from({ length: 9 }, (_, index) => {
            return { _id: `t${String(index)}`, userId: "guest" };
        });
        const { call, shards } = fakeShards({ guest: { threads } });
        const log: string[] = [];

        const { runs } = await mergeToEnd(
            async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;

                if (name === "listShardRowsPage" && args.table === "threads") {
                    log.push(`copy ${String(args.cursor)}`);
                }

                if (name === "deleteShardRows") {
                    log.push("delete");
                }

                return await call(reference, args, shardKey);
            },
            "guest",
            "user",
            // The run's own calls and one step of the costliest phase (the second pin pass's four calls), so every step fits.
            { budget: MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 4 },
        );

        // Five pages of two, each read once: no run starts the table over.
        expect(log.filter((entry) => entry.startsWith("copy"))).toStrictEqual(["copy null", "copy 2", "copy 4", "copy 6", "copy 8"]);
        expect(log.indexOf("delete")).toBeGreaterThan(log.lastIndexOf("copy 8"));
        expect(runs.some((run) => run.phase === "copy" && run.table === "threads" && run.cursor !== null)).toBe(true);
        expect(shards.get("user")?.get("threads")).toHaveLength(9);
        expect(shards.get("guest")?.get("threads")).toStrictEqual([]);
    });

    it("queues the clear's next run when a table needs more clear pages than one run's calls, and deletes the guest only once it is empty", async () => {
        const threads = Array.from({ length: 30 }, (_, index) => {
            return { _id: `t${String(index)}`, userId: "guest" };
        });
        const { call, deletedGuests, shards } = fakeShards({ guest: { threads } });
        const calls: number[] = [];
        let resume: MergeProgress | undefined;
        let clearStops = 0;

        for (;;) {
            let made = 0;
            const { next } = await mergeGuestInto(
                async (reference, args, shardKey) => {
                    made += 1;

                    return await call(reference, args, shardKey);
                },
                REFERENCES,
                "guest",
                "user",
                { budget: 13, ...(resume !== undefined && { resume }) },
            );

            calls.push(made);

            if (next === null) {
                break;
            }

            if (next.phase === "clear" && next.table === "threads") {
                clearStops += 1;
                // Stopped mid-clear: the guest stays.
                expect(deletedGuests).toStrictEqual([]);
            }

            resume = next;
        }

        expect(clearStops).toBeGreaterThan(1);
        expect(Math.max(...calls)).toBeLessThanOrEqual(13);
        expect(shards.get("user")?.get("threads")).toHaveLength(30);
        expect(deletedGuests).toStrictEqual([{ left: 0, shardKey: "guest", userId: "guest" }]);
    });

    it("makes no more cross-shard calls in a run than the Free plan's subrequests allow", async () => {
        const { call } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        let made = 0;

        const { next } = await mergeGuestInto(
            async (reference, args, shardKey) => {
                made += 1;

                return await call(reference, args, shardKey);
            },
            REFERENCES,
            "guest",
            "user",
        );

        expect(next).not.toBeNull();
        expect(made).toBeLessThanOrEqual(MERGE_CALLS_PER_RUN);
        expect(MERGE_CALLS_PER_RUN).toBeLessThan(50);
    });

    it("queues its next run, from where it stopped, before a run that did not finish returns", async () => {
        const { call, deletedGuests } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        transport.call = call;
        transport.queued = [];

        try {
            const result = await harness.action(async (context: any) => await context.runAction(runGuestMerge, { from: "guest", to: "user" }));

            expect(result).toMatchObject({ done: false });
            expect(transport.queued).toHaveLength(1);
            expect(transport.queued[0]).toMatchObject({
                args: { from: "guest", resume: { run: 1 }, to: "user" },
                options: { shardKey: "user" },
                ref: { __lunoraRef: expect.stringContaining("runGuestMerge") },
            });
            expect(deletedGuests).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("queues itself again for when the lease lapses while another delivery holds it, and touches nothing meanwhile", async () => {
        const { call, shards } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const made: string[] = [];

        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
        transport.call = async (reference, args, shardKey) => {
            made.push(reference.__lunoraRef);

            return reference.__lunoraRef.endsWith(":acquireMergeLease")
                ? ({ busyUntil: 1_000_000 + 90_000, generation: 4 } as never)
                : await call(reference, args, shardKey);
        };
        transport.queued = [];

        try {
            const resume: MergeProgress = { cursor: null, moved: 0, phase: "clear", run: 3, table: "threads" };
            const result = await harness.action(async (context: any) => await context.runAction(runGuestMerge, { from: "guest", resume, to: "user" }));

            expect(result).toStrictEqual({ done: false, moved: 0 });
            expect(made).toStrictEqual(["lib_account_merge:acquireMergeLease"]);
            expect(transport.queued).toStrictEqual([
                { args: { from: "guest", resume, to: "user" }, options: { delayMs: 90_000, shardKey: "user" }, ref: expect.objectContaining({}) },
            ]);
            expect(shards.get("guest")?.get("threads")).toHaveLength(1);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("moves a pin the guest makes on a shared thread during the merge before its route, and keeps the guest until none is left", async () => {
        let late = true;
        const { call, deletedGuests, pinRows, routeMoves, routes } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, {
            onGuestDeletion: (pins, pinRoutes) => {
                // A pin made between the pin step and the guest's deletion, on a thread whose route already moved: it gets a route of its own.
                if (!late) {
                    return;
                }

                late = false;
                pins.push({ ownerId: "owner-b", threadId: "shared-2", userId: "guest" });
                pinRoutes.push({ ownerId: "owner-b", threadId: "shared-2", userId: "guest" });
            },
            pins: [
                { ownerId: "owner-a", threadId: "shared-1", userId: "guest" },
                { ownerId: "owner-a", threadId: "shared-1", userId: "guest" },
            ],
        });

        // A small budget, so the pin step spans runs and every later run is a resumed one.
        const { runs } = await mergeToEnd(call, "guest", "user", { budget: MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 4 });

        expect(runs.length).toBeGreaterThan(1);
        expect(pinRows.every((pin) => pin.userId === "user")).toBe(true);
        expect(routes.every((route) => route.userId === "user")).toBe(true);
        expect(routeMoves).toStrictEqual([
            { guestPinsLeft: 0, threadId: "shared-1" },
            { guestPinsLeft: 0, threadId: "shared-2" },
        ]);
        expect(deletedGuests).toStrictEqual([{ left: 0, shardKey: "guest", userId: "guest" }]);
    });

    it("resumes the second pin pass at its route's thread, so a route deleted before it between runs skips nothing", async () => {
        const { call, pinRows, routes } = fakeShards({});

        routes.push(
            { ownerId: "owner-a", threadId: "shared-1", userId: "user" },
            { ownerId: "owner-a", threadId: "shared-2", userId: "user" },
            { ownerId: "owner-a", threadId: "shared-3", userId: "user" },
        );
        // A guest pin an owner's parallel merge moved behind the account's third route: only the second pass reaches it.
        pinRows.push({ ownerId: "owner-a", threadId: "shared-3", userId: "guest" });

        // A run stopped at the third route; the first one goes before the next run reads the page again.
        const resume: MergeProgress = { cursor: null, moved: 0, phase: "repins", route: 2, routeThread: "shared-3", run: 1, table: "" };

        routes.shift();

        await mergeToEnd(call, "guest", "user", { resume });

        expect(pinRows).toStrictEqual([{ ownerId: "owner-a", threadId: "shared-3", userId: "user" }]);
    });

    it("saves the thread of the route the second pin pass stopped at with its progress", async () => {
        const { call, pinRows, routes } = fakeShards({});

        routes.push({ ownerId: "owner-a", threadId: "shared-1", userId: "user" }, { ownerId: "owner-a", threadId: "shared-2", userId: "user" });
        // Two pins: the fake moves one a call, so the second route takes two steps.
        pinRows.push({ ownerId: "owner-a", threadId: "shared-2", userId: "guest" }, { ownerId: "owner-a", threadId: "shared-2", userId: "guest" });

        // A resumed run: its progress already says whether the two keys share a store, so no probe is made.
        const resume: MergeProgress = { cursor: null, moved: 0, phase: "repins", run: 1, sharedStore: false, table: "" };
        // The lease calls and two of the pass's steps (two calls each): it stops inside the second route.
        const { next } = await mergeGuestInto(call, REFERENCES, "guest", "user", { budget: MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 4, resume });

        expect(next).toMatchObject({ phase: "repins", route: 1, routeThread: "shared-2" });
    });

    it("follows a route the owner's merge re-points after the second pin pass read it, so the guest's pin is moved where it went", async () => {
        // The owner's merge copied the pin to its new shard and cleared it here, signalling so; its route still names this shard.
        const { call, deletedGuests, pinRows, pinsLeft, routes } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, {
            pins: [{ ownerId: "owner-a", threadId: "shared-1", userId: "guest" }],
        });

        pinRows[0]!.ownerId = "owner-n";
        pinsLeft.add("owner-a");

        let raced = false;

        await mergeToEnd(
            async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;
                const result: never = await call(reference, args, shardKey);

                // Right after the pass read the route: the owner's `global` step re-points it, then drops its signal.
                if (name === "listSharedPinRoutesForExport" && !raced) {
                    raced = true;
                    routes[0]!.ownerId = "owner-n";
                    pinsLeft.delete("owner-a");
                }

                return result;
            },
            "guest",
            "user",
        );

        expect(raced).toBe(true);
        expect(pinRows).toStrictEqual([{ ownerId: "owner-n", threadId: "shared-1", userId: "user" }]);
        expect(deletedGuests).toHaveLength(1);
    });

    it("stops and keeps the guest when the owner's merge it waits on stopped before re-pointing its routes", async () => {
        const { abandoned, call, deletedGuests, keptGuests, pinRows, pinsLeft } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, {
            pins: [{ ownerId: "owner-a", threadId: "shared-1", userId: "guest" }],
        });

        // Moved off the owner's shard by a merge that then stopped (an erasure, its run cap): no route will lead to it.
        pinRows[0]!.ownerId = "owner-n";
        pinsLeft.add("owner-a");
        abandoned.add("owner-a");

        const results: Awaited<ReturnType<typeof mergeGuestInto>>[] = [];
        let resume: MergeProgress | undefined;

        do {
            results.push(await mergeGuestInto(call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume }));
            resume = results.at(-1)!.next ?? undefined;
        } while (resume !== undefined && results.length < 50);

        // It ends at the route it would have waited on, never deferring towards its run cap; the guest, whose pin nothing
        // leads to, is kept, and its stop reported.
        expect(results.at(-1)).toMatchObject({ next: null, stopped: true });
        expect(results.every((result) => result.delayMs === undefined)).toBe(true);
        expect(keptGuests).toStrictEqual(["guest"]);
        expect(deletedGuests).toStrictEqual([]);
    });

    it("stops and keeps the guest when an owner shard finds an erasure begun as the pins step moves its pins", async () => {
        const { call, deletedGuests, erasingAt, keptGuests, pinRows, routes } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, {
            pins: [{ ownerId: "owner-a", threadId: "shared-1", userId: "guest" }],
        });

        erasingAt.add("owner-a");

        const results: Awaited<ReturnType<typeof mergeGuestInto>>[] = [];
        let resume: MergeProgress | undefined;

        do {
            results.push(await mergeGuestInto(call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume }));
            resume = results.at(-1)!.next ?? undefined;
        } while (resume !== undefined && results.length < 50);

        expect(results.at(-1)).toMatchObject({ next: null, stopped: true });
        expect(keptGuests).toStrictEqual(["guest"]);
        expect(deletedGuests).toStrictEqual([]);
        // Nothing moved past the erasure: the pin and its route still name the guest.
        expect(pinRows[0]!.userId).toBe("guest");
        expect(routes[0]!.userId).toBe("guest");
    });

    it("waits and keeps the guest and its progress when an owner shard sees a young cleanup candidate as the pins step moves its pins", async () => {
        const { call, deferringAt, deletedGuests, keptGuests, pinRows } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, {
            pins: [{ ownerId: "owner-a", threadId: "shared-1", userId: "guest" }],
        });

        deferringAt.add("owner-a");

        let resume: MergeProgress | undefined;
        const results: Awaited<ReturnType<typeof mergeGuestInto>>[] = [];

        do {
            results.push(await mergeGuestInto(call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume }));
            resume = results.at(-1)!.next ?? undefined;
        } while (resume !== undefined && results.at(-1)!.delayMs === undefined && results.length < 50);

        const last = results.at(-1)!;

        expect(last).toMatchObject({ delayMs: 60_000, next: expect.objectContaining({ phase: "pins" }) });
        expect(last).not.toMatchObject({ stopped: true });
        expect(keptGuests).toStrictEqual([]);
        expect(deletedGuests).toStrictEqual([]);
        expect(pinRows[0]!.userId).toBe("guest");

        // The candidate goes (reclaimed or taken back): the same progress moves on and the pin moves.
        deferringAt.clear();
        resume = last.next ?? undefined;

        do {
            results.push(await mergeGuestInto(call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume }));
            resume = results.at(-1)!.next ?? undefined;
        } while (resume !== undefined && results.length < 100);

        expect(results.at(-1)).toMatchObject({ next: null });
        expect(pinRows[0]!.userId).toBe("user");
    });

    it("copies no row while contributor entries are left to hand over: the next run goes on handing them over", async () => {
        const { call, calls, deletedGuests } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, { handOverDone: false });

        const { next } = await mergeGuestInto(call, REFERENCES, "guest", "user");

        expect(next).toMatchObject({ phase: "contributors", run: 1 });
        expect(calls).not.toContain("listShardRowsPage");
        expect(calls).not.toContain("importShardRows");
        expect(deletedGuests).toStrictEqual([]);
    });

    it("never re-points the global rows while the clear cannot empty the guest's shard, so the marked contributor entries stay for it", async () => {
        const { call, deletedGuests, reassigned } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } }, 2, { stuck: true });

        await expect(mergeToEnd(call, "guest", "user", { maxRuns: 5 })).rejects.toThrow("did not finish in 5 runs");

        expect(reassigned).toStrictEqual([]);
        expect(deletedGuests).toStrictEqual([]);
    });

    it("is safe to run twice", async () => {
        const { call, shards } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });

        await mergeToEnd(call, "guest", "user");
        await mergeToEnd(call, "guest", "user");

        expect(shards.get("user")?.get("threads")).toStrictEqual([{ _id: "t1", userId: "user" }]);
    });
});

/** Runs `reassignGlobalRows` until it reports done: the calls it took. */
const reassignUntilDone = async (harness: { run: (body: (context: any) => Promise<unknown>) => Promise<unknown> }): Promise<number> => {
    for (let call = 1; call <= 20; call += 1) {
        const { done } = (await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows))) as { done: boolean };

        if (done) {
            return call;
        }
    }

    throw new Error("reassignGlobalRows never reported done");
};

/** D1 queries a `ctx.db` call runs on a `.global()` table: a write reads its row first (`@lunora/sql-store`). */
const WRITE_QUERIES: Readonly<Record<string, number>> = { delete: 2, patch: 2, patchIf: 2 };

/** `db` with the D1 queries of every call counted, a table's reads included. */
const counting = (db: any, count: { queries: number }): any =>
    new Proxy(db, {
        get: (target, key) => {
            const value = target[key];

            // A shard-local read (`idempotencyClaims`, the merge's lease) is the shard's SQLite, never a D1 query.
            if (key === "query" && typeof value === "function") {
                return value.bind(target);
            }

            if (typeof value === "function") {
                return async (...args: unknown[]) => {
                    count.queries += WRITE_QUERIES[String(key)] ?? 1;

                    return await value.apply(target, args);
                };
            }

            return value !== null && typeof value === "object" && typeof value.findMany === "function" ? counting(value, count) : value;
        },
    });

/** A procedure's handler, run on `ctx` as given (a counted or lagging `db`). */
const handlerOf = (procedure: unknown) => (procedure as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler;

/**
 * `reassignGlobalRows` called until it reports done, as the merge repeats it, with the D1 queries each call ran (`counting`: a read is one,
 * a patch or delete two). A call stops once more would pass an invocation's 50, so the calls are what a deployed merge makes.
 */
const reassignCounted = async (
    harness: { run: (body: (context: any) => Promise<unknown>) => Promise<unknown> },
    { maxCalls = 150 }: { maxCalls?: number } = {},
) => {
    const calls: { queries: number; reassigned: number }[] = [];

    for (let call = 0; call < maxCalls; call += 1) {
        const count = { queries: 0 };
        const { done, reassigned } = (await harness.run(async (context: any) => {
            const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

            return await handlerOf(reassignGlobalRows)({ ...context, db: counting(context.db, count) }, { from: "guest", generation, to: "user" });
        })) as { done: boolean; reassigned: number };

        calls.push({ queries: count.queries, reassigned });

        if (done) {
            return { calls, done: true };
        }
    }

    return { calls, done: false };
};

describe("reassignGlobalRows", () => {
    it("decides every `.global()` table with a `userId`: re-pointed, or left alone for a stated reason", async () => {
        const { default: schema } = await vi.importActual<typeof import("../schema")>("../schema");
        const { tables } = schema as unknown as { tables: Record<string, { shape?: Record<string, unknown>; shardMode?: { kind?: string } }> };
        const undecided = Object.entries(tables)
            .filter(([, table]) => table.shardMode?.kind === "global" && Object.keys(table.shape ?? {}).includes("userId"))
            .map(([name]) => name)
            .filter((name) => !(name in GLOBAL_USER_COLUMNS) && !(name in GLOBAL_USER_TABLES_NOT_REASSIGNED));

        expect(undecided).toStrictEqual([]);
    });

    it("re-points every row, well past one page of a facade read", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);
        const rows = 60;

        try {
            for (let index = 0; index < rows; index += 1) {
                await harness.run(
                    async (context: any) =>
                        await context.db.insert("knowledgeCollections", {
                            createdAt: index,
                            name: `Notes ${String(index)}`,
                            updatedAt: index,
                            userId: "guest",
                        }),
                );
            }

            // A guest's project repositories follow the same way, so the new account's export and lookup (by `userId`) find them.
            await harness.run(async (context: any) => {
                for (let index = 0; index < rows; index += 1) {
                    await context.db.insert("projectRepositories", {
                        createdAt: index,
                        projectId: `project-${String(index)}`,
                        url: `u${String(index)}`,
                        userId: "guest",
                    });
                }
            });

            const { calls, done } = await reassignCounted(harness);
            const left = await harness.run(async (context: any) => await context.db.knowledgeCollections.findMany({ where: { userId: "guest" } }));
            const leftRepositories = await harness.run(async (context: any) => await context.db.projectRepositories.findMany({ where: { userId: "guest" } }));
            const movedRepositories = await harness.run(async (context: any) => await context.db.projectRepositories.findMany({ where: { userId: "user" } }));

            // Two queries a row: the 120 rows take many calls, none past an invocation's 50.
            expect(done).toBe(true);
            expect(Math.max(...calls.map((call) => call.queries))).toBeLessThanOrEqual(50);
            expect(calls.length).toBeGreaterThan(2);
            expect(calls.reduce((total, call) => total + call.reassigned, 0)).toBe(rows * 2);
            expect(left.page).toStrictEqual([]);
            expect(leftRepositories.page).toStrictEqual([]);
            expect(movedRepositories.page).toHaveLength(rows);
        } finally {
            harness.close();
        }
    });

    it("charges the history entry an audited table's update trigger writes, so no call sends more than it plans for", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity", "documentHistory"]) as never);
        const rows = 40;

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < rows; index += 1) {
                    await context.db.insert("passkey", {
                        backedUp: false,
                        counter: 0,
                        credentialID: `credential-${String(index)}`,
                        deviceType: "singleDevice",
                        publicKey: "key",
                        userId: "guest",
                    });
                }
            });

            const history = async () =>
                ((await harness.run(async (context: any) => await context.db.documentHistory.findMany({ limit: 1000 }))) as { page: unknown[] }).page.length;
            const statements: number[] = [];

            for (let call = 0; call < 40; call += 1) {
                const count = { queries: 0 };
                const before = await history();
                const { done } = (await harness.run(async (context: any) => {
                    const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

                    return await handlerOf(reassignGlobalRows)({ ...context, db: counting(context.db, count) }, { from: "guest", generation, to: "user" });
                })) as { done: boolean };

                // The trigger's insert is a D1 statement of the same invocation, one a patched row.
                statements.push(count.queries + ((await history()) - before));

                if (done) {
                    break;
                }
            }

            const left = await harness.run(async (context: any) => await context.db.passkey.findMany({ where: { userId: "guest" } }));

            expect((left as { page: unknown[] }).page).toStrictEqual([]);
            expect(statements.length).toBeGreaterThan(1);
            // Within what a call plans for (`GLOBAL_CALL_QUERIES`, two short of the invocation's 50): a row planned at two queries leaves the call
            // at the limit with its two spare queries used, so the slack is not what the plan rests on.
            expect(Math.max(...statements)).toBeLessThanOrEqual(GLOBAL_CALL_QUERIES);
        } finally {
            harness.close();
        }
    });

    it("plans a row of an audited table for the history entry its trigger writes", () => {
        expect(globalRowQueries("passkey")).toBe(3);
        expect(globalRowQueries("prompts")).toBe(3);
        expect(globalRowQueries("promptHistory")).toBe(3);
        expect(globalRowQueries("knowledgeCollections")).toBe(2);
        expect(globalRowQueries("usageOrganizationContributors")).toBe(3);
    });

    it("keeps one install per plugin: a plugin the new account has is dropped with its links and its children detached, the rest move", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);
        const install = (userId: string, pluginSlug: string) => {
            return {
                contentHash: "a".repeat(64),
                createdAt: 0,
                generation: 1,
                pluginSlug,
                status: "installed" as const,
                updatedAt: 0,
                userId,
                version: "1.0.0",
            };
        };

        try {
            const { guestOnly, guestShared, userShared } = await harness.run(async (context: any) => {
                const userSharedId = await context.db.insert("pluginInstalls", install("user", "shared"));
                const guestSharedId = await context.db.insert("pluginInstalls", install("guest", "shared"));
                const guestOnlyId = await context.db.insert("pluginInstalls", install("guest", "only"));

                for (const [installId, key] of [
                    [guestSharedId, "skill:a"],
                    [guestOnlyId, "skill:b"],
                ] as const) {
                    await context.db.insert("pluginItems", {
                        contentHash: "b".repeat(64),
                        createdAt: 0,
                        entryKey: key,
                        installId,
                        kind: "skill",
                        state: "created",
                        userId: "guest",
                    });
                }

                await context.db.insert("skills", {
                    description: "d",
                    instructions: "i",
                    name: "Dup",
                    pluginInstallId: guestSharedId,
                    pluginMarker: "marker",
                    slug: "dup",
                    userId: "user",
                });

                return { guestOnly: guestOnlyId, guestShared: guestSharedId, userShared: userSharedId };
            });

            for (let call = 0; call < 10; call += 1) {
                const { done } = await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows));

                if (done) {
                    break;
                }
            }

            const { page: installs } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));
            const { page: links } = await harness.run(async (context: any) => await context.db.pluginItems.findMany({}));
            const skill = await harness.run(async (context: any) => await context.db.skills.findFirst({ where: { slug: "dup" } }));

            expect(installs.map((row: any) => row._id).toSorted((a: string, b: string) => a.localeCompare(b))).toStrictEqual(
                [userShared, guestOnly].toSorted((a: string, b: string) => a.localeCompare(b)),
            );
            expect(installs.every((row: any) => row.userId === "user")).toBe(true);
            expect(installs.some((row: any) => row._id === guestShared)).toBe(false);
            expect(links.map((row: any) => [row.installId, row.userId])).toStrictEqual([[guestOnly, "user"]]);
            expect(skill).toMatchObject({ pluginInstallId: "", pluginMarker: "" });
        } finally {
            harness.close();
        }
    });

    it("gives each duplicate plugin install a call of its own, so no call sends more than 50 D1 statements", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                for (const slug of ["one", "two", "three"]) {
                    const base = {
                        contentHash: "a".repeat(64),
                        createdAt: 0,
                        generation: 1,
                        pluginSlug: slug,
                        status: "installed" as const,
                        updatedAt: 0,
                        version: "1.0.0",
                    };

                    await context.db.insert("pluginInstalls", { ...base, userId: "user" });

                    const guestId = await context.db.insert("pluginInstalls", { ...base, userId: "guest" });

                    for (let index = 0; index < 12; index += 1) {
                        await context.db.insert("pluginItems", {
                            contentHash: "b".repeat(64),
                            createdAt: 0,
                            entryKey: `skill:${String(index)}`,
                            installId: guestId,
                            kind: "skill",
                            state: "created",
                            userId: "guest",
                        });
                        await context.db.insert("skills", {
                            description: "d",
                            instructions: "i",
                            name: `${slug}-${String(index)}`,
                            pluginInstallId: guestId,
                            pluginMarker: `${guestId}:skill:${String(index)}`,
                            slug: `${slug}-${String(index)}`,
                            userId: "user",
                        });
                    }
                }
            });

            const counts: number[] = [];

            await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

            const { page: afterFirst } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({ where: { userId: "guest" } }));

            // One duplicate per call, and only a few of its rows: the first call never drops all three.
            expect(afterFirst.length).toBeGreaterThanOrEqual(2);

            for (let call = 0; call < 20; call += 1) {
                const result = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                counts.push(result.statements);

                if (result.done) {
                    break;
                }
            }

            const { page: left } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({ where: { userId: "guest" } }));

            expect(left).toStrictEqual([]);
            expect(Math.max(...counts)).toBeLessThanOrEqual(50);
        } finally {
            harness.close();
        }
    });

    it("keeps a duplicate install until a later call finds nothing left to detach, so a failed commit leaves it for a retry", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = {
                contentHash: "a".repeat(64),
                createdAt: 0,
                generation: 1,
                pluginSlug: "dup",
                status: "installed" as const,
                updatedAt: 0,
                version: "1.0.0",
            };
            const guestId = await harness.run(async (context: any) => {
                await context.db.insert("pluginInstalls", { ...base, userId: "user" });

                const id = await context.db.insert("pluginInstalls", { ...base, userId: "guest" });

                await context.db.insert("skills", {
                    description: "d",
                    instructions: "i",
                    name: "dup",
                    pluginInstallId: id,
                    pluginMarker: `${id}:skill:dup`,
                    slug: "dup",
                    userId: "user",
                });

                return id;
            });
            const installOf = async () => await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestId } }));

            // The call that detaches the skill leaves the install in place: its detaches may still roll back with the shard.
            await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
            expect(await installOf()).toBeTruthy();

            for (let call = 0; call < 5; call += 1) {
                const { done } = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                if (done) {
                    break;
                }
            }

            expect(await installOf()).toBeNull();
        } finally {
            harness.close();
        }
    });

    it("deletes the guest's leftover install slots, a few a call, once it has no install left", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 6; index += 1) {
                    await context.db.insert("pluginInstallSlots", { createdAt: 0, pluginSlug: `plugin-${String(index)}`, userId: "guest" });
                }

                await context.db.insert("pluginInstallSlots", { createdAt: 0, pluginSlug: "theirs", userId: "user" });
            });

            const counts: number[] = [];
            let calls = 0;

            for (; calls < 10; calls += 1) {
                const result = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                counts.push(result.statements);

                if (result.done) {
                    break;
                }
            }

            const slots = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({}));

            expect(slots.page.map((slot: any) => slot.userId)).toStrictEqual(["user"]);
            expect(calls).toBeGreaterThan(0);
            expect(Math.max(...counts)).toBeLessThanOrEqual(24);
        } finally {
            harness.close();
        }
    });

    it("reads past held guest slots to the expired ones behind them, and reports not done while any slot remains", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 6; index += 1) {
                    await context.db.insert("pluginInstallSlots", { createdAt: context.now, pluginSlug: `held-${String(index)}`, userId: "guest" });
                }

                for (let index = 0; index < 2; index += 1) {
                    await context.db.insert("pluginInstallSlots", { createdAt: 0, pluginSlug: `old-${String(index)}`, userId: "guest" });
                }
            });

            const first = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
            const left = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({ where: { userId: "guest" } }));

            expect(first).toMatchObject({ done: false });
            expect(left.page.map((slot: any) => slot.pluginSlug).toSorted((a: string, b: string) => a.localeCompare(b))).toStrictEqual(
                Array.from({ length: 6 }, (_, index) => `held-${String(index)}`),
            );

            const second = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

            expect(second).toMatchObject({ busy: true, done: false });
        } finally {
            harness.close();
        }
    });

    it("leaves a guest install alone while the new account's install of the plugin is being uninstalled, and moves it once that one is gone", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, pluginSlug: "shared", updatedAt: 0, version: "1.0.0" };
            const { guestInstall, userInstall } = await harness.run(async (context: any) => {
                const userId = await context.db.insert("pluginInstalls", { ...base, leaseUntil: context.now + 60_000, status: "uninstalling", userId: "user" });
                const guestId = await context.db.insert("pluginInstalls", { ...base, status: "installed", userId: "guest" });

                return { guestInstall: guestId, userInstall: userId };
            });

            const first = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

            expect(first).toMatchObject({ busy: true, done: false });
            expect(await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestInstall } }))).toMatchObject({
                status: "installed",
                userId: "guest",
            });

            await harness.run(async (context: any) => await context.db.delete("pluginInstalls", userInstall));

            for (let call = 0; call < 5; call += 1) {
                const { done } = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                if (done) {
                    break;
                }
            }

            expect(await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestInstall } }))).toMatchObject({
                userId: "user",
            });
        } finally {
            harness.close();
        }
    });

    it("finishes a duplicate it started dropping even when the new account's install is gone before the next call", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = {
                contentHash: "a".repeat(64),
                createdAt: 0,
                generation: 1,
                pluginSlug: "dup",
                status: "installed" as const,
                updatedAt: 0,
                version: "1.0.0",
            };
            const { guestId, userId } = await harness.run(async (context: any) => {
                const userInstall = await context.db.insert("pluginInstalls", { ...base, userId: "user" });
                const id = await context.db.insert("pluginInstalls", { ...base, userId: "guest" });

                await context.db.insert("skills", {
                    description: "d",
                    instructions: "i",
                    name: "dup",
                    pluginInstallId: id,
                    pluginMarker: `${id}:skill:dup`,
                    slug: "dup",
                    userId: "user",
                });

                return { guestId: id, userId: userInstall };
            });
            const installOf = async () => await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestId } }));

            // The first call detaches the skill: the install is claimed for the drop and still the guest's.
            await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
            expect(await installOf()).toMatchObject({ status: "uninstalling", userId: "guest" });

            // The new account finishes uninstalling its copy before the next call.
            await harness.run(async (context: any) => await context.db.delete("pluginInstalls", userId));

            for (let call = 0; call < 6; call += 1) {
                const { done } = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                if (done) {
                    break;
                }
            }

            expect(await installOf()).toBeNull();
        } finally {
            harness.close();
        }
    });

    it("spends a duplicate install's skills and links over several calls, each within an invocation's D1 queries", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, status: "installed" as const, updatedAt: 0, version: "1.0.0" };

            await harness.run(async (context: any) => {
                await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "user" });

                const guestInstall = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "guest" });

                for (let index = 0; index < 12; index += 1) {
                    await context.db.insert("skills", {
                        description: "d",
                        instructions: "i",
                        name: `S${String(index)}`,
                        pluginInstallId: guestInstall,
                        pluginMarker: "m",
                        slug: `s${String(index)}`,
                        userId: "user",
                    });
                    await context.db.insert("pluginItems", {
                        contentHash: "b".repeat(64),
                        createdAt: 0,
                        entryKey: `skill:${String(index)}`,
                        installId: guestInstall,
                        kind: "skill",
                        state: "created",
                        userId: "guest",
                    });
                }
            });

            const queries: number[] = [];

            for (let call = 0; call < 20; call += 1) {
                const count = { queries: 0 };
                const { done } = await harness.run(
                    async (context: any) => await mergePluginInstallsPage({ ...context, db: counting(context.db, count) }, "guest", "user"),
                );

                queries.push(count.queries);

                if (done) {
                    break;
                }
            }

            const { page: installs } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));
            const { page: links } = await harness.run(async (context: any) => await context.db.pluginItems.findMany({}));

            expect(queries.length).toBeGreaterThan(2);
            expect(Math.max(...queries)).toBeLessThanOrEqual(30);
            expect(installs).toHaveLength(1);
            expect(links).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("charges a leftover-slot move its real cost, so a page of such installs stays within an invocation's D1 queries", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, status: "installed" as const, updatedAt: 0, version: "1.0.0" };

            await harness.run(async (context: any) => {
                for (let index = 0; index < 6; index += 1) {
                    const pluginSlug = `p${String(index)}`;
                    const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug, userId: "guest" });

                    await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug, userId: "guest" });
                    // The new account's leftover slot: no install id, older than the lease.
                    await context.db.insert("pluginInstallSlots", { createdAt: 0, pluginSlug, userId: "user" });
                }
            });

            const queries: number[] = [];

            for (let call = 0; call < 10; call += 1) {
                const count = { queries: 0 };
                const { done } = await harness.run(
                    async (context: any) => await mergePluginInstallsPage({ ...context, db: counting(context.db, count) }, "guest", "user"),
                );

                queries.push(count.queries);

                if (done) {
                    break;
                }
            }

            const { page: installs } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

            expect(Math.max(...queries)).toBeLessThanOrEqual(50);
            expect(installs.filter((install: any) => install.userId === "user")).toHaveLength(6);
        } finally {
            harness.close();
        }
    });

    it("moves an install with its links, links first and a few a call, so a merge stopped midway never splits them", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, status: "installed" as const, updatedAt: 0, version: "1.0.0" };
            const installId = await harness.run(async (context: any) => {
                const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "only", userId: "guest" });

                for (let index = 0; index < 10; index += 1) {
                    await context.db.insert("pluginItems", {
                        contentHash: "b".repeat(64),
                        createdAt: 0,
                        entryKey: `skill:${String(index)}`,
                        installId: id,
                        kind: "skill",
                        state: "created",
                        userId: "guest",
                    });
                }

                return id;
            });
            const queries: number[] = [];

            for (let call = 0; call < 10; call += 1) {
                const count = { queries: 0 };
                const { done } = await harness.run(
                    async (context: any) => await mergePluginInstallsPage({ ...context, db: counting(context.db, count) }, "guest", "user"),
                );

                queries.push(count.queries);

                const install = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));
                const { page: links } = await harness.run(async (context: any) => await context.db.pluginItems.findMany({ where: { installId } }));

                // Until the last call the install is still the guest's, so the next call finds it and its remaining links.
                if (links.some((link: any) => link.userId === "guest")) {
                    expect(install.userId).toBe("guest");
                }

                if (done) {
                    break;
                }
            }

            const { page: links } = await harness.run(async (context: any) => await context.db.pluginItems.findMany({ where: { installId } }));
            const install = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

            expect(queries.length).toBeGreaterThan(2);
            expect(Math.max(...queries)).toBeLessThanOrEqual(30);
            expect(install.userId).toBe("user");
            expect(links).toHaveLength(10);
            expect(links.every((link: any) => link.userId === "user")).toBe(true);
        } finally {
            harness.close();
        }
    });

    it("moves an install on to a new generation, so an uninstall claim taken from the guest's snapshot is refused", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, status: "installed" as const, updatedAt: 0, version: "1.0.0" };
            const installId = await harness.run(
                async (context: any) => await context.db.insert("pluginInstalls", { ...base, pluginSlug: "only", userId: "guest" }),
            );

            await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

            const claim = async () =>
                await harness.run(
                    async (context: any) =>
                        await patchInstallIf(
                            context,
                            installId,
                            1,
                            { generation: 2, leaseUntil: context.now + 60_000, status: "uninstalling" },
                            STALE,
                            "installed",
                        ),
                );

            expect(await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }))).toMatchObject({
                generation: 2,
                userId: "user",
            });
            await expect(claim()).rejects.toThrow("STALE_LEASE");
        } finally {
            harness.close();
        }
    });

    it("reads a duplicate install's skills from the primary, so a lagging replica cannot leave one attached to a deleted install", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, status: "installed" as const, updatedAt: 0, version: "1.0.0" };
            const guestInstall = await harness.run(async (context: any) => {
                await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "user" });

                const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "guest" });

                await context.db.insert("skills", {
                    description: "d",
                    instructions: "i",
                    name: "S",
                    pluginInstallId: id,
                    pluginMarker: "m",
                    slug: "s",
                    userId: "user",
                });

                return id;
            });

            // A replica that has not seen the skill shows none to a read at default consistency.
            const lagging = (context: any) => {
                const skills = {
                    ...context.db.skills,
                    findMany: async (options: any) =>
                        options.consistency === "primary" ? await context.db.skills.findMany(options) : { isDone: true, page: [] },
                };

                return { ...context, db: new Proxy(context.db, { get: (target, key) => (key === "skills" ? skills : Reflect.get(target, key)) }) };
            };

            for (let call = 0; call < 10; call += 1) {
                const { done } = await harness.run(async (context: any) => await mergePluginInstallsPage(lagging(context), "guest", "user"));

                if (done) {
                    break;
                }
            }

            const skill = await harness.run(async (context: any) => await context.db.skills.findFirst({ where: { slug: "s" } }));
            const install = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestInstall } }));

            expect(install).toBeNull();
            expect(skill).toMatchObject({ pluginInstallId: "", pluginMarker: "" });
        } finally {
            harness.close();
        }
    });

    describe("plugin installs and their slots", () => {
        const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, status: "installed" as const, updatedAt: 0, version: "1.0.0" };
        const open = () => lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        it("takes the drop path when the move meets an install the new account gained since the read", async () => {
            const harness = open();

            try {
                const guestInstall = await harness.run(async (context: any) => {
                    const userId = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "user" });
                    const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "guest" });

                    await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: userId, pluginSlug: "shared", userId: "user" });
                    await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug: "shared", userId: "guest" });

                    return id;
                });

                // The target read misses the new account's install, as a read that ran before its create would.
                const blind = (context: any) => {
                    const installs = {
                        ...context.db.pluginInstalls,
                        findFirst: async (options: any) => (options.where?.userId === "user" ? null : await context.db.pluginInstalls.findFirst(options)),
                    };

                    return {
                        ...context,
                        db: new Proxy(context.db, { get: (target, key) => (key === "pluginInstalls" ? installs : Reflect.get(target, key)) }),
                    };
                };

                const first = await harness.run(async (context: any) => await mergePluginInstallsPage(blind(context), "guest", "user"));

                expect(first.done).toBe(false);

                for (let call = 0; call < 10; call += 1) {
                    const { done } = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                    if (done) {
                        break;
                    }
                }

                const { page } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

                expect(page.map((row: any) => [row.userId, row.pluginSlug])).toStrictEqual([["user", "shared"]]);
                expect(page.some((row: any) => row._id === guestInstall)).toBe(false);

                const { page: slots } = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({}));

                expect(slots.map((row: any) => row.userId)).toStrictEqual(["user"]);
            } finally {
                harness.close();
            }
        });

        it("waits and comes back when the new account holds a live slot for the plugin but no install yet", async () => {
            const harness = open();

            try {
                const { guestInstall } = await harness.run(async (context: any) => {
                    const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "guest" });

                    await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug: "shared", userId: "guest" });
                    // A fresh slot with no install id: another move or a create of the new account's is mid-way.
                    await context.db.insert("pluginInstallSlots", { createdAt: context.now, pluginSlug: "shared", userId: "user" });

                    return { guestInstall: id };
                });

                const result = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
                const install = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestInstall } }));
                const { page: slots } = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({}));

                expect(result).toMatchObject({ busy: true, done: false });
                expect(install).toMatchObject({ generation: 1, userId: "guest" });
                expect(
                    slots.map((row: any) => [row.userId, row.installId]).toSorted((a: string[], b: string[]) => a.join(",").localeCompare(b.join(","))),
                ).toStrictEqual([
                    ["guest", guestInstall],
                    ["user", undefined],
                ]);
            } finally {
                harness.close();
            }
        });

        it("moves the slot with the install", async () => {
            const harness = open();

            try {
                await harness.run(async (context: any) => {
                    const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "only", userId: "guest" });

                    await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug: "only", userId: "guest" });
                });

                await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                const { page } = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({}));

                expect(page.map((row: any) => row.userId)).toStrictEqual(["user"]);
            } finally {
                harness.close();
            }
        });

        it("refuses a takeover of a duplicate install while its drop runs", async () => {
            const harness = open();

            try {
                const guestInstall = await harness.run(async (context: any) => {
                    await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "user" });

                    return await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "guest" });
                });
                const outcome: { error?: unknown } = {};

                // The skills are read right after the claim: an uninstall of the guest's install arrives at that point.
                const interrupted = (context: any) => {
                    const skills = {
                        ...context.db.skills,
                        findMany: async (options: any) => {
                            await uninstallRows(context, "guest", "shared").catch((error: unknown) => {
                                outcome.error = error;
                            });

                            return await context.db.skills.findMany(options);
                        },
                    };

                    return { ...context, db: new Proxy(context.db, { get: (target, key) => (key === "skills" ? skills : Reflect.get(target, key)) }) };
                };

                await harness.run(async (context: any) => await mergePluginInstallsPage(interrupted(context), "guest", "user"));

                expect(String((outcome.error as Error | undefined)?.message)).toContain("is busy");
                expect(await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestInstall } }))).toBeNull();
            } finally {
                harness.close();
            }
        });

        it("drops a duplicate with more children than one call handles over several calls, and deletes its install and slot", async () => {
            const harness = open();

            try {
                const guestInstall = await harness.run(async (context: any) => {
                    await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "user" });

                    const id = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "guest" });

                    await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug: "shared", userId: "guest" });

                    for (let index = 0; index < 10; index += 1) {
                        await context.db.insert("pluginItems", {
                            contentHash: "b".repeat(64),
                            createdAt: 0,
                            entryKey: `skill:${String(index)}`,
                            installId: id,
                            kind: "skill",
                            state: "created",
                            userId: "guest",
                        });
                        await context.db.insert("skills", {
                            description: "d",
                            instructions: "i",
                            name: `s${String(index)}`,
                            pluginInstallId: id,
                            pluginMarker: `${id}:skill:${String(index)}`,
                            slug: `s${String(index)}`,
                            userId: "user",
                        });
                    }

                    return id;
                });

                let calls = 0;

                for (; calls < 20; calls += 1) {
                    const { done } = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));

                    if (done) {
                        break;
                    }
                }

                const { page: skills } = await harness.run(async (context: any) => await context.db.skills.findMany({}));
                const { page: slots } = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({ where: { userId: "guest" } }));

                expect(calls).toBeGreaterThan(2);
                expect(await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: guestInstall } }))).toBeNull();
                expect(slots).toStrictEqual([]);
                expect(skills).toHaveLength(10);
                expect(skills.every((skill: any) => skill.pluginInstallId === "")).toBe(true);
            } finally {
                harness.close();
            }
        });

        it("leaves an install an uninstall holds to that uninstall: busy, nothing changed", async () => {
            const harness = open();

            try {
                const id = await harness.run(async (context: any) => {
                    await context.db.insert("pluginInstalls", { ...base, pluginSlug: "shared", userId: "user" });

                    return await context.db.insert("pluginInstalls", {
                        ...base,
                        leaseUntil: context.now + 60_000,
                        pluginSlug: "shared",
                        status: "uninstalling",
                        userId: "guest",
                    });
                });

                const result = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
                const install = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: id } }));

                expect(result).toMatchObject({ busy: true, done: false });
                expect(install).toMatchObject({ generation: 1, status: "uninstalling", userId: "guest" });
            } finally {
                harness.close();
            }
        });

        it("skips an install an action holds, asks to be tried again, and finishes once the lease has ended", async () => {
            const harness = open();

            vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

            try {
                const { held, settled } = await harness.run(async (context: any) => {
                    const heldId = await context.db.insert("pluginInstalls", {
                        ...base,
                        leaseUntil: context.now + 60_000,
                        pluginSlug: "busy",
                        status: "updating",
                        userId: "guest",
                    });
                    const settledId = await context.db.insert("pluginInstalls", { ...base, pluginSlug: "idle", userId: "guest" });

                    return { held: heldId, settled: settledId };
                });

                const result = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
                const { page: mid } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

                expect(result).toMatchObject({ busy: true, done: false });
                expect(mid.find((row: any) => row._id === held)).toMatchObject({ generation: 1, userId: "guest" });
                expect(mid.find((row: any) => row._id === settled)).toMatchObject({ userId: "user" });

                await harness.run(async (context: any) => {
                    await context.db.patch("pluginInstalls", held, { leaseUntil: 1, status: "installed" });
                });

                const after = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
                const { page: end } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

                expect(after.busy).toBeUndefined();
                expect(end.every((row: any) => row.userId === "user")).toBe(true);
            } finally {
                vi.useRealTimers();
                harness.close();
            }
        });

        it("keeps an install an action took over between the merge's read and its write", async () => {
            const harness = open();

            try {
                const id = await harness.run(
                    async (context: any) => await context.db.insert("pluginInstalls", { ...base, pluginSlug: "taken", userId: "guest" }),
                );

                // The merge reads generation 1; by its write an action has moved the row to generation 2.
                const racing = (context: any) => {
                    const installs = {
                        ...context.db.pluginInstalls,
                        findMany: async (options: any) => {
                            const read = await context.db.pluginInstalls.findMany(options);

                            await context.db.patch("pluginInstalls", id, { generation: 2 });

                            return read;
                        },
                    };

                    return {
                        ...context,
                        db: new Proxy(context.db, { get: (target, key) => (key === "pluginInstalls" ? installs : Reflect.get(target, key)) }),
                    };
                };

                const result = await harness.run(async (context: any) => await mergePluginInstallsPage(racing(context), "guest", "user"));
                const row = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: id } }));

                expect(result).toMatchObject({ busy: true, done: false });
                expect(row).toMatchObject({ generation: 2, userId: "guest" });
            } finally {
                harness.close();
            }
        });
    });

    it("moves a guest's rule-file rows a few per call, each read charged whole, until all are the new account's", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 10; index += 1) {
                    await context.db.insert("projectRuleFiles", { files: [], projectId: `project-${String(index)}`, updatedAt: 0, userId: "guest" });
                }
            });

            const { calls, done } = await reassignCounted(harness);
            const moved = await harness.run(async (context: any) => await context.db.projectRuleFiles.findMany({ where: { userId: "user" } }));

            // Never more than the table's few a call, and never more than the invocation's queries allow.
            expect(done).toBe(true);
            expect(Math.max(...calls.map((call) => call.reassigned))).toBeLessThanOrEqual(8);
            expect(Math.max(...calls.map((call) => call.queries))).toBeLessThanOrEqual(50);
            expect(moved.page).toHaveLength(10);
        } finally {
            harness.close();
        }
    });

    it("re-points a snapshot body whose link was never written, so the new account's erasure and sweep reach it", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                const expiresAt = Date.UTC(2030, 0, 1);

                // The guest's own chat and own link: no row of a link names it, only its owner and maker do.
                await context.db.insert("chatSnapshotBodies", { createdBy: "guest", expiresAt, messages: [], ownerId: "guest" });
                // Made by an admin grantee on the guest's chat, and made by the guest on a chat that is another account's.
                await context.db.insert("chatSnapshotBodies", { createdBy: "grantee", expiresAt, messages: [], ownerId: "guest" });
                await context.db.insert("chatSnapshotBodies", { createdBy: "guest", expiresAt, messages: [], ownerId: "elsewhere" });
                await context.db.insert("chatSnapshotBodies", { createdBy: "other", expiresAt, messages: [], ownerId: "other" });
            });

            for (let call = 0; call < 5; call += 1) {
                const { done } = (await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows))) as { done: boolean };

                if (done) {
                    break;
                }
            }

            const bodies = (await harness.run(async (context: any) => await context.db.chatSnapshotBodies.findMany({}))) as {
                page: { createdBy: string; ownerId: string }[];
            };

            expect(bodies.page.map((body) => [body.createdBy, body.ownerId]).toSorted((a, b) => String(a).localeCompare(String(b)))).toStrictEqual([
                ["grantee", "user"],
                ["other", "other"],
                ["user", "elsewhere"],
                ["user", "user"],
            ]);
        } finally {
            harness.close();
        }
    });

    it("moves the guest's snapshot bodies a few per call, each read charged whole, until all are the new account's", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 10; index += 1) {
                    await context.db.insert("chatSnapshotBodies", { createdBy: "guest", expiresAt: 1, messages: [], ownerId: "guest" });
                }
            });

            const { calls, done } = await reassignCounted(harness);
            const { page } = (await harness.run(async (context: any) => await context.db.chatSnapshotBodies.findMany({ where: { ownerId: "user" } }))) as {
                page: unknown[];
            };

            expect(done).toBe(true);
            expect(calls.length).toBeGreaterThan(1);
            expect(Math.max(...calls.map((call) => call.reassigned))).toBeLessThanOrEqual(8);
            expect(Math.max(...calls.map((call) => call.queries))).toBeLessThanOrEqual(50);
            expect(page).toHaveLength(10);
        } finally {
            harness.close();
        }
    });

    describe("a call's D1 queries and the snapshot links it moves", () => {
        const insertLinkWithBody = async (context: any, index: number, guest = "guest") => {
            const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: guest, expiresAt: 2, messages: [], ownerId: guest });

            await context.db.insert("chatSnapshots", {
                audience: "anyone",
                bodyId,
                createdAt: 1,
                createdBy: guest,
                expiresAt: 2,
                includesToolDetails: false,
                messageCount: 0,
                ownerId: guest,
                threadId: `thread-${String(index)}`,
                tokenHash: `hash-${String(index)}-${guest}`,
            });
        };

        /** The links in the store with whether the body each names is there, and whose each half is. */
        const linksWithBodies = async (harness: any) =>
            (await harness.run(async (context: any) => {
                const { page: links } = (await context.db.chatSnapshots.findMany({})) as { page: { bodyId: string; ownerId: string }[] };
                const { page: bodies } = (await context.db.chatSnapshotBodies.findMany({})) as { page: { _id: string; ownerId: string }[] };

                return links.map((link) => {
                    return { body: bodies.find((body) => body._id === link.bodyId)?.ownerId ?? null, link: link.ownerId };
                });
            })) as { body: null | string; link: string }[];

        it("moves links with their bodies, and the tables behind them, over calls that each stay within an invocation's 50 queries", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                await harness.run(async (context: any) => {
                    // Eight bodies cost sixteen queries on their own, and the loop reads a table each: more than a call may run.
                    for (let index = 0; index < 12; index += 1) {
                        await insertLinkWithBody(context, index);
                    }

                    for (let index = 0; index < 30; index += 1) {
                        await context.db.insert("knowledgeCollections", {
                            createdAt: index,
                            name: `Notes ${String(index)}`,
                            updatedAt: index,
                            userId: "guest",
                        });
                    }

                    // One body with no link: moved by its own table's pass, last.
                    await context.db.insert("chatSnapshotBodies", { createdBy: "guest", expiresAt: 2, messages: [], ownerId: "guest" });
                });

                const { calls, done } = await reassignCounted(harness);

                expect(done).toBe(true);
                expect(Math.max(...calls.map((call) => call.queries))).toBeLessThanOrEqual(50);
                expect(calls.length).toBeGreaterThan(3);
                const { page: guestBodies } = (await harness.run(
                    async (context: any) => await context.db.chatSnapshotBodies.findMany({ where: { ownerId: "guest" } }),
                )) as { page: unknown[] };

                expect(await linksWithBodies(harness)).toEqual(
                    Array.from({ length: 12 }, () => {
                        return { body: "user", link: "user" };
                    }),
                );
                expect(guestBodies).toEqual([]);
            } finally {
                harness.close();
            }
        });

        it("keeps the new account at the cap when the guest's live links come on top of its own, each call within the invocation's 50 queries", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "chatSnapshotSlots", "shardActivity"]) as never);
            const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;

            try {
                await harness.run(async (context: any) => {
                    // The new account has 46 links of its own, and the guest 8: only the newest four fit.
                    for (let index = 0; index < 54; index += 1) {
                        const account = index < 46 ? "user" : "guest";
                        const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: account, expiresAt, messages: [], ownerId: account });
                        const slotId = await context.db.insert("chatSnapshotSlots", {
                            claimedAt: 1,
                            createdBy: account,
                            expiresAt,
                            slot: index < 46 ? index : index - 46,
                        });

                        await context.db.insert("chatSnapshots", {
                            audience: "anyone",
                            bodyId,
                            createdAt: index < 46 ? 1 : 1000 + index,
                            createdBy: account,
                            expiresAt,
                            includesToolDetails: false,
                            messageCount: 0,
                            ownerId: account,
                            slotId,
                            threadId: `thread-${String(index)}`,
                            tokenHash: `hash-${String(index)}`,
                        });
                    }

                    // The loop that walks the tables must not move a live link past the step's decision: a knowledge collection beside them.
                    await context.db.insert("knowledgeCollections", { createdAt: 1, name: "Notes", updatedAt: 1, userId: "guest" });
                });

                const { calls, done } = await reassignCounted(harness);
                const { page: links } = (await harness.run(async (context: any) => await context.db.chatSnapshots.findMany({}))) as {
                    page: { createdAt: number; createdBy: string; ownerId: string; tokenHash: string }[];
                };
                const { page: slots } = (await harness.run(async (context: any) => await context.db.chatSnapshotSlots.findMany({}))) as {
                    page: { createdBy: string; slot: number }[];
                };

                expect(done).toBe(true);
                expect(calls.length).toBeGreaterThan(1);
                expect(Math.max(...calls.map((call) => call.queries))).toBeLessThanOrEqual(50);
                expect(links).toHaveLength(50);
                expect(links.every((link) => link.ownerId === "user" && link.createdBy === "user")).toBe(true);
                // The newest four of the guest's eight (indexes 50 to 53) are the ones that moved.
                expect(
                    links
                        .filter((link) => link.createdAt > 1)
                        .map((link) => link.tokenHash)
                        .toSorted((a, b) => a.localeCompare(b)),
                ).toEqual(["hash-50", "hash-51", "hash-52", "hash-53"]);
                expect(
                    slots
                        .filter((slot) => slot.createdBy === "user")
                        .map((slot) => slot.slot)
                        .toSorted((a, b) => a - b),
                ).toEqual(Array.from({ length: 50 }, (_, index) => index));
                expect(slots.some((slot) => slot.createdBy === "guest")).toBe(false);
            } finally {
                harness.close();
            }
        });

        it("still moves a row of the last table when every table before it is empty, and plans no more than the invocation allows", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                const empty = await reassignCounted(harness);
                const tables = Object.values(GLOBAL_USER_COLUMNS).filter((columns) => columns.length > 0).length;

                // What an empty call costs is within what the constants plan for it (the prelude, a read a table, the settle's read and the tail), so a
                // table added to the loop that pushes it past the call's budget fails here and not by starving the merge of progress.
                expect(empty.done).toBe(true);
                expect(empty.calls).toHaveLength(1);
                expect(empty.calls[0]!.queries).toBeLessThanOrEqual(GLOBAL_PRELUDE_QUERIES + tables + 1 + GLOBAL_TAIL_QUERIES);
                // Room for a row of the last table (a body: a read and a write, 2) after the reads of every table: the call that reaches it
                // with nothing ahead of it to move still has the queries to move one.
                expect(GLOBAL_PRELUDE_QUERIES + tables + 2).toBeLessThanOrEqual(GLOBAL_CALL_QUERIES - GLOBAL_TAIL_QUERIES - 1);

                await harness.run(async (context: any) => {
                    await context.db.insert("chatSnapshotBodies", { createdBy: "guest", expiresAt: 2, messages: [], ownerId: "guest" });
                });

                const { calls, done } = await reassignCounted(harness);

                expect(done).toBe(true);
                expect(calls[0]!.reassigned).toBe(1);
            } finally {
                harness.close();
            }
        });

        it("leaves every link with its body when the new account's erasure begins between two calls of the merge", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                await harness.run(async (context: any) => {
                    for (let index = 0; index < 12; index += 1) {
                        await insertLinkWithBody(context, index);
                    }
                });

                // One call moves only some of the links (and, with each, its body), then the new account's erasure drains its snapshot rows.
                await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows));

                for (let round = 0; round < 10; round += 1) {
                    const { hasMore } = (await harness.run(async (context: any) => await eraseChatSnapshotsBatch(context, "user"))) as { hasMore: boolean };

                    if (!hasMore) {
                        break;
                    }
                }

                const left = await linksWithBodies(harness);

                // Nothing of the new account is left, and no link outlives its body: what the call had not moved is still the guest's, whole.
                expect(left.length).toBeGreaterThan(0);
                expect(left.length).toBeLessThan(12);
                expect(left.every((row) => row.link === "guest" && row.body === "guest")).toBe(true);
            } finally {
                harness.close();
            }
        });

        /** `db` whose first write of the given table throws, as a D1 statement that fails after the writes before it landed. */
        const failingFirstWriteTo = (db: any, table: string): any => {
            let failed = false;

            return new Proxy(db, {
                get: (target, key) => {
                    const value = target[key];

                    if (key === "patch" && typeof value === "function") {
                        return async (name: string, ...rest: unknown[]) => {
                            if (name === table && !failed) {
                                failed = true;

                                throw new Error("D1 statement failed");
                            }

                            return await value.call(target, name, ...rest);
                        };
                    }

                    return typeof value === "function" ? value.bind(target) : value;
                },
            });
        };

        /** One link and its body, both the guest's, and the state a stopped merge step leaves: the link patched to the new account first. */
        const linkMovedBodyLeft = async (harness: any) => {
            await harness.run(async (context: any) => {
                await insertLinkWithBody(context, 0);

                const { page } = (await context.db.chatSnapshots.findMany({})) as { page: { _id: string }[] };

                await context.db.patch("chatSnapshots", page[0]!._id, { createdBy: "user", ownerId: "user" });
            });
        };

        const eraseGuestSnapshots = async (harness: any) => {
            for (let round = 0; round < 10; round += 1) {
                const { hasMore } = (await harness.run(async (context: any) => await eraseChatSnapshotsBatch(context, "guest"))) as { hasMore: boolean };

                if (!hasMore) {
                    return;
                }
            }
        };

        /** One merge call with the first write to `table` failing; the error is caught inside the step, so the writes before it commit (D1 has no transaction across them). */
        const mergeCallFailingAt = async (harness: any, table: string): Promise<string> =>
            (await harness.run(async (context: any) => {
                const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

                try {
                    await handlerOf(reassignGlobalRows)({ ...context, db: failingFirstWriteTo(context.db, table) }, { from: "guest", generation, to: "user" });
                } catch (error) {
                    return (error as Error).message;
                }

                return "no failure";
            })) as string;

        it("keeps the pair whole when the body's move fails after the link's, whether the merge or the guest's erasure comes next", async () => {
            for (const next of ["merge", "erasure"] as const) {
                const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

                try {
                    await harness.run(async (context: any) => await insertLinkWithBody(context, 0));

                    expect(await mergeCallFailingAt(harness, "chatSnapshotBodies")).toBe("D1 statement failed");
                    // What the failed step left: the link is the new account's, the body still the guest's.
                    expect(await linksWithBodies(harness)).toEqual([{ body: "guest", link: "user" }]);

                    if (next === "erasure") {
                        await eraseGuestSnapshots(harness);
                    }

                    const { done: first } = await reassignCounted(harness);

                    expect(first).toBe(true);
                    expect(await linksWithBodies(harness)).toEqual([{ body: "user", link: "user" }]);

                    // Run again: nothing left to move, nothing changes.
                    const { done: second } = await reassignCounted(harness);

                    expect(second).toBe(true);
                    expect(await linksWithBodies(harness)).toEqual([{ body: "user", link: "user" }]);
                } finally {
                    harness.close();
                }
            }
        });

        it("leaves a link its content when the guest's erasure comes between the link's move and the body's, and the merge is run again", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                await linkMovedBodyLeft(harness);
                expect(await linksWithBodies(harness)).toEqual([{ body: "guest", link: "user" }]);

                await eraseGuestSnapshots(harness);

                // The guest's id is off the body, and the link still has its content: the body went to the link's account, not out of the store.
                expect(await linksWithBodies(harness)).toEqual([{ body: "user", link: "user" }]);

                // The merge's retry (an erasure that stopped it has nothing left to stop) finds nothing to do, and a second run changes nothing.
                const { done: first } = await reassignCounted(harness);
                const { done: second } = await reassignCounted(harness);

                expect([first, second]).toEqual([true, true]);
                expect(await linksWithBodies(harness)).toEqual([{ body: "user", link: "user" }]);
            } finally {
                harness.close();
            }
        });

        it("leaves a link its content when the new account's erasure comes while the body has moved and the link still names the guest", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                // A link the guest wrote after the call walked the links, whose body the pass over the bodies then moved: the body is the new
                // account's, the link still the guest's.
                await harness.run(async (context: any) => {
                    await insertLinkWithBody(context, 0);

                    const { page } = (await context.db.chatSnapshotBodies.findMany({})) as { page: { _id: string }[] };

                    await context.db.patch("chatSnapshotBodies", page[0]!._id, { createdBy: "user", ownerId: "user" });
                });
                expect(await linksWithBodies(harness)).toEqual([{ body: "user", link: "guest" }]);

                for (let round = 0; round < 10; round += 1) {
                    const { hasMore } = (await harness.run(async (context: any) => await eraseChatSnapshotsBatch(context, "user"))) as { hasMore: boolean };

                    if (!hasMore) {
                        break;
                    }
                }

                // The erasure takes nothing the link still names: the body goes back to the link's accounts, and the pair is whole.
                expect(await linksWithBodies(harness)).toEqual([{ body: "guest", link: "guest" }]);
            } finally {
                harness.close();
            }
        });

        it("hands a body to its link's owner without writing back a maker another account's merge moved since the erasure read the link", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                // The owner's merge moved the link and stopped before the body: the link is `user`'s, made by `guest-maker`; the body is still
                // `guest`'s and `guest-maker`'s. The guest's erasure reads that link ...
                await harness.run(async (context: any) => {
                    const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: "guest-maker", expiresAt: 2, messages: [], ownerId: "guest" });

                    await context.db.insert("chatSnapshots", {
                        audience: "anyone",
                        bodyId,
                        createdAt: 1,
                        createdBy: "guest-maker",
                        expiresAt: 2,
                        includesToolDetails: false,
                        messageCount: 0,
                        ownerId: "user",
                        threadId: "thread-0",
                        tokenHash: "hash-0",
                    });
                });

                // ... and the maker's own merge lands before the erasure writes: the link and the body are `maker-user`'s now.
                await harness.run(async (context: any) => {
                    const { db } = context;
                    const landed = new Proxy(db, {
                        get: (target, key) => {
                            const value = target[key];

                            if (key === "chatSnapshots") {
                                return new Proxy(value, {
                                    get: (table, method) => {
                                        const member = table[method];

                                        if (method !== "findFirst") {
                                            return typeof member === "function" ? member.bind(table) : member;
                                        }

                                        return async (...findArguments: unknown[]) => {
                                            const link = (await member.apply(table, findArguments)) as { _id: string; bodyId: string } | null;

                                            if (link !== null) {
                                                await target.patch("chatSnapshots", link._id, { createdBy: "maker-user" });
                                                await target.patch("chatSnapshotBodies", link.bodyId, { createdBy: "maker-user" });
                                            }

                                            return link;
                                        };
                                    },
                                });
                            }

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    await eraseChatSnapshotsBatch({ ...context, db: landed }, "guest");
                });
                await eraseGuestSnapshots(harness);

                const { page: bodies } = (await harness.run(async (context: any) => await context.db.chatSnapshotBodies.findMany({}))) as {
                    page: { createdBy: string; ownerId: string }[];
                };

                // Only the half that named the erased account changed hands; the maker the other merge wrote stays.
                expect(bodies).toMatchObject([{ createdBy: "maker-user", ownerId: "user" }]);
            } finally {
                harness.close();
            }
        });

        it("removes a pair whole when the link's move fails, because nothing of it has changed hands", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                await harness.run(async (context: any) => await insertLinkWithBody(context, 0));

                expect(await mergeCallFailingAt(harness, "chatSnapshots")).toBe("D1 statement failed");
                expect(await linksWithBodies(harness)).toEqual([{ body: "guest", link: "guest" }]);

                await eraseGuestSnapshots(harness);

                const { page: bodies } = (await harness.run(async (context: any) => await context.db.chatSnapshotBodies.findMany({}))) as { page: unknown[] };

                expect(await linksWithBodies(harness)).toEqual([]);
                expect(bodies).toEqual([]);
            } finally {
                harness.close();
            }
        });

        it("leaves every link with its body when the guest's own erasure begins between two calls of the merge", async () => {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

            try {
                await harness.run(async (context: any) => {
                    for (let index = 0; index < 12; index += 1) {
                        await insertLinkWithBody(context, index);
                    }
                });

                await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows));

                for (let round = 0; round < 10; round += 1) {
                    const { hasMore } = (await harness.run(async (context: any) => await eraseChatSnapshotsBatch(context, "guest"))) as { hasMore: boolean };

                    if (!hasMore) {
                        break;
                    }
                }

                const left = await linksWithBodies(harness);

                // The links the call moved are the new account's, content and all; the guest's erasure took the rest, link and body together.
                expect(left.length).toBeGreaterThan(0);
                expect(left.length).toBeLessThan(12);
                expect(left.every((row) => row.link === "user" && row.body === "user")).toBe(true);
            } finally {
                harness.close();
            }
        });
    });

    it("moves a snapshot link the guest both owns and made in one write, to the new account in both columns", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: "elsewhere", expiresAt: 2, messages: [], ownerId: "elsewhere" });

                await context.db.insert("chatSnapshots", {
                    audience: "anyone",
                    bodyId,
                    createdAt: 1,
                    createdBy: "guest",
                    expiresAt: 2,
                    includesToolDetails: false,
                    messageCount: 0,
                    ownerId: "guest",
                    threadId: "thread-1",
                    tokenHash: "hash",
                });
                await context.db.insert("chatSnapshots", {
                    audience: "anyone",
                    bodyId,
                    createdAt: 1,
                    createdBy: "grantee",
                    expiresAt: 2,
                    includesToolDetails: false,
                    messageCount: 0,
                    ownerId: "guest",
                    threadId: "thread-1",
                    tokenHash: "other-hash",
                });
            });

            expect(await reassignCounted(harness)).toMatchObject({ done: true });

            const links = (await harness.run(async (context: any) => await context.db.chatSnapshots.findMany({}))) as {
                page: { createdBy: string; ownerId: string }[];
            };

            expect(links.page.map((link) => [link.createdBy, link.ownerId]).toSorted((a, b) => String(a).localeCompare(String(b)))).toStrictEqual([
                ["grantee", "user"],
                ["user", "user"],
            ]);
        } finally {
            harness.close();
        }
    });

    it("re-points the account a guest's saved send claims belong to when the guest merges, so the account's erasure finds them", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("startClaimRoutes", { accountId: "guest-a", createdAt: 1, ownerId: "owner", userId: "guest-a" });
            });

            const { generation } = (await harness.run(
                async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest-a", to: "account-n" }),
            )) as { generation: number };

            for (let call = 1; call <= 20; call += 1) {
                const { done } = (await harness.run(
                    async (context: any) => await context.runMutation(reassignGlobalRows, { from: "guest-a", generation, to: "account-n" }),
                )) as { done: boolean };

                if (done) {
                    break;
                }
            }

            const rows = await harness.run(async (context: any) => await context.db.startClaimRoutes.findMany({ where: { ownerId: "owner" } }));

            // The account owns the route now; the claims on the owner's shard are still tagged with the guest's id (`userId`).
            expect(rows.page.map((row: any) => [row.accountId, row.userId])).toStrictEqual([["account-n", "guest-a"]]);
        } finally {
            harness.close();
        }
    });

    it("keeps the id a guest joined a chat or a page under when the invite moves to the account, also on one accepted before invites kept both", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                const chat = { expiresAt: 1, invitedBy: "owner", invitedEmail: "", ownerId: "owner", permission: "write", status: "accepted", threadId: "t" };

                await context.db.insert("threadInvites", { ...chat, acceptedBy: "guest-a", inviteToken: "older" });
                await context.db.insert("threadInvites", { ...chat, acceptedAs: "first-guest", acceptedBy: "guest-a", inviteToken: "moved-before" });
                // The guest's own invite, which somebody else accepted: nothing to keep of the guest.
                await context.db.insert("threadInvites", { ...chat, acceptedBy: "friend", inviteToken: "theirs", ownerId: "guest-a" });
                await context.db.insert("pageInvites", {
                    acceptedBy: "guest-a",
                    createdAt: 1,
                    expiresAt: 1,
                    ownerId: "owner",
                    pageId: "p",
                    permission: "comment",
                    status: "accepted",
                    tokenHash: "h",
                    userId: "owner",
                });
            });

            const { generation } = (await harness.run(
                async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest-a", to: "account-n" }),
            )) as { generation: number };

            for (let call = 1; call <= 20; call += 1) {
                const { done } = (await harness.run(
                    async (context: any) => await context.runMutation(reassignGlobalRows, { from: "guest-a", generation, to: "account-n" }),
                )) as { done: boolean };

                if (done) {
                    break;
                }
            }

            const { chats, pages } = await harness.run(async (context: any) => {
                const { page: threadInvites } = await context.db.threadInvites.findMany({});
                const { page: pageInvites } = await context.db.pageInvites.findMany({});

                return { chats: threadInvites, pages: pageInvites };
            });
            const byToken = Object.fromEntries(chats.map((row: any) => [row.inviteToken, [row.acceptedBy, row.acceptedAs, row.ownerId]]));

            expect(byToken).toStrictEqual({
                "moved-before": ["account-n", "first-guest", "owner"],
                older: ["account-n", "guest-a", "owner"],
                theirs: ["friend", undefined, "account-n"],
            });
            expect(pages).toMatchObject([{ acceptedAs: "guest-a", acceptedBy: "account-n" }]);
        } finally {
            harness.close();
        }
    });

    it("re-points an owner's shared-pin routes to the new account when the owner moves, so a collaborator's route still finds the thread", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("sharedPinRoutes", { createdAt: 1, ownerId: "owner-a", threadId: "thread-1", userId: "collaborator" });
            });

            // The owner's merge runs the same global pass with the owner as the moving account.
            const { generation } = (await harness.run(
                async (context: any) => await context.runMutation(acquireMergeLease, { from: "owner-a", to: "owner-n" }),
            )) as { generation: number };

            for (let call = 1; call <= 20; call += 1) {
                const { done } = (await harness.run(
                    async (context: any) => await context.runMutation(reassignGlobalRows, { from: "owner-a", generation, to: "owner-n" }),
                )) as { done: boolean };

                if (done) {
                    break;
                }
            }

            const rows = await harness.run(async (context: any) => await context.db.sharedPinRoutes.findMany({ where: { userId: "collaborator" } }));

            expect(rows.page.map((row: any) => [row.ownerId, row.threadId, row.userId])).toStrictEqual([["owner-n", "thread-1", "collaborator"]]);
        } finally {
            harness.close();
        }
    });

    it("moves a guest's grant revisions to the new account, keeping the higher count where both have one for a thread", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 4, threadId: "thread-1", userId: "guest" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 2, threadId: "thread-1", userId: "user" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 3, threadId: "thread-2", userId: "guest" });
            });

            // Grant work stops a call within its share of the invocation's D1 queries; the next call goes on.
            await expect(reassignUntilDone(harness)).resolves.toBeLessThan(10);

            const rows = await harness.run(async (context: any) => await context.db.threadAccessRevisions.findMany({ orderBy: [{ threadId: "asc" }] }));

            expect(rows.page.map((row: any) => [row.threadId, row.userId, row.revision])).toStrictEqual([
                ["thread-1", "user", 4],
                ["thread-2", "user", 3],
            ]);
        } finally {
            harness.close();
        }
    });

    it("leaves the new account one grant to a chat both held, at the merged count, the one that gives more", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);
        const grant = { grantedAt: 0, grantedBy: "owner", ownerId: "owner" };

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("threadAccess", { ...grant, permission: "read", revision: 4, threadId: "thread-1", userId: "guest" });
                await context.db.insert("threadAccess", { ...grant, permission: "write", revision: 6, threadId: "thread-1", userId: "user" });
                await context.db.insert("threadAccess", { ...grant, permission: "write", revision: 2, threadId: "thread-2", userId: "guest" });
                await context.db.insert("threadAccess", { ...grant, permission: "read", revision: 3, threadId: "thread-2", userId: "user" });
                // The guest's grant to thread-3 was removed (its count is left); the new account holds one there.
                await context.db.insert("threadAccess", { ...grant, permission: "read", revision: 6, threadId: "thread-3", userId: "user" });
                // The guest's wider grant to thread-4 has ended; the new account's lasting one is what reads.
                await context.db.insert("threadAccess", { ...grant, expiresAt: 1, permission: "admin", revision: 1, threadId: "thread-4", userId: "guest" });
                await context.db.insert("threadAccess", { ...grant, permission: "read", revision: 1, threadId: "thread-4", userId: "user" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 9, threadId: "thread-1", userId: "guest" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 6, threadId: "thread-1", userId: "user" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 2, threadId: "thread-2", userId: "guest" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 3, threadId: "thread-2", userId: "user" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 9, threadId: "thread-3", userId: "guest" });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 6, threadId: "thread-3", userId: "user" });
            });

            // Grant work stops a call within its share of the invocation's D1 queries; the next call goes on.
            await expect(reassignUntilDone(harness)).resolves.toBeLessThan(10);

            const grants = await harness.run(async (context: any) => await context.db.threadAccess.findMany({ orderBy: [{ threadId: "asc" }] }));
            const counts = await harness.run(async (context: any) => await context.db.threadAccessRevisions.findMany({ orderBy: [{ threadId: "asc" }] }));

            // One grant per chat, past the higher count a denial could have named (9 on thread-1 and thread-3, 3 on thread-2).
            expect(grants.page.map((row: any) => [row.threadId, row.userId, row.permission, row.revision])).toStrictEqual([
                ["thread-1", "user", "write", 11],
                ["thread-2", "user", "write", 4],
                ["thread-3", "user", "read", 10],
                ["thread-4", "user", "read", 2],
            ]);
            expect(counts.page.map((row: any) => [row.threadId, row.userId, row.revision])).toStrictEqual([
                ["thread-1", "user", 11],
                ["thread-2", "user", 4],
                ["thread-3", "user", 10],
                ["thread-4", "user", 2],
            ]);
        } finally {
            harness.close();
        }
    });

    it("merges a count the guest's grant took after the first revision pass before it reports the grants moved", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: "owner",
                    ownerId: "owner",
                    permission: "read",
                    revision: 2,
                    threadId: "thread-1",
                    userId: "user",
                });
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 2, threadId: "thread-1", userId: "user" });
            });
            // The owner removed the guest's grant to thread-1 after the first pass had moved the guest's count: the
            // removal advanced a count under the guest, past the new account's.
            grantRace.run = async (context) => {
                await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 5, threadId: "thread-1", userId: "guest" });
            };

            for (let call = 0; call < 5; call += 1) {
                const { done } = await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows));

                if (done) {
                    break;
                }
            }

            const grants = await harness.run(async (context: any) => await context.db.threadAccess.findMany({}));
            const counts = await harness.run(async (context: any) => await context.db.threadAccessRevisions.findMany({}));

            // Past the guest's 5 (a removal's last revision may equal the moved grant's), the grant settled past that.
            expect(counts.page.map((row: any) => [row.userId, row.revision])).toStrictEqual([["user", 7]]);
            expect(grants.page.map((row: any) => [row.userId, row.revision])).toStrictEqual([["user", 7]]);
        } finally {
            grantRace.run = undefined;
            harness.close();
        }
    });

    it("moves the counts on chats a guest owns over several calls, each within an invocation's D1 queries", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);
        const rows = 60;

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < rows; index += 1) {
                    await context.db.insert("threadAccessRevisions", { ownerId: "guest", revision: 1, threadId: `thread-${String(index)}`, userId: "reader" });
                }
            });

            const queries: number[] = [];

            for (let call = 0; call < 20; call += 1) {
                const count = { queries: 0 };
                const { done } = (await harness.run(async (context: any) => {
                    const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

                    return await handlerOf(reassignGlobalRows)({ ...context, db: counting(context.db, count) }, { from: "guest", generation, to: "user" });
                })) as { done: boolean };

                queries.push(count.queries);

                if (done) {
                    break;
                }
            }

            const left = await harness.run(async (context: any) => await context.db.threadAccessRevisions.findMany({ where: { ownerId: "guest" } }));
            const moved = await harness.run(async (context: any) => await context.db.threadAccessRevisions.findMany({ where: { ownerId: "user" } }));

            expect(queries.length).toBeGreaterThan(2);
            expect(Math.max(...queries)).toBeLessThanOrEqual(50);
            expect(left.page).toStrictEqual([]);
            expect(moved.page).toHaveLength(rows);
        } finally {
            harness.close();
        }
    });

    it("re-points nothing for a delivery whose lease a later one took, nor do the follow and pin-route moves", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(
                async (context: any) => await context.db.insert("knowledgeCollections", { createdAt: 0, name: "Guest notes", updatedAt: 0, userId: "guest" }),
            );

            const stale = (await harness.run(async (context: any) => {
                const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

                await context.runMutation(releaseMergeLease, { from: "guest", generation });
                await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

                return generation;
            })) as number;
            const args = { from: "guest", generation: stale, to: "user" };

            expect(await harness.run(async (context: any) => await context.runMutation(reassignGlobalRows, args))).toStrictEqual({
                done: false,
                fenced: true,
                reassigned: 0,
            });
            expect(await harness.run(async (context: any) => await context.runMutation(reassignThreadFollowsPage, args))).toStrictEqual({
                fenced: true,
                hasMore: false,
                moved: 0,
            });
            expect(await harness.run(async (context: any) => await context.runMutation(moveSharedPinRouteOf, { ...args, threadId: "thread-1" }))).toStrictEqual(
                { fenced: true },
            );
            const kept = (await harness.run(async (context: any) => await context.db.knowledgeCollections.findMany({ where: { userId: "guest" } }))) as {
                page: unknown[];
            };

            expect(kept.page).toHaveLength(1);
        } finally {
            harness.close();
        }
    });

    it("does not wait on a future lease left on an install that is not busy, and still waits on a busy one", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const base = { contentHash: "a".repeat(64), createdAt: 0, generation: 1, updatedAt: 0, version: "1.0.0" };
            const { idle, installing } = await harness.run(async (context: any) => {
                const idleId = await context.db.insert("pluginInstalls", {
                    ...base,
                    leaseUntil: context.now + 60_000,
                    pluginSlug: "idle",
                    status: "installed",
                    userId: "guest",
                });
                const installingId = await context.db.insert("pluginInstalls", {
                    ...base,
                    leaseUntil: context.now + 60_000,
                    pluginSlug: "busy",
                    status: "installing",
                    userId: "guest",
                });

                return { idle: idleId, installing: installingId };
            });

            const first = await harness.run(async (context: any) => await mergePluginInstallsPage(context, "guest", "user"));
            const rows = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

            expect(first).toMatchObject({ busy: true, done: false });
            expect(rows.page.find((row: any) => row._id === idle)).toMatchObject({ userId: "user" });
            expect(rows.page.find((row: any) => row._id === installing)).toMatchObject({ userId: "guest" });
        } finally {
            harness.close();
        }
    });

    it("does not defer the merge for a future lease on an installed install", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 1, createdAt: 1, organizationId: "org-1", userId: "guest" });
                await context.db.insert("pluginInstalls", {
                    contentHash: "a".repeat(64),
                    createdAt: 0,
                    generation: 1,
                    leaseUntil: context.now + 60_000,
                    pluginSlug: "idle",
                    status: "installed",
                    updatedAt: 0,
                    userId: "guest",
                    version: "1.0.0",
                });
            });

            expect(await beginRunOf(harness)).toMatchObject({ stopped: false });
            expect(await harness.run(async (context: any) => await asLeaseHolder(context, handOverOrganizationContributors))).toStrictEqual({
                done: true,
                fenced: false,
            });
        } finally {
            harness.close();
        }
    });

    it("defers the merge before any row is handed over while an action holds one of the guest's plugin installs", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const installId = await harness.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 1, createdAt: 1, organizationId: "org-1", userId: "guest" });

                return await context.db.insert("pluginInstalls", {
                    contentHash: "a".repeat(64),
                    createdAt: 0,
                    generation: 1,
                    leaseUntil: context.now + 60_000,
                    pluginSlug: "held",
                    status: "updating",
                    updatedAt: 0,
                    userId: "guest",
                    version: "1.0.0",
                });
            });

            expect(await beginRunOf(harness)).toMatchObject({ stopped: false });

            const held = await harness.run(async (context: any) => await asLeaseHolder(context, handOverOrganizationContributors));
            const untouched = await harness.run(
                async (context: any) => await context.db.usageOrganizationContributors.findMany({ where: { userId: "guest" } }),
            );

            expect(held).toStrictEqual({ deferred: true, done: false, fenced: false });
            expect(untouched.page.map((row: any) => row.mergedFrom ?? null)).toStrictEqual([null]);

            await harness.run(async (context: any) => await context.db.patch("pluginInstalls", installId, { leaseUntil: context.now - 1 }));

            expect(await harness.run(async (context: any) => await asLeaseHolder(context, handOverOrganizationContributors))).toStrictEqual({
                done: true,
                fenced: false,
            });
        } finally {
            harness.close();
        }
    });

    it("hands over, re-points and moves nothing of the guest's once an erasure of either account began after the run's start", async () => {
        for (const erased of ["guest", "user"]) {
            const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "threadFollows", "shardActivity"]) as never);

            try {
                await harness.run(async (context: any) => {
                    await context.db.insert("knowledgeCollections", { createdAt: 0, name: "Guest notes", updatedAt: 0, userId: "guest" });
                    await context.db.insert("threadFollows", { createdAt: 1, state: "on", threadId: "thread-1", updatedAt: 1, userId: "guest" });
                    await context.db.insert("usageOrganizationContributors", { cohort: 1, createdAt: 1, organizationId: "org-1", userId: "guest" });
                });
                expect(await beginRunOf(harness)).toMatchObject({ stopped: false });
                await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: erased }));

                const results = await harness.run(async (context: any) => [
                    await asLeaseHolder(context, handOverOrganizationContributors),
                    await asLeaseHolder(context, reassignGlobalRows),
                    await asLeaseHolder(context, reassignThreadFollowsPage),
                    await asLeaseHolder(context, moveSharedPinRouteOf, { threadId: "thread-1" }),
                ]);

                expect(results).toStrictEqual([
                    { done: false, erasing: true, fenced: false },
                    { done: false, erasing: true, reassigned: 0 },
                    { erasing: true, hasMore: false, moved: 0 },
                    { erasing: true, fenced: false },
                ]);

                const left = (await harness.run(async (context: any) => {
                    const { page: collections } = await context.db.knowledgeCollections.findMany({ where: { userId: "guest" } });
                    const { page: follows } = await context.db.threadFollows.findMany({ where: { userId: "guest" } });
                    const { page: contributors } = await context.db.usageOrganizationContributors.findMany({ where: { userId: "guest" } });

                    return [collections.length, follows.length, contributors.map((row: any) => row.mergedFrom ?? null)];
                })) as unknown[];

                expect(left).toStrictEqual([1, 1, [null]]);
                // The merge stopped there: its markers ended (the erasure's own stays) and its record went.
                expect(await movesOf(harness, "guest")).toStrictEqual(erased === "guest" ? ["erasing"] : []);
                expect(await movesOf(harness, "user")).toStrictEqual(erased === "user" ? ["erasing"] : []);
                expect(await progressRecordOf(harness, "guest")).toBeNull();
            } finally {
                harness.close();
            }
        }
    });

    it("hands a guest's knowledge collection to the new account, so its moved files can still be filed into it", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);

        try {
            const collectionId = (await harness.run(
                async (context: any) => await context.db.insert("knowledgeCollections", { createdAt: 0, name: "Guest notes", updatedAt: 0, userId: "guest" }),
            )) as string;

            await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows));

            await harness.run(async (context: any) => {
                await expect(requireOwnCollectionId(context.db, collectionId as never, "user")).resolves.toBeUndefined();
                await expect(requireOwnCollectionId(context.db, collectionId as never, "guest")).rejects.toMatchObject({
                    code: "NOT_FOUND",
                    message: "Collection not found",
                });
            });
        } finally {
            harness.close();
        }
    });
});

describe("reassignThreadFollowsPage", () => {
    const followsHarness = () => lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "threadFollows", "shardActivity"]) as never);

    it("moves a guest's follow row, and keeps the new account's own row where both follow a thread", async () => {
        const harness = followsHarness();

        try {
            const seeded = await harness.run(async (context: any) => {
                const thread = async (title: string) =>
                    (await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title, userId: "owner" })) as string;
                const follow = async (userId: string, threadId: string, state: string) =>
                    (await context.db.insert("threadFollows", { createdAt: 1, state, threadId, updatedAt: 1, userId })) as string;
                const both = await thread("Both follow");
                const guestOnly = await thread("Guest follows");

                return {
                    both,
                    guestBoth: await follow("guest", both, "muted"),
                    guestOnly,
                    guestOnlyRow: await follow("guest", guestOnly, "on"),
                    userBoth: await follow("user", both, "on"),
                };
            });

            const result = await harness.run(async (context: any) => await asLeaseHolder(context, reassignThreadFollowsPage));
            const rows = await harness.run(async (context: any) => {
                const { page } = await context.db.threadFollows.findMany({ where: {} });

                return page.map((row: Record<string, unknown>) => {
                    return { _id: row._id, state: row.state, threadId: row.threadId, userId: row.userId };
                });
            });

            expect(result).toStrictEqual({ hasMore: false, moved: 1 });
            expect(rows.toSorted((a: { _id: string }, b: { _id: string }) => a._id.localeCompare(b._id))).toStrictEqual(
                [
                    { _id: seeded.userBoth, state: "on", threadId: seeded.both, userId: "user" },
                    { _id: seeded.guestOnlyRow, state: "on", threadId: seeded.guestOnly, userId: "user" },
                ].toSorted((a, b) => a._id.localeCompare(b._id)),
            );
            expect(rows.some((row: { _id: string }) => row._id === seeded.guestBoth)).toBe(false);
        } finally {
            harness.close();
        }
    });

    it("moves at most one page per call and says whether rows remain", async () => {
        const harness = followsHarness();
        const follows = FOLLOW_MERGE_PAGE_SIZE + 1;

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < follows; index += 1) {
                    const threadId = await context.db.insert("threads", {
                        mode: "text",
                        model: "gpt-4o",
                        status: "active",
                        title: `T${String(index)}`,
                        userId: "owner",
                    });

                    await context.db.insert("threadFollows", { createdAt: 1, state: "on", threadId, updatedAt: 1, userId: "guest" });
                }
            });

            const page = async () => await harness.run(async (context: any) => await asLeaseHolder(context, reassignThreadFollowsPage));
            const left = async () =>
                await harness.run(async (context: any) => {
                    const { page: rows } = await context.db.threadFollows.findMany({ where: { userId: "guest" } });

                    return rows.length;
                });

            await expect(page()).resolves.toStrictEqual({ hasMore: true, moved: FOLLOW_MERGE_PAGE_SIZE });
            await expect(left()).resolves.toBe(1);
            await expect(page()).resolves.toStrictEqual({ hasMore: false, moved: 1 });
            await expect(left()).resolves.toBe(0);
        } finally {
            harness.close();
        }
    });

    it("is no longer part of reassignGlobalRows, which would run every page in one mutation", async () => {
        const harness = followsHarness();

        try {
            await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "T", userId: "owner" });

                await context.db.insert("threadFollows", { createdAt: 1, state: "on", threadId, updatedAt: 1, userId: "guest" });
            });

            await harness.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows));
            const left = await harness.run(async (context: any) => await context.db.threadFollows.findMany({ where: { userId: "guest" } }));

            expect(left.page).toHaveLength(1);
        } finally {
            harness.close();
        }
    });
});

describe("deleteMergedGuest", () => {
    const harnessWithUsers = () =>
        lunoraTest(
            schemaWithShardedTables([
                "user",
                "session",
                "account",
                "member",
                "twoFactor",
                "passkey",
                "shardRoutes",
                "shardActivity",
                "threadAccess",
                "threadAccessRevisions",
                "accountMoves",
                "threadFollows",
                "sharedPinRoutes",
            ]) as never,
        );

    const insertUser = async (harness: ReturnType<typeof harnessWithUsers>, isAnonymous: boolean) =>
        (await harness.run(
            async (context: any) =>
                await context.db.insert("user", {
                    createdAt: 0,
                    email: `${String(Math.random())}@example.com`,
                    emailVerified: false,
                    isAnonymous,
                    name: "U",
                    updatedAt: 0,
                }),
        )) as string;

    const mergeMarkOf = async (harness: ReturnType<typeof harnessWithUsers>, id: string) =>
        await harness.run(async (context: any) => await mergedGuestTarget(context, id));

    const userExists = async (harness: ReturnType<typeof harnessWithUsers>, id: string) =>
        await harness.run(async (context: any) => (await context.db.user.findFirst({ where: { _id: id } })) !== null);

    /** The guest's deletion by a merge run holding `generation`, after the newest generation the shard saw is `seen`. */
    const deleteGuest = async (
        harness: ReturnType<typeof harnessWithUsers>,
        userId: string,
        { generation = 1, seen = generation }: { generation?: number; seen?: number } = {},
    ) =>
        await harness.run(async (context: any) => {
            await context.runMutation(noteMergeGeneration, { from: userId, generation: seen });

            return await context.runMutation(deleteMergedGuest, { generation, userId });
        });

    it("keeps the guest while an owed pin restore still names it, and deletes it once that restore has settled", async () => {
        const harness = harnessWithUsers();
        const guest = await insertUser(harness, true);
        const owed = (await harness.run(
            async (context: any) =>
                await context.db.insert("pendingPinRestores", {
                    dispatchedAt: 1,
                    ownerId: "user",
                    routeCreatedAt: 1,
                    threadId: "thread-1",
                    until: 1,
                    userId: guest,
                }),
        )) as string;

        expect(await deleteGuest(harness, guest)).toStrictEqual({ deleted: false, pinsRemain: true });

        await harness.run(async (context: any) => await context.db.delete("pendingPinRestores", owed));

        expect(await deleteGuest(harness, guest)).toStrictEqual({ deleted: true });
    });

    it("keeps the guest while its pin-write leases remain, and clears them a batch per call", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            // More than one batch of lease rows, as a guest with many pin writes leaves behind.
            await harness.run(async (context: any) => {
                for (let index = 0; index < 45; index += 1) {
                    await context.db.insert("pinWriteLeases", { expiresAt: 0, userId: guest, writerId: `writer-${String(index)}` });
                }
            });

            expect(await deleteGuest(harness, guest)).toStrictEqual({ deleted: false, leasesRemain: true });
            await expect(userExists(harness, guest)).resolves.toBe(true);

            let result: { deleted: boolean; leasesRemain?: boolean } = { deleted: false, leasesRemain: true };

            for (let call = 0; call < 5 && result.leasesRemain === true; call += 1) {
                result = await deleteGuest(harness, guest);
            }

            expect(result).toStrictEqual({ deleted: true });

            const leases = await harness.run(async (context: any) => await context.db.pinWriteLeases.findMany({ where: { userId: guest } }));

            expect(leases.page).toHaveLength(0);
        } finally {
            harness.close();
        }
    });

    it("takes the guest's pins-left signal with it", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(
                async (context: any) =>
                    await context.db.insert("idempotencyClaims", {
                        claimedAt: 0,
                        expiresAt: IMPORT_MARKER_EXPIRES_AT,
                        key: guest,
                        result: "",
                        scope: MERGE_PINS_LEFT_SCOPE,
                        userId: guest,
                    }),
            );

            expect(await deleteGuest(harness, guest)).toStrictEqual({ deleted: true });
            expect(await harness.run(async (context: any) => await context.runMutation(pinsLeftShard, { ownerId: guest }))).toStrictEqual({
                abandoned: false,
                left: false,
            });
            // Its generation goes with it, and a later run's note writes none for a guest that is gone.
            expect(await claimKeysOf(harness, MERGE_GENERATION_SCOPE)).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("reads the guest's `user` row from the primary, so a replica that has not seen it yet never passes for its deletion", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: guest, generation: 1 }));

            const result = await harness.run(async (context: any) => {
                // A lagging replica: every `user` read that does not ask for the primary finds no row.
                const lagging = (options: { consistency?: string }) =>
                    options.consistency === "primary" ? context.db.user.findFirst(options) : Promise.resolve(null);
                const db = new Proxy(context.db, {
                    get: (target, key) =>
                        key === "user" ? new Proxy(target.user, { get: (table, name) => (name === "findFirst" ? lagging : table[name]) }) : target[key],
                });
                const ctx = Object.assign(Object.create(Object.getPrototypeOf(context) as object), context, { db });

                return await (deleteMergedGuest as any).handler(ctx, { generation: 1, userId: guest });
            });

            expect(result).toStrictEqual({ deleted: true });
            await expect(userExists(harness, guest)).resolves.toBe(false);
        } finally {
            harness.close();
        }
    });

    it("deletes a guest and its sessions", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(
                async (context: any) =>
                    await context.db.insert("session", { createdAt: 0, expiresAt: Date.now() + 60_000, token: "t", updatedAt: 0, userId: guest }),
            );

            const result = await deleteGuest(harness, guest);

            expect(result).toStrictEqual({ deleted: true });
            await expect(userExists(harness, guest)).resolves.toBe(false);
            // The merge mark goes with the guest; the new account's other routes stay.
            await expect(mergeMarkOf(harness, guest)).resolves.toBeNull();
            const sessions = await harness.run(async (context: any) => await context.db.session.findMany({ where: { userId: guest } }));

            expect(sessions.page).toStrictEqual([]);
            // A second run (queue redelivery) finds nothing to do, and leaves no generation behind.
            await expect(deleteGuest(harness, guest)).resolves.toStrictEqual({
                deleted: false,
            });
            expect(await claimKeysOf(harness, MERGE_GENERATION_SCOPE)).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("still moves and ends a guest whose `user` row the anonymous plugin deleted at sign-up", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);
            const thread = (await harness.run(
                async (context: any) =>
                    await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "mine", updatedAt: 1, userId: guest }),
            )) as string;

            // The plugin's `deleteUser` right after `onLinkAccount` queued the merge.
            await harness.run(async (context: any) => await context.db.delete("user", guest));

            // The merge's first run: its progress is short of the `guest` step, so the missing row does not end it.
            expect(await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: guest, generation: 1 }))).toStrictEqual({
                current: true,
            });
            // Its `guest` step sends it back for the row it has not moved yet.
            expect(await harness.run(async (context: any) => await context.runMutation(deleteMergedGuest, { generation: 1, userId: guest }))).toStrictEqual({
                deleted: false,
                rowsRemain: "threads",
            });

            await harness.run(async (context: any) => await context.db.delete("threads", thread));

            // Once the shard is empty the step ends the guest: no generation is left on its shard.
            expect(await harness.run(async (context: any) => await context.runMutation(deleteMergedGuest, { generation: 1, userId: guest }))).toStrictEqual({
                deleted: false,
            });
            expect(await claimKeysOf(harness, MERGE_GENERATION_SCOPE)).toStrictEqual([]);
            // A run whose progress is past that step writes none again.
            expect(
                await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: guest, generation: 2, pastGuest: true })),
            ).toStrictEqual({ current: false, guestGone: true });
            expect(await claimKeysOf(harness, MERGE_GENERATION_SCOPE)).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("lists, deletes and checks none of its rows, and keeps the guest, where every user runs on `__root__`", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);
            const other = (await harness.run(
                async (context: any) =>
                    await context.db.insert("threads", {
                        mode: "text",
                        model: "gpt-4o",
                        status: "active",
                        title: "someone else's",
                        updatedAt: 1,
                        userId: "other",
                    }),
            )) as string;
            const onRoot = async <T>(work: (context: any) => Promise<T>): Promise<T> => await runInShard("__root__", async () => await harness.run(work));

            await onRoot(async (context: any) => await context.runMutation(noteMergeGeneration, { from: guest, generation: 1 }));

            expect(
                await onRoot(async (context: any) => await context.runQuery(listShardRowsPage, { cursor: null, from: guest, table: "threads" })),
            ).toStrictEqual({
                continueCursor: null,
                isDone: true,
                page: [],
            });
            expect(await onRoot(async (context: any) => await context.runQuery(listShardRowsToClear, { from: guest, table: "threads" }))).toStrictEqual({
                digests: [],
                rows: [],
            });

            const row = await harness.run(async (context: any) => await context.db.get("threads", other));
            const { digests } = (await harness.run(
                async (context: any) => await context.runQuery(listShardRowsToClear, { from: guest, table: "threads" }),
            )) as {
                digests: string[];
            };

            expect(row).not.toBeNull();
            await onRoot(
                async (context: any) =>
                    await context.runMutation(deleteShardRows, { from: guest, generation: 1, rows: [{ digest: digests[0]!, id: other }], table: "threads" }),
            );
            expect(await harness.run(async (context: any) => await context.db.get("threads", other))).not.toBeNull();
            expect(await onRoot(async (context: any) => await firstTableWithGuestRows(context, guest))).toBeNull();
            expect(await onRoot(async (context: any) => await context.runMutation(deleteMergedGuest, { generation: 1, userId: guest }))).toStrictEqual({
                deleted: false,
                sharedShard: true,
            });
            await expect(userExists(harness, guest)).resolves.toBe(true);
        } finally {
            harness.close();
        }
    });

    it("keeps a guest that a thread follow still names, and says so", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "T", userId: "owner" });

                await context.db.insert("threadFollows", { createdAt: 1, state: "on", threadId, updatedAt: 1, userId: guest });
            });

            const result = await deleteGuest(harness, guest);

            expect(result).toStrictEqual({ deleted: false, followsRemain: true });
            await expect(userExists(harness, guest)).resolves.toBe(true);
        } finally {
            harness.close();
        }
    });

    it("keeps a guest that a shared pin route still names, and says so", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "T", userId: "owner" });

                await context.db.insert("sharedPinRoutes", { createdAt: 1, ownerId: "owner", threadId, userId: guest });
            });

            const result = await deleteGuest(harness, guest);

            expect(result).toStrictEqual({ deleted: false, pinsRemain: true });
            await expect(userExists(harness, guest)).resolves.toBe(true);
        } finally {
            harness.close();
        }
    });

    it("keeps a guest whose shard got a row after the merge cleared its table, and names the table", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(
                async (context: any) => await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "late", userId: guest }),
            );

            await expect(deleteGuest(harness, guest)).resolves.toStrictEqual({ deleted: false, rowsRemain: "threads" });
            await expect(userExists(harness, guest)).resolves.toBe(true);
        } finally {
            harness.close();
        }
    });

    it("deletes nothing for a merge run a later delivery has superseded", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await expect(deleteGuest(harness, guest, { generation: 1, seen: 2 })).resolves.toStrictEqual({ deleted: false, fenced: true });
            await expect(userExists(harness, guest)).resolves.toBe(true);
        } finally {
            harness.close();
        }
    });

    it("never deletes an account that is not a guest", async () => {
        const harness = harnessWithUsers();

        try {
            const member = await insertUser(harness, false);
            const result = await deleteGuest(harness, member);

            // A real account's shard gets no generation, so the step is refused before it reads anything.
            expect(result).toStrictEqual({ deleted: false, fenced: true });
            expect(await claimKeysOf(harness, MERGE_GENERATION_SCOPE)).toStrictEqual([]);
            // Even with one written by hand, the account is left alone.
            await harness.run(
                async (context: any) =>
                    await context.db.insert("idempotencyClaims", {
                        claimedAt: 0,
                        expiresAt: IMPORT_MARKER_EXPIRES_AT,
                        key: member,
                        result: JSON.stringify({ generation: 1 }),
                        scope: MERGE_GENERATION_SCOPE,
                        userId: member,
                    }),
            );
            expect(await harness.run(async (context: any) => await context.runMutation(deleteMergedGuest, { generation: 1, userId: member }))).toStrictEqual({
                deleted: false,
            });
            await expect(userExists(harness, member)).resolves.toBe(true);
        } finally {
            harness.close();
        }
    });

    it("erases the guest's share cards a few a call before it deletes the guest", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(async (context: any) => {
                for (let index = 0; index < 4; index += 1) {
                    await context.db.insert("threadShareCards", { lastActivityAt: index, ownerId: guest, threadId: `thread-${String(index)}`, updatedAt: 1 });
                }
            });

            const cardsLeft = async (ownerId: string) => {
                const { page } = await harness.run(async (context: any) => await context.db.threadShareCards.findMany({ where: { ownerId } }));

                return page.length;
            };

            // Three a call (its read and deletes fit the call's D1 statements); the merge calls again while any remain.
            expect(await deleteGuest(harness, guest)).toStrictEqual({ deleted: false, grantsRemain: true });
            expect(await cardsLeft(guest)).toBe(1);
            expect(await deleteGuest(harness, guest)).toStrictEqual({ deleted: true });
            expect(await cardsLeft(guest)).toBe(0);
        } finally {
            harness.close();
        }
    });

    it("keeps a guest that a thread grant still names, and says so", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            await harness.run(
                async (context: any) =>
                    await context.db.insert("threadAccessRevisions", { ownerId: "owner", revision: 1, threadId: "thread-1", userId: guest }),
            );
            await harness.run(async (context: any) => await setShardRoute(context, "merged-guest", guest, "user"));

            const result = await deleteGuest(harness, guest);

            expect(result).toStrictEqual({ deleted: false, grantsRemain: true });
            await expect(userExists(harness, guest)).resolves.toBe(true);
            // Still merging: the mark stays until the redelivery has moved the row.
            await expect(mergeMarkOf(harness, guest)).resolves.toBe("user");
        } finally {
            harness.close();
        }
    });

    it("drops the merge mark of a guest already deleted, once nothing names it", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);

            // Deleted by the anonymous plugin when the conversion completed in the guest's own browser.
            await harness.run(async (context: any) => {
                await setShardRoute(context, "merged-guest", guest, "user");
                await setShardRoute(context, "device", "device-1", "user");
                await context.db.delete("user", guest);
            });

            await expect(deleteGuest(harness, guest)).resolves.toStrictEqual({ deleted: false });
            await expect(mergeMarkOf(harness, guest)).resolves.toBeNull();
            await expect(harness.run(async (context: any) => await shardRouteOwner(context, "device", "device-1"))).resolves.toBe("user");
        } finally {
            harness.close();
        }
    });

    it("leaves one merge mark when a retried mark reads a replica that has not seen the first, and none after the cleanup", async () => {
        const harness = harnessWithUsers();

        try {
            const guest = await insertUser(harness, true);
            const markOnce = async () =>
                await harness.run(async (context: any) => {
                    // A replica that has not seen the first mark yet: only a primary read finds it.
                    const routes = new Proxy(context.db.shardRoutes, {
                        get: (target, key) =>
                            key === "findFirst"
                                ? async (query: { consistency?: string }) => (query.consistency === "primary" ? await target.findFirst(query) : null)
                                : target[key],
                    });
                    const db = new Proxy(context.db, { get: (target, key) => (key === "shardRoutes" ? routes : target[key]) });

                    await markGuestMerging({ ...context, db }, guest, "user", 0);
                });
            const marks = async () =>
                (await harness.run(async (context: any) => await context.db.shardRoutes.findMany({ where: { key: `merged-guest:${guest}` } }))) as {
                    page: unknown[];
                };

            await markOnce();
            await markOnce();

            const { page: retried } = await marks();

            expect(retried).toHaveLength(1);

            // A second mark an older write left before the reads were made primary: the cleanup removes it too.
            await harness.run(async (context: any) => await context.db.insert("shardRoutes", { createdAt: 0, key: `merged-guest:${guest}`, ownerId: "user" }));
            await deleteGuest(harness, guest);

            const { page: cleaned } = await marks();

            expect(cleaned).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });
});

describe("a guest merge against an admin cleanup of the same guest", () => {
    const start = async (harness: ReturnType<typeof lunoraTest>) =>
        await harness.run(async (context: any) => {
            await context.db.insert(
                "user",
                { _id: "user", createdAt: 0, email: "u@example.com", emailVerified: true, name: "U", updatedAt: 0 },
                { allowExplicitId: true },
            );

            const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

            return await context.runMutation(beginMergeRun, { from: "guest", generation, to: "user" });
        });
    const kinds = async (harness: ReturnType<typeof lunoraTest>): Promise<string[]> => {
        const { page } = await harness.run(
            async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary", where: { userId: "guest" } }),
        );

        return page.map((row: { kind: string }) => row.kind);
    };

    it("is refused by the cleanup once the merge has written its marker, which the merge writes before it reads for an erasing marker", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            expect(await start(harness)).toMatchObject({ stopped: false });
            expect(
                await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "guest" })),
            ).toStrictEqual({ deletionBegun: false, started: false });
            expect(await kinds(harness)).toStrictEqual(["merging"]);
        } finally {
            harness.close();
        }
    });

    it("waits, keeping its progress and markers, when it reads a cleanup marker that is not yet confirmed", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        // One fixed clock for the whole test: what the merge asks to wait for is then an exact value.
        const now = 1_800_000_000_000;

        vi.useFakeTimers({ now, toFake: ["Date"] });

        const progressRow = async () =>
            await harness.run(async (context: any) => {
                const { page } = await context.db.idempotencyClaims.findMany({ where: { key: "guest", scope: MERGE_PROGRESS_SCOPE } });

                return page.map((row: { result?: string }) => row.result);
            });

        try {
            // The cleanup's candidate marker is there first (inserted, not yet confirmed); the hand-over then marks the guest, as it does
            // between a cleanup's read and its confirmation.
            await harness.run(async (context: any) => await insertCleanupMarker(context, "guest", "run-a", now));
            await harness.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));

            const before = await progressRow();
            const begun = (await start(harness)) as { pinWritesUntil: number | null; stopped: boolean };

            expect(begun.stopped).toBe(false);
            // Waits exactly the admission window from now.
            expect(begun.pinWritesUntil).toBe(now + CLEANUP_ADMISSION_MS);

            // The progress record is unchanged, and the merge's marker stays beside the cleanup's.
            expect(before).toHaveLength(1);
            expect(await progressRow()).toStrictEqual(before);
            const markerKinds = await kinds(harness);

            expect(markerKinds.toSorted((first, second) => first.localeCompare(second))).toStrictEqual(["erasing", "merging"]);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("stops, and drops its progress, when the cleanup marker is young but confirmed", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "guest" }));

            expect(await start(harness)).toMatchObject({ stopped: true });

            const progress = await harness.run(async (context: any) => {
                const { page } = await context.db.idempotencyClaims.findMany({ where: { key: "guest", scope: MERGE_PROGRESS_SCOPE } });

                return page.length;
            });

            expect(progress).toBe(0);
        } finally {
            harness.close();
        }
    });

    it("reads an account deletion's marker, a confirmed cleanup's, and an old unconfirmed one as an erasure, and a young unconfirmed one as admitting", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "deleting" }));
            await harness.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "confirmed" }));
            await harness.run(async (context: any) => await insertCleanupMarker(context, "candidate", "run-b", Date.now()));

            const stateOf = async (userId: string, now: number) => await harness.run(async (context: any) => await erasureStateOf(context, userId, now));

            expect(await stateOf("deleting", Date.now())).toBe("erasing");
            expect(await stateOf("confirmed", Date.now())).toBe("erasing");
            expect(await stateOf("candidate", Date.now())).toBe("admitting");
            expect(await stateOf("candidate", Date.now() + CLEANUP_ADMISSION_MS + 1000)).toBe("erasing");
        } finally {
            harness.close();
        }
    });
});

describe("a merge's steps against a cleanup's marker", () => {
    const importOnce = async (harness: ReturnType<typeof lunoraTest>) =>
        await harness.run(async (context: any) => {
            const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

            await context.runMutation(recordGuestMerge, { from: "guest", to: "user" });

            return await context.runMutation(importShardRows, { from: "guest", generation, rows: [], table: "runWebhooks", to: "user" });
        });

    it("goes on, keeping its progress, past a young unconfirmed cleanup candidate", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => await insertCleanupMarker(context, "guest", "run-a", Date.now()));

            expect(await importOnce(harness)).not.toMatchObject({ erasing: true });
        } finally {
            harness.close();
        }
    });

    it("reclaims an expired unconfirmed candidate instead of stopping for it, and stops for a confirmed cleanup", async () => {
        const stale = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await stale.run(async (context: any) => await insertCleanupMarker(context, "guest", "run-dead", Date.now() - 10 * CLEANUP_ADMISSION_MS));

            expect(await importOnce(stale)).not.toMatchObject({ erasing: true });
        } finally {
            stale.close();
        }

        const confirmed = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await confirmed.run(async (context: any) => await context.runMutation(beginCleanupErasure, { runId: "run-a", userId: "guest" }));

            expect(await importOnce(confirmed)).toMatchObject({ erasing: true });
        } finally {
            confirmed.close();
        }
    });
});

describe("importShardRows for eventWebhookHosts and removals", () => {
    const run = async (approvedAt: number, revokedAt: number | undefined) => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            return await harness.run(async (context: any) => {
                if (revokedAt !== undefined) {
                    await context.db.insert("eventWebhookRevocations", { createdAt: revokedAt, host: "hooks.example.com", userId: "user" });
                }

                const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

                await context.runMutation(importShardRows, {
                    from: "guest",
                    generation,
                    rows: [{ _id: "g1", createdAt: approvedAt, host: "hooks.example.com", userId: "guest" }],
                    table: "eventWebhookHosts",
                    to: "user",
                });

                const stored = await context.db.eventWebhookHosts.findMany({ consistency: "primary", where: { userId: "user" } });

                return stored.page.length;
            });
        } finally {
            harness.close();
        }
    };

    it("skips a guest approval older than the account's removal of the host", async () => {
        expect(await run(10, 20)).toBe(0);
    });

    it("skips a guest approval made at the very time of the account's removal, which the removal holds", async () => {
        expect(await run(20, 20)).toBe(0);
    });

    it("skips a guest approval made after the account's removal of the host, which only the account's own approval restores", async () => {
        expect(await run(30, 20)).toBe(0);
    });

    it("copies a guest approval when the account never removed the host", async () => {
        expect(await run(10, undefined)).toBe(1);
    });
});

describe("importShardRows for the deletion of archived chats", () => {
    const merged = async (accountSettings?: Record<string, unknown>) => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const rowsOf: Record<string, Record<string, unknown>[]> = {
            archivedChatRetention: [
                { _id: "r-announced", noticeAt: 1, quietSince: 1, state: "announced", threadId: "t-announced", userId: "guest" },
                { _id: "r-kept", state: "kept", threadId: "t-kept", userId: "guest" },
            ],
            userSettings: [{ _id: "s-guest", deleteArchivedAfterDays: 30, deleteArchivedChangedAt: 1, setupStepsSkipped: ["first"], userId: "guest" }],
        };

        try {
            return await harness.run(async (context: any) => {
                if (accountSettings) {
                    await context.db.insert("userSettings", { ...accountSettings, userId: "user" });
                }

                const present: string[] = [];

                for (const [table, rows] of Object.entries(rowsOf)) {
                    const result = await asLeaseHolder(context, importShardRows, { rows, table });

                    present.push(...(result.present as string[]));
                }

                return {
                    present,
                    retention: await context.db.query("archivedChatRetention").collect(),
                    settings: await context.db.query("userSettings").collect(),
                };
            });
        } finally {
            harness.close();
        }
    };

    it("a guest who turned the deletion on leaves the account that never did without a window, with a settings row or none", async () => {
        const { settings: created } = await merged();
        const { settings: own } = await merged({ language: "de" });

        for (const settings of [created, own]) {
            expect(settings).toHaveLength(1);
            expect(settings[0]).toMatchObject({ setupStepsSkipped: ["first"], userId: "user" });
            expect(settings[0]).not.toHaveProperty("deleteArchivedAfterDays");
            expect(settings[0]).not.toHaveProperty("deleteArchivedChangedAt");
        }
    });

    it("leaves the account's own window as it was", async () => {
        const { settings } = await merged({ deleteArchivedAfterDays: 365, deleteArchivedChangedAt: 7 });

        expect(settings).toMatchObject([{ deleteArchivedAfterDays: 365, deleteArchivedChangedAt: 7 }]);
    });

    it("does not bring a notice the guest got, keeps the chats the guest kept, and lets the guest's shard be cleared of both", async () => {
        const { present, retention } = await merged({ deleteArchivedAfterDays: 30, deleteArchivedChangedAt: 0 });

        expect(retention).toMatchObject([{ _id: "r-kept", state: "kept", threadId: "t-kept", userId: "user" }]);
        expect(present).toStrictEqual(["r-announced", "r-kept", "s-guest"]);
    });
});

describe("importShardRows for runWebhooks", () => {
    const webhook = (fields: Record<string, unknown>) => {
        return { createdAt: 1, enabled: true, secretCiphertext: "v1:cipher", updatedAt: 1, url: "https://example.com/hook", ...fields };
    };

    const run = async (guestRows: Record<string, unknown>[], seed?: Record<string, unknown>) => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            return await harness.run(async (context: any) => {
                if (seed) {
                    await context.db.insert("runWebhooks", seed);
                }

                const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

                await context.runMutation(importShardRows, { from: "guest", generation, rows: guestRows, table: "runWebhooks", to: "user" });

                const stored = await context.db.query("runWebhooks").take(MERGE_PAGE_SIZE);

                return stored.filter((row: Record<string, unknown>) => row.userId === "user");
            });
        } finally {
            harness.close();
        }
    };

    it("copies the guest's webhook across when the new account has none", async () => {
        const rows = await run([webhook({ _id: "g1", url: "https://example.com/guest", userId: "guest" })]);

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ url: "https://example.com/guest", userId: "user" });
    });

    it("keeps the new account's own webhook and copies no second one beside it", async () => {
        const rows = await run(
            [webhook({ _id: "g1", url: "https://example.com/guest", userId: "guest" })],
            webhook({ url: "https://example.com/own", userId: "user" }),
        );

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ url: "https://example.com/own" });
    });

    it("stops the merge when another user's webhook holds the guest webhook's id", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const outcome = await harness.run(async (context: any) => {
                const held = await context.db.insert("runWebhooks", webhook({ _id: "g1", url: "https://example.com/other", userId: "stranger" }));
                const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

                try {
                    await context.runMutation(importShardRows, {
                        from: "guest",
                        generation,
                        rows: [webhook({ _id: held, url: "https://example.com/guest", userId: "guest" })],
                        table: "runWebhooks",
                        to: "user",
                    });

                    return "imported";
                } catch (error) {
                    return (error as Error).message;
                }
            });

            expect(outcome).toContain("already exists on the new account's shard as another user's row");
        } finally {
            harness.close();
        }
    });
});

const webhookRow = (fields: Record<string, unknown>) => {
    return { createdAt: 1, enabled: true, secretCiphertext: "v1:cipher", updatedAt: 1, url: "https://example.com/hook", ...fields };
};

describe("firstTableWithGuestRows on a store the new account shares", () => {
    it("counts only the guest's own rows of an owned table, on a shared store or a separate one: another user's row never holds the deletion up", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("runWebhooks", webhookRow({ userId: "user" }));
            });

            const shared = await harness.run(async (context: any) => await firstTableWithGuestRows(context, "guest", true));
            const separate = await harness.run(async (context: any) => await firstTableWithGuestRows(context, "guest", false));

            expect(shared).toBeNull();
            expect(separate).toBeNull();
        } finally {
            harness.close();
        }
    });
});

describe("clearPlanOf", () => {
    it("clears a table whole on separate stores, except a table copied for the guest alone, which it clears the guest's rows of", () => {
        expect(clearPlanOf(false, "threads", "guest", "user")).toBe("whole");
        expect(clearPlanOf(false, "runWebhooks", "guest", "user")).toBe("owned");
    });

    it("clears only the guest's rows of a user-sharded table on a store the new account shares, and none of a table with no owner", () => {
        expect(clearPlanOf(true, "threads", "guest", "user")).toBe("owned");
        expect(clearPlanOf(true, "runWebhooks", "guest", "user")).toBe("owned");
        expect(clearPlanOf(true, "notAUserShardedTable", "guest", "user")).toBe("none");
    });
});

describe("importShardRows for userSettings", () => {
    const run = async (guestRows: Record<string, unknown>[], seed?: Record<string, unknown>, crowd: Record<string, unknown>[] = []) => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            return await harness.run(async (context: any) => {
                for (const other of crowd) {
                    await context.db.insert("userSettings", other);
                }

                if (seed) {
                    await context.db.insert("userSettings", seed);
                }

                const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });

                await context.runMutation(importShardRows, { from: "guest", generation, rows: guestRows, table: "userSettings", to: "user" });

                const stored = await context.db.query("userSettings").take(MERGE_PAGE_SIZE + 50);

                return stored.filter((row: Record<string, unknown>) => row.userId === "user");
            });
        } finally {
            harness.close();
        }
    };

    it("adds a guest's skipped steps to the new account's settings and changes nothing else", async () => {
        const rows = await run([{ _id: "g1", language: "fr-FR", setupStepsSkipped: ["ssh", "agent"], userId: "guest" }], {
            language: "de-DE",
            setupStepsSkipped: ["pair", "ssh"],
            userId: "user",
        });

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ language: "de-DE", setupStepsSkipped: ["agent", "pair", "ssh"] });
    });

    it("keeps the new account's own steps when the merged list passes the cap", async () => {
        const own = ["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8"];
        const rows = await run([{ _id: "g1", setupStepsSkipped: ["g1", "g2", "g3"], userId: "guest" }], { setupStepsSkipped: own, userId: "user" });

        expect(rows[0]?.setupStepsSkipped).toEqual(own);
    });

    it("takes only the converting guest's own row from a page that holds another user's too", async () => {
        const rows = await run(
            [
                { _id: "o1", setupStepsSkipped: ["pair"], userId: "someone-else" },
                { _id: "g1", setupStepsSkipped: ["ssh"], userId: "guest" },
            ],
            { userId: "user" },
        );

        expect(rows).toHaveLength(1);
        expect(rows[0]?.setupStepsSkipped).toEqual(["ssh"]);
    });

    it("finds the new account's row among more settings rows than a merge page holds, and adds no second one", async () => {
        const others = Array.from({ length: MERGE_PAGE_SIZE + 20 }, (_, index) => {
            return { userId: `other-${index}` };
        });
        const rows = await run([{ _id: "g1", setupStepsSkipped: ["agent"], userId: "guest" }], { language: "de-DE", userId: "user" }, others);

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ language: "de-DE", setupStepsSkipped: ["agent"] });
    });

    it("never adds back at the clear a guest step the account resumed after the copy carried it, and adds one skipped since", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const steps = await harness.run(async (context: any) => {
                const own = await context.db.insert("userSettings", { setupStepsSkipped: ["pair"], userId: "user" });
                const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });
                const guestRow = { _id: "g1", setupStepsSkipped: ["ssh"], userId: "guest" };

                await context.runMutation(importShardRows, { from: "guest", generation, rows: [guestRow], table: "userSettings", to: "user" });
                // The account resumes the carried step; then the guest skips another before the clear imports its row again.
                await context.db.patch("userSettings", own, { setupStepsSkipped: ["pair"] });
                await context.runMutation(importShardRows, {
                    clearing: true,
                    from: "guest",
                    generation,
                    rows: [{ ...guestRow, setupStepsSkipped: ["ssh", "agent"] }],
                    table: "userSettings",
                    to: "user",
                });

                const stored = await context.db.get("userSettings", own);

                return stored.setupStepsSkipped;
            });

            expect(steps).toStrictEqual(["agent", "pair"]);
        } finally {
            harness.close();
        }
    });

    it("leaves the new account's settings alone when the guest skipped nothing", async () => {
        const rows = await run([{ _id: "g1", language: "fr-FR", userId: "guest" }], { language: "de-DE", userId: "user" });

        expect(rows[0]).toMatchObject({ language: "de-DE" });
        expect(rows[0]?.setupStepsSkipped).toBeUndefined();
    });
});

describe("clearing the guest's settings", () => {
    it("lists only the guest's own settings rows, so a shard that also holds the new account's keeps it", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const result = await harness.run(async (context: any) => {
                const guestId = await context.db.insert("userSettings", { setupStepsSkipped: ["ssh"], userId: "guest" });

                await context.db.insert("userSettings", { language: "de-DE", userId: "user" });

                const { rows } = await context.runQuery(listShardRowsToClear, { from: "guest", ownedBy: "guest", table: "userSettings" });

                return { guestId, ids: rows.map((row: Row) => row._id) };
            });

            expect(result.ids).toEqual([result.guestId]);
        } finally {
            harness.close();
        }
    });

    it("asks for the guest's rows alone when it clears the tables the new account keeps its own row of", async () => {
        const { call } = fakeShards({ guest: { userSettings: [{ _id: "g1", userId: "guest" }] } });
        const listClearCalls: Record<string, unknown>[] = [];

        await mergeToEnd(
            async (reference, args, shardKey) => {
                if (reference.__lunoraRef.endsWith(":listShardRowsToClear")) {
                    listClearCalls.push(args);
                }

                return await call(reference, args, shardKey);
            },
            "guest",
            "user",
        );

        expect(listClearCalls.find((args) => args.table === "userSettings")).toEqual({ from: "guest", ownedBy: "guest", table: "userSettings" });
        expect(listClearCalls.find((args) => args.table === "threads")).toEqual({ from: "guest", table: "threads" });
    });
});

/**
 * The guest's shard and the new account's as two harnesses, each running the real row procedures; the steps around
 * them (global rows, follows, the guest's deletion) are stubbed. `beforeClear` runs once, after the copy and before the
 * first clear call, on the guest's harness.
 */
describe("mergeGuestInto across two real shards", () => {
    const PROCEDURES: Record<string, { fn: unknown; kind: "mutation" | "query" }> = {
        abandonPinsLeft: { fn: abandonPinsLeft, kind: "mutation" },
        acquireMergeLease: { fn: acquireMergeLease, kind: "mutation" },
        beginMergeRun: { fn: beginMergeRun, kind: "mutation" },
        claimHeld: { fn: claimHeld, kind: "query" },
        claimKey: { fn: claimKey, kind: "mutation" },
        deleteShardRows: { fn: deleteShardRows, kind: "mutation" },
        drainTakenBackThread: { fn: drainTakenBackThread, kind: "mutation" },
        dropImportMarkersPage: { fn: dropImportMarkersPage, kind: "mutation" },
        dropRowsGoneFromGuest: { fn: dropRowsGoneFromGuest, kind: "mutation" },
        handOverOrganizationContributors: { fn: handOverOrganizationContributors, kind: "mutation" },
        importShardRows: { fn: importShardRows, kind: "mutation" },
        listRowsMissingOnGuest: { fn: listRowsMissingOnGuest, kind: "query" },
        listShardRowsPage: { fn: listShardRowsPage, kind: "query" },
        listShardRowsToClear: { fn: listShardRowsToClear, kind: "query" },
        listUnclearedImports: { fn: listUnclearedImports, kind: "query" },
        noteMergeGeneration: { fn: noteMergeGeneration, kind: "mutation" },
        releaseKey: { fn: releaseKey, kind: "mutation" },
        releaseMergeLease: { fn: releaseMergeLease, kind: "mutation" },
        resolvePinsLeft: { fn: resolvePinsLeft, kind: "mutation" },
        stopMergeKeepingGuest: { fn: stopMergeKeepingGuest, kind: "mutation" },
    };

    const thread = (title: string, userId = "guest") => {
        return { mode: "text", model: "gpt-4o", status: "active", title, updatedAt: 1, userId };
    };

    const byId = (a: { _id: unknown }, b: { _id: unknown }) => String(a._id).localeCompare(String(b._id));

    /** `sameStore`: both keys serve one store, as local routing can, so the probe finds the marker and the clear keeps the account's rows. */
    const twoShards = ({ sameStore = false }: { sameStore?: boolean } = {}) => {
        const shards = sameStore
            ? ((store) => {
                  return { guest: store, user: store };
              })(lunoraTest(schemaWithShardedTables([]) as never))
            : { guest: lunoraTest(schemaWithShardedTables([]) as never), user: lunoraTest(schemaWithShardedTables([]) as never) };
        let before: { hook: () => Promise<void>; name: string } | undefined;
        let failOnce: ((name: string, args: Record<string, unknown>) => boolean) | undefined;
        /** Each guest deletion: the table that still held a row of the guest's, or `null` when it went. */
        const guestDeletions: (string | null)[] = [];

        const call: ShardCall = async (reference, args, shardKey) => {
            const name = reference.__lunoraRef.split(":", 2)[1]!;

            if (before?.name === name) {
                const { hook } = before;

                before = undefined;
                await hook();
            }

            if (failOnce?.(name, args)) {
                failOnce = undefined;

                throw new Error("the merge job was cut off");
            }

            switch (name) {
                // The guest's user row is `.global()`, which this harness does not hold: the deletion's own shard check only.
                case "deleteMergedGuest": {
                    // An owed restore keeps the guest, as the guard in `deleteMergedGuest` does.
                    const owed = (await shards.guest.run(async (context: any) => {
                        const { page } = await context.db.pendingPinRestores.findMany({ consistency: "primary", limit: 1, where: { userId: args.userId } });

                        return page.length;
                    })) as number;

                    if (owed > 0) {
                        return { deleted: false, pinsRemain: true } as never;
                    }

                    const left = (await shards.guest.run(
                        async (context: any) => await firstTableWithGuestRows(context, args.userId as string, args.sharedStore === true),
                    )) as string | null;

                    guestDeletions.push(left);

                    return (left === null ? { deleted: true } : { deleted: false, rowsRemain: left }) as never;
                }
                case "listSharedPinRoutesForExport": {
                    return { continueCursor: null, isDone: true, page: [] } as never;
                }
                case "nextSharedPinRoute": {
                    return null as never;
                }
                case "reassignGlobalRows": {
                    return { done: true, reassigned: 0 } as never;
                }
                case "reassignProjectNoteRowsPage":
                case "reassignThreadFollowsPage": {
                    return { hasMore: false, moved: 0 } as never;
                }
                default: {
                    const procedure = PROCEDURES[name]!;
                    const harness = shards[shardKey as keyof typeof shards];

                    return (await harness.run(async (context: any) =>
                        procedure.kind === "query" ? await context.runQuery(procedure.fn, args) : await context.runMutation(procedure.fn, args),
                    )) as never;
                }
            }
        };

        /** The shard's threads, by id. */
        const threadsOn = async (shardKey: keyof typeof shards) => {
            const rows = (await shards[shardKey].run(async (context: any) => await context.db.query("threads").take(50))) as Row[];

            return rows
                .map((row) => {
                    return { _id: row._id, title: row.title, userId: row.userId };
                })
                .toSorted(byId);
        };

        return {
            call,
            close: () => {
                shards.guest.close();

                if (!sameStore) {
                    shards.user.close();
                }
            },
            guestDeletions,
            /** The lease of a delivery that died or paused lapses, as `MERGE_LEASE_MS` after its last write would. */
            lapseLease: async () => {
                await shards.user.run(async (context: any) => {
                    const lease = await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_LEASE_SCOPE).eq("key", "guest"))
                        .first();
                    const { generation } = JSON.parse(lease.result) as { generation: number };

                    await context.db.patch("idempotencyClaims", lease._id, { result: JSON.stringify({ generation, until: 0 }) });
                });
            },
            /** Runs `hook` once, just before the first call of procedure `name`. */
            onceBefore: (name: string, hook: () => Promise<void>) => {
                before = { hook, name };
            },
            onceFail: (predicate: typeof failOnce) => {
                failOnce = predicate;
            },
            shards,
            threadsOn,
        };
    };

    it("moves a row written on the guest's shard after its table was copied, instead of deleting it uncopied", async () => {
        const merge = twoShards();

        try {
            const copied = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("before")))) as string;
            let late = "";

            merge.onceBefore("listShardRowsToClear", async () => {
                late = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("written during the merge")))) as string;
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual(
                [
                    { _id: copied, title: "before", userId: "user" },
                    { _id: late, title: "written during the merge", userId: "user" },
                ].toSorted(byId),
            );
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("re-owns a moved thread and keeps its title as it was, even when the title is the guest's id", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest")))) as string;

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "guest", userId: "user" }]);
        } finally {
            merge.close();
        }
    });

    it("copies a guest's Events log across runs when it spans several pages, renumbered after the account's own, and clears it", async () => {
        const merge = twoShards();

        try {
            await merge.shards.user.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:own",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "user",
                });
                await context.db.insert("mcpEventWatermarks", { seq: 1, userId: "user" });
            });
            await merge.shards.guest.run(async (context: any) => {
                for (let seq = 1; seq <= PAGED_EVENTS; seq += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: Date.now(),
                        data: "{}",
                        eventId: `run:g${String(seq)}`,
                        name: "run.completed",
                        seq,
                        timestamp: 1,
                        userId: "guest",
                    });
                }

                await context.db.insert("mcpEventWatermarks", { seq: PAGED_EVENTS, userId: "guest" });
            });

            // A small budget, so the copy spans runs: the log is copied a page per call, not in one go.
            const { runs } = await mergeToEnd(merge.call, "guest", "user", { budget: PAGED_EVENTS_BUDGET });

            expect(stoppedMidEventsCopy(runs)).toBe(true);

            const onUser = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 1000, where: { userId: "user" } });
                const watermark = await context.db.mcpEventWatermarks.findFirst({ where: { userId: "user" } });

                return { seqs: page.map((row: { seq: number }) => row.seq).toSorted((a: number, b: number) => a - b), watermark: watermark?.seq };
            })) as { seqs: number[]; watermark: number };

            expect(onUser.seqs).toStrictEqual(Array.from({ length: PAGED_EVENTS + 1 }, (_, index) => index + 1));
            expect(onUser.watermark).toBe(PAGED_EVENTS + 1);

            const leftOnGuest = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 1000, where: { userId: "guest" } });
                const watermarks = await context.db.mcpEventWatermarks.findMany({ limit: 10, where: { userId: "guest" } });

                return page.length + watermarks.page.length;
            })) as number;

            expect(leftOnGuest).toBe(0);
        } finally {
            merge.close();
        }
    });

    it("does not copy a guest's Event again once the new account's copy of it has been pruned", async () => {
        const merge = twoShards();

        try {
            await merge.shards.guest.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:g1",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "guest",
                });
            });

            const guestRow = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;

            // The first import copies the event and writes its marker.
            const first = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestRow], table: "mcpEvents" }),
            )) as { imported: number };

            expect(first.imported).toBe(1);

            // The new account's retention prunes that copy, and the import runs again for the same row.
            await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "user" } });

                for (const row of page) {
                    await context.db.delete("mcpEvents", row._id);
                }
            });

            const again = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestRow], table: "mcpEvents" }),
            )) as { imported: number };
            const onUser = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "user" } });

                return page.length;
            })) as number;

            expect(again.imported).toBe(0);
            expect(onUser).toBe(0);
        } finally {
            merge.close();
        }
    });

    it("keeps a copied Event when its guest row is gone, since only a deleted thread takes its Events back", async () => {
        const merge = twoShards();

        try {
            await merge.shards.guest.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:g2",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "guest",
                });
            });

            const guestRow = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;

            await merge.shards.user.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestRow], table: "mcpEvents" }));

            // The guest's row is gone before the clear reads it: the reconcile leaves the copy, which keeps its own retention window.
            const reconciled = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, dropRowsGoneFromGuest, { ids: [guestRow._id], table: "mcpEvents" }),
            )) as { dropped: number };
            const onUser = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "user" } });

                return page.length;
            })) as number;

            expect(reconciled.dropped).toBe(0);
            expect(onUser).toBe(1);
        } finally {
            merge.close();
        }
    });

    it("does not copy a guest's Event whose thread the new account does not hold", async () => {
        const merge = twoShards();

        try {
            // The guest deleted this thread before its copy, so the new account never receives the thread.
            await merge.shards.guest.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: JSON.stringify({ threadId: "thread-gone" }),
                    eventId: "run:orphan",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "guest",
                });
            });

            const guestRow = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;

            const imported = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestRow], table: "mcpEvents" }),
            )) as { imported: number };
            const onUser = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "user" } });

                return page.length;
            })) as number;

            expect(imported.imported).toBe(0);
            expect(onUser).toBe(0);
        } finally {
            merge.close();
        }
    });

    it("takes a thread's copied Events back with the thread copy", async () => {
        const merge = twoShards();

        try {
            const threadId = (await merge.shards.guest.run(
                async (context: any) => await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "T", userId: "guest" }),
            )) as string;

            await merge.shards.guest.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: JSON.stringify({ threadId }),
                    eventId: "run:in-thread",
                    name: "run.completed",
                    seq: 1,
                    threadId,
                    timestamp: 1,
                    userId: "guest",
                });
            });

            const guestThread = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.threads.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;
            const guestEvent = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;

            await merge.shards.user.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestThread], table: "threads" }));
            await merge.shards.user.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestEvent], table: "mcpEvents" }));

            // The guest deletes the thread after the copy: its copy is taken back, and the Events copied with it go too.
            await merge.shards.guest.run(async (context: any) => {
                await context.db.delete("threads", threadId);
            });

            const reconciled = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, dropRowsGoneFromGuest, { ids: [threadId], table: "threads" }),
            )) as { dropped: number };
            const onUser = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "user" } });

                return page.length;
            })) as number;

            expect(reconciled.dropped).toBe(1);
            expect(onUser).toBe(0);
        } finally {
            merge.close();
        }
    });

    it("takes a large thread's copied Events back one batch per call, keeping the thread copy until none are left", async () => {
        const merge = twoShards();

        try {
            const threadId = (await merge.shards.guest.run(
                async (context: any) => await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "T", userId: "guest" }),
            )) as string;

            await merge.shards.guest.run(async (context: any) => {
                for (let index = 0; index < 205; index += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: Date.now(),
                        data: JSON.stringify({ threadId }),
                        eventId: `run:big-${String(index)}`,
                        name: "run.completed",
                        seq: index + 1,
                        threadId,
                        timestamp: 1,
                        userId: "guest",
                    });
                }
            });

            const guestThread = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.threads.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;
            const guestEvents = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 300, where: { userId: "guest" } });

                return page;
            })) as Row[];

            await merge.shards.user.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestThread], table: "threads" }));
            await merge.shards.user.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: guestEvents, table: "mcpEvents" }));
            await merge.shards.guest.run(async (context: any) => {
                await context.db.delete("threads", threadId);
            });

            // One leased call takes one batch (200): the thread copy stays, with its marker, while Events remain.
            const first = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, dropRowsGoneFromGuest, { ids: [threadId], table: "threads" }),
            )) as { dropped: number };
            const midway = (await merge.shards.user.run(async (context: any) => {
                const copy = await context.db.threads.findFirst({ consistency: "primary", where: { _id: threadId } });
                const { page } = await context.db.mcpEvents.findMany({ limit: 300, where: { userId: "user" } });

                return { events: page.length, thread: copy !== null };
            })) as { events: number; thread: boolean };

            expect(first.dropped).toBe(0);
            expect(midway.thread).toBe(true);
            expect(midway.events).toBe(5);

            // The merge has finished by now, so the rest is taken back without a lease: the drain runs until the thread copy is gone.
            for (let pass = 0; pass < 3; pass += 1) {
                await merge.shards.user.run(async (context: any) => await context.runMutation(drainTakenBackThread, { from: "guest", threadId, to: "user" }));
            }

            const state = (await merge.shards.user.run(async (context: any) => {
                const copy = await context.db.threads.findFirst({ consistency: "primary", where: { _id: threadId } });
                const { page } = await context.db.mcpEvents.findMany({ limit: 300, where: { userId: "user" } });

                return { events: page.length, thread: copy !== null };
            })) as { events: number; thread: boolean };

            expect(state.thread).toBe(false);
            expect(state.events).toBe(0);
        } finally {
            merge.close();
        }
    });

    it("never takes back the account's own Event that shares a guest event's id", async () => {
        const merge = twoShards();

        try {
            await merge.shards.user.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:shared",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "user",
                });
            });
            await merge.shards.guest.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:shared",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "guest",
                });
            });

            const guestRow = (await merge.shards.guest.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "guest" } });

                return page[0];
            })) as Row;

            // The account already holds this id, so the import copies nothing, and the reconcile must not reach its own event.
            const imported = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [guestRow], table: "mcpEvents" }),
            )) as { imported: number };
            const reconciled = (await merge.shards.user.run(
                async (context: any) => await asLeaseHolder(context, dropRowsGoneFromGuest, { ids: [guestRow._id], table: "mcpEvents" }),
            )) as { dropped: number };
            const onUser = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, where: { userId: "user" } });

                return page.map((row: { eventId: string }) => row.eventId);
            })) as string[];

            expect(imported.imported).toBe(0);
            expect(reconciled.dropped).toBe(0);
            expect(onUser).toStrictEqual(["run:shared"]);
        } finally {
            merge.close();
        }
    });

    it("finishes the merge when another user's Events sit on the guest's own store, and moves only the guest's", async () => {
        const merge = twoShards();

        try {
            await merge.shards.guest.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:mine",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "guest",
                });
                await context.db.insert("mcpEvents", {
                    createdAt: Date.now(),
                    data: "{}",
                    eventId: "run:theirs",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "stranger",
                });
            });

            await mergeToEnd(merge.call, "guest", "user");

            // The copy moved the guest's event to the new account's store; the stranger's stayed on the guest's own, untouched.
            const eventIdsOn = async (store: "guest" | "user", userId: string) =>
                (await merge.shards[store].run(async (context: any) => {
                    const { page } = await context.db.mcpEvents.findMany({ limit: 100, where: { userId } });

                    return page.map((row: { eventId: string }) => row.eventId);
                })) as string[];

            expect(await eventIdsOn("user", "user")).toStrictEqual(["run:mine"]);
            expect(await eventIdsOn("guest", "stranger")).toStrictEqual(["run:theirs"]);
        } finally {
            merge.close();
        }
    });

    it("copies a guest's large Events one page at a time, each within the byte budget, and loses none", async () => {
        const merge = twoShards();

        try {
            // Each payload is about 300 KB, so a page holds one event: the byte cut must hand the rest on, in order.
            const payload = "x".repeat(300 * 1024);

            await merge.shards.guest.run(async (context: any) => {
                for (let seq = 1; seq <= 3; seq += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: Date.now(),
                        data: payload,
                        eventId: `run:big${String(seq)}`,
                        name: "run.completed",
                        seq,
                        timestamp: 1,
                        userId: "guest",
                    });
                }

                await context.db.insert("mcpEventWatermarks", { seq: 3, userId: "guest" });
            });

            await mergeToEnd(merge.call, "guest", "user");

            const eventIds = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 10, orderBy: [{ seq: "asc" }], where: { userId: "user" } });

                return page.map((row: { eventId: string }) => row.eventId);
            })) as string[];

            expect(eventIds).toStrictEqual(["run:big1", "run:big2", "run:big3"]);
        } finally {
            merge.close();
        }
    });

    it("copies a guest's Events in sequence order across pages, though they were stored out of sequence", async () => {
        const merge = twoShards();

        try {
            // Inserted from the highest seq down, so creation order is the reverse of sequence order.
            await merge.shards.guest.run(async (context: any) => {
                for (let seq = PAGED_EVENTS; seq >= 1; seq -= 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: Date.now(),
                        data: "{}",
                        eventId: `run:g${String(seq)}`,
                        name: "run.completed",
                        seq,
                        timestamp: 1,
                        userId: "guest",
                    });
                }

                await context.db.insert("mcpEventWatermarks", { seq: PAGED_EVENTS, userId: "guest" });
            });

            const { runs } = await mergeToEnd(merge.call, "guest", "user", { budget: PAGED_EVENTS_BUDGET });

            expect(stoppedMidEventsCopy(runs)).toBe(true);

            const eventIds = (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.mcpEvents.findMany({ limit: 1000, orderBy: [{ seq: "asc" }], where: { userId: "user" } });

                return page.map((row: { eventId: string }) => row.eventId);
            })) as string[];

            // The copies take the next numbers in the guest's own sequence order, so their ids read in order.
            expect(eventIds).toStrictEqual(Array.from({ length: PAGED_EVENTS }, (_, index) => `run:g${String(index + 1)}`));
        } finally {
            merge.close();
        }
    });

    it("brings a row edited on the guest's shard after its copy over with the edit", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("first title")))) as string;

            merge.onceBefore("listShardRowsToClear", async () => {
                await merge.shards.guest.run(async (context: any) => await context.db.patch("threads", id, { title: "edited during the merge", updatedAt: 2 }));
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "edited during the merge", userId: "user" }]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("ends the guest's merging marker only after its deletion has returned, so a writer that sees no marker finds the guest's row gone", async () => {
        const merge = twoShards();

        // The guest's merging marker, read on the guest's shard. A writer refuses while it is live, and once it is gone the guest's row is too.
        const mergingMarkerLive = async () =>
            (await merge.shards.user.run(async (context: any) => {
                const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId: "guest" } });

                return page.some((row: { kind: string }) => row.kind === "merging");
            })) as boolean;

        try {
            // A thread on the guest's shard, so the merge has rows to move and reaches the guest's own deletion.
            await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("the guest's")));

            const markerAtDeletion: boolean[] = [];
            const deletedBeforeMarkersDrop: boolean[] = [];
            let deleted = false;

            const call: ShardCall = async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;

                if (name === "deleteMergedGuest") {
                    markerAtDeletion.push(await mergingMarkerLive());

                    const result = (await merge.call(reference, args, shardKey)) as { deleted: boolean };

                    deleted ||= result.deleted;

                    return result as never;
                }

                if (name === "dropImportMarkersPage") {
                    deletedBeforeMarkersDrop.push(deleted);
                }

                return (await merge.call(reference, args, shardKey)) as never;
            };

            await mergeToEnd(call, "guest", "user");

            expect(markerAtDeletion.length).toBeGreaterThan(0);
            expect(markerAtDeletion.every(Boolean)).toBe(true);
            expect(deletedBeforeMarkersDrop).toStrictEqual([true]);
        } finally {
            merge.close();
        }
    });

    it("keeps the guest while an owed pin restore still names it, and deletes the guest once that restore has settled", async () => {
        const merge = twoShards();

        try {
            const threadId = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("the guest's")))) as string;
            const firstAnswers: unknown[] = [];
            let deleteCalls = 0;
            const call: ShardCall = async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;

                if (name === "deleteMergedGuest") {
                    deleteCalls += 1;

                    // The first attempt finds a restore still owed to the guest, written after the global step re-pointed the rest.
                    if (deleteCalls === 1) {
                        await merge.shards.guest.run(
                            async (context: any) =>
                                await context.db.insert("pendingPinRestores", {
                                    dispatchedAt: 1,
                                    ownerId: "user",
                                    routeCreatedAt: 1,
                                    threadId,
                                    until: 1,
                                    userId: "guest",
                                }),
                        );
                    } else if (deleteCalls === 2) {
                        // The restore has settled by the next attempt: its row is gone.
                        await merge.shards.guest.run(async (context: any) => {
                            const { page } = await context.db.pendingPinRestores.findMany({ where: { userId: "guest" } });

                            for (const row of page) {
                                await context.db.delete("pendingPinRestores", row._id);
                            }
                        });
                    }

                    const result: unknown = await merge.call(reference, args, shardKey);

                    if (deleteCalls === 1) {
                        firstAnswers.push(result);
                    }

                    return result as never;
                }

                return (await merge.call(reference, args, shardKey)) as never;
            };

            await mergeToEnd(call, "guest", "user");

            expect(firstAnswers).toStrictEqual([{ deleted: false, pinsRemain: true }]);
            expect(deleteCalls).toBeGreaterThanOrEqual(2);
            expect(merge.guestDeletions.at(-1)).toBeNull();
        } finally {
            merge.close();
        }
    });

    it("takes back the copy of a row the guest deletes right after the reconcile found it still on the guest's shard", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("deleted late")))) as string;
            let clearReads = 0;
            let deletedAfterCheck = false;
            const call: ShardCall = async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;

                // The clear's first read of threads misses the row: the reconcile then finds it still on the guest's shard.
                if (name === "listShardRowsToClear" && args.table === "threads") {
                    clearReads += 1;

                    if (clearReads === 1) {
                        return { digests: [], rows: [] } as never;
                    }
                }

                const result: unknown = await merge.call(reference, args, shardKey);

                if (name === "listRowsMissingOnGuest" && args.table === "threads" && !deletedAfterCheck) {
                    expect(result).toStrictEqual([]);
                    deletedAfterCheck = true;
                    await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", id));
                }

                return result as never;
            };

            await mergeToEnd(call, "guest", "user");

            expect(deletedAfterCheck).toBe(true);
            expect(await merge.threadsOn("user")).toStrictEqual([]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("moves past a row the new account holds other content under, then stops for good keeping the guest and that row", async () => {
        const merge = twoShards();

        try {
            // First in the table, so every read of its head meets it.
            const keptId = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("the guest's")))) as string;
            const moved: string[] = [];

            for (const title of ["one", "two", "three"]) {
                moved.push((await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread(title)))) as string);
            }

            // Content under the same id with no import marker (a copy by the merge code before markers): never overwritten.
            await merge.shards.user.run(
                async (context: any) => await context.db.insert("threads", { _id: keptId, ...thread("the account's", "user") }, { allowExplicitId: true }),
            );

            // It ends, never throwing at each clear of that table until the run cap; the later tables are cleared too.
            const { runs } = await mergeToEnd(merge.call, "guest", "user");

            expect(runs.at(-1)).toMatchObject({ guestKept: true });
            // The clear went on past the kept row's table, and the merge stopped for good there (its last run may be a later phase).
            expect(runs.some((run) => run.phase === "clear" && shardLocalTables().indexOf(run.table) > shardLocalTables().indexOf("threads"))).toBe(true);
            expect(runs.length).toBeLessThan(shardLocalTables().length);
            expect(await merge.threadsOn("user")).toStrictEqual(
                [
                    { _id: keptId, title: "the account's", userId: "user" },
                    ...moved.map((id, index) => {
                        return { _id: id, title: ["one", "two", "three"][index], userId: "user" };
                    }),
                ].toSorted(byId),
            );
            expect(await merge.threadsOn("guest")).toStrictEqual([{ _id: keptId, title: "the guest's", userId: "guest" }]);
            // The guest is kept with its row, and its stop record refuses a later delivery.
            expect(merge.guestDeletions).toStrictEqual([]);
            expect(await claimKeysOf(merge.shards.user, MERGE_STOPPED_SCOPE)).toStrictEqual(["guest"]);
            expect(await progressRecordOf(merge.shards.user, "guest")).toBeNull();
            await expect(mergeGuestInto(merge.call, REFERENCES, "guest", "user")).resolves.toMatchObject({ next: null, stopped: true });
        } finally {
            merge.close();
        }
    });

    // The suggestion request's claim stays on the guest's shard (`idempotencyClaims` is not moved): a chat copied while one is in flight
    // carries its lease on the row, so the new shard's lock and deletes refuse until it lapses, as the row lease did before the claim.
    describe("a suggestion request in flight on a guest's chat", () => {
        // A claim's life is compared with the clock: a fixed one, and only `Date`, as the harness needs real timers.
        beforeEach(() => {
            vi.useFakeTimers({ now: 1_900_000_000_000, toFake: ["Date"] });
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        const takeClaim = async (merge: ReturnType<typeof twoShards>, id: string, live = true) =>
            await merge.shards.guest.run(async (context: any) => {
                const claimedAt = Date.now();

                await context.db.insert("idempotencyClaims", {
                    claimedAt,
                    expiresAt: live ? claimedAt + 120_000 : claimedAt - 1,
                    key: id,
                    result: "reply-1",
                    scope: "followup-dispatch",
                });
            });
        const inFlightOn = async (merge: ReturnType<typeof twoShards>, id: string) =>
            await merge.shards.user.run(async (context: any) => await followupDispatchInFlight(context, id));

        it("holds the copy's lock and deletes back on the new shard, and the merge still ends", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("in flight")))) as string;

                await takeClaim(merge, id);

                const { runs } = await mergeToEnd(merge.call, "guest", "user");

                expect(runs.at(-1)).not.toMatchObject({ guestKept: true });
                expect(await inFlightOn(merge, id)).toBe(true);
                await expect(merge.shards.user.run(async (context: any) => await context.db.get("threads", id))).resolves.toMatchObject({
                    followupDispatch: { requestId: "reply-1" },
                });
            } finally {
                merge.close();
            }
        });

        it("carries the lease of a request begun after the chat was copied, when the clear imports it again", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("begun later")))) as string;
                const row = (await merge.shards.guest.run(async (context: any) => await context.db.get("threads", id))) as Row;
                const importRow = async (fields: Record<string, unknown>) =>
                    await merge.shards.user.run(
                        async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [{ ...row, ...fields }], table: "threads" }),
                    );

                await importRow({});
                expect(await inFlightOn(merge, id)).toBe(false);

                await importRow({ followupDispatch: { claimedAt: Date.now(), expiresAt: Date.now() + 120_000, requestId: "reply-1" } });

                expect(await inFlightOn(merge, id)).toBe(true);
            } finally {
                merge.close();
            }
        });

        it("lists the lease with the chat to clear, and leaves its digest as it was", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("clearing")))) as string;
                const listClear = async () =>
                    (await merge.shards.guest.run(
                        async (context: any) => await context.runQuery(listShardRowsToClear, { from: "guest", table: "threads" }),
                    )) as { digests: string[]; rows: Row[] };
                const before = await listClear();

                await takeClaim(merge, id);

                const after = await listClear();

                expect(before.rows[0]).not.toHaveProperty("followupDispatch");
                expect(after.rows[0]).toMatchObject({ followupDispatch: { requestId: "reply-1" } });
                expect(after.digests).toStrictEqual(before.digests);
            } finally {
                merge.close();
            }
        });

        it("finds a chat's lease behind more claims of other chats than one purge batch", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("crowded")))) as string;

                await merge.shards.guest.run(async (context: any) => {
                    // "!" sorts before every id, so these come first in `(scope, key)` order.
                    for (let index = 0; index <= CLAIM_PURGE_BATCH; index += 1) {
                        await context.db.insert("idempotencyClaims", {
                            claimedAt: 0,
                            expiresAt: 1,
                            key: `!${String(index).padStart(4, "0")}`,
                            scope: "followup-dispatch",
                        });
                    }
                });
                await takeClaim(merge, id);

                const { rows } = (await merge.shards.guest.run(
                    async (context: any) => await context.runQuery(listShardRowsToClear, { from: "guest", table: "threads" }),
                )) as { rows: Row[] };

                expect(rows[0]).toMatchObject({ followupDispatch: { requestId: "reply-1" } });
            } finally {
                merge.close();
            }
        });

        it("sends no lease for a request that has ended or lapsed", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("lapsed")))) as string;

                await takeClaim(merge, id, false);
                await mergeToEnd(merge.call, "guest", "user");

                expect(await inFlightOn(merge, id)).toBe(false);
                await expect(merge.shards.user.run(async (context: any) => await context.db.get("threads", id))).resolves.not.toHaveProperty(
                    "followupDispatch",
                );
            } finally {
                merge.close();
            }
        });

        it("a lease on the guest's own row, written by an older version, is no edit: the import marker still matches the copy", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("older version")))) as string;

                await merge.shards.guest.run(
                    async (context: any) => await context.db.patch("threads", id, { followupDispatch: { claimedAt: 0, expiresAt: 0 } }),
                );

                const { runs } = await mergeToEnd(merge.call, "guest", "user");

                expect(runs.at(-1)).not.toMatchObject({ guestKept: true });
                expect(await merge.threadsOn("guest")).toStrictEqual([]);
            } finally {
                merge.close();
            }
        });
    });

    describe("a thread's user-turn count, which the messages triggers keep on each shard", () => {
        const userTurn = (threadId: string, order: number) => {
            return {
                message: { content: `turn ${String(order)}`, role: "user" },
                order,
                status: "success",
                stepOrder: 0,
                text: `turn ${String(order)}`,
                threadId,
                tool: false,
                userId: "guest",
            };
        };

        const guestThreadWithTurns = async (merge: ReturnType<typeof twoShards>, turns: number): Promise<string> =>
            (await merge.shards.guest.run(async (context: any) => {
                const id = (await context.db.insert("threads", thread("five turns"))) as string;

                for (let order = 0; order < turns; order += 1) {
                    await context.db.insert("messages", userTurn(id, order));
                }

                return id;
            })) as string;

        const threadOn = async (merge: ReturnType<typeof twoShards>, id: string) =>
            (await merge.shards.user.run(async (context: any) => await context.db.get("threads", id))) as Row | null;

        it("keeps a converted guest's thread at its user-turn count, so it stays in palette search", async () => {
            const merge = twoShards();

            try {
                const id = await guestThreadWithTurns(merge, 5);

                const onGuest = (await merge.shards.guest.run(async (context: any) => await context.db.get("threads", id))) as Row | null;

                expect(onGuest?.userTurnCount).toBe(5);

                await mergeToEnd(merge.call, "guest", "user");

                const moved = await threadOn(merge, id);

                expect(moved?.userTurnCount).toBe(5);
                expect(hasEnoughTurns(moved?.userTurnCount as number)).toBe(true);
            } finally {
                merge.close();
            }
        });

        it("brings over a guest edit to a thread made after its copy, when a later user turn of it is imported too", async () => {
            const merge = twoShards();

            try {
                const id = await guestThreadWithTurns(merge, 5);

                merge.onceBefore("listShardRowsToClear", async () => {
                    await merge.shards.guest.run(async (context: any) => {
                        await context.db.insert("messages", userTurn(id, 5));
                        await context.db.patch("threads", id, { title: "renamed during the merge", updatedAt: 2 });
                    });
                });

                await mergeToEnd(merge.call, "guest", "user");

                const moved = await threadOn(merge, id);

                expect(moved?.title).toBe("renamed during the merge");
                expect(moved?.userTurnCount).toBe(6);
            } finally {
                merge.close();
            }
        });
    });

    it("brings over a guest edit to a chat made after its copy, though the import of its pull request link stamped the copy", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => {
                const threadId = (await context.db.insert("threads", thread("linked"))) as string;

                await context.db.insert("pullRequestThreads", {
                    createdAt: 1,
                    kind: "linked",
                    number: 7,
                    repository: "acme/app",
                    threadId,
                    title: "Fix",
                    url: "https://github.com/acme/app/pull/7",
                    userId: "guest",
                });

                return threadId;
            })) as string;

            merge.onceBefore("listShardRowsToClear", async () => {
                await merge.shards.guest.run(
                    async (context: any) => await context.db.patch("threads", id, { title: "renamed during the merge", updatedAt: 2 }),
                );
            });

            await mergeToEnd(merge.call, "guest", "user");

            const moved = (await merge.shards.user.run(async (context: any) => await context.db.get("threads", id))) as Row | null;

            expect(moved?.title).toBe("renamed during the merge");
        } finally {
            merge.close();
        }
    });

    it("keeps a row edited between the clear's import and its delete, and moves it with the edit", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("first title")))) as string;

            merge.onceBefore("deleteShardRows", async () => {
                await merge.shards.guest.run(
                    async (context: any) => await context.db.patch("threads", id, { title: "edited at the last moment", updatedAt: 2 }),
                );
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "edited at the last moment", userId: "user" }]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("loses nothing when a clear is cut off halfway and the job runs again", async () => {
        const merge = twoShards();

        try {
            const ids = (await merge.shards.guest.run(
                async (context: any) => [await context.db.insert("threads", thread("one")), await context.db.insert("threads", thread("two"))] as string[],
            )) as string[];

            // The re-import of the clear landed; the job dies before the guest's rows are deleted.
            merge.onceFail((name, args) => name === "deleteShardRows" && args.table === "threads");

            await expect(mergeToEnd(merge.call, "guest", "user")).rejects.toThrow("cut off");
            await merge.lapseLease();

            // Written before the redelivery, and an edit to a row already copied.
            const late = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("three")))) as string;

            await merge.shards.guest.run(async (context: any) => await context.db.patch("threads", ids[0], { title: "one, edited", updatedAt: 2 }));

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual(
                [
                    { _id: ids[0], title: "one, edited", userId: "user" },
                    { _id: ids[1], title: "two", userId: "user" },
                    { _id: late, title: "three", userId: "user" },
                ].toSorted(byId),
            );
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    /** A document (a table without `updatedAt`) in a thread, on the guest's shard; its id. */
    const guestDocument = async (merge: ReturnType<typeof twoShards>, contentJson?: unknown) =>
        (await merge.shards.guest.run(async (context: any) => {
            const threadId = await context.db.insert("threads", thread("with a document"));

            return await context.db.insert("documents", {
                kind: "text",
                threadId,
                title: "guest draft",
                userId: "guest",
                version: 1,
                ...(contentJson !== undefined && { contentJson }),
            });
        })) as string;

    const documentOn = async (merge: ReturnType<typeof twoShards>, shardKey: "guest" | "user", id: string) =>
        (await merge.shards[shardKey].run(async (context: any) => await context.db.get("documents", id))) as Record<string, unknown> | null;

    it("keeps the new account's edit to a row without updatedAt through a redelivered merge and its clear, and drops its markers", async () => {
        const merge = twoShards();

        try {
            const id = await guestDocument(merge);

            // The clear's re-import landed; the job dies before the guest's rows are deleted.
            merge.onceFail((name, args) => name === "deleteShardRows" && args.table === "documents");
            await expect(mergeToEnd(merge.call, "guest", "user")).rejects.toThrow("cut off");
            await merge.lapseLease();

            await merge.shards.user.run(async (context: any) => await context.db.patch("documents", id, { title: "renamed by the account" }));

            // The redelivery copies everything again, then clears.
            await mergeToEnd(merge.call, "guest", "user");

            expect(await documentOn(merge, "user", id)).toMatchObject({ title: "renamed by the account", userId: "user" });
            expect(await documentOn(merge, "guest", id)).toBeNull();

            const markers = await merge.shards.user.run(
                async (context: any) =>
                    await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", "guest-merge-row"))
                        .take(10),
            );

            expect(markers).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("does not bring back a moved row the new account deleted before the clear", async () => {
        const merge = twoShards();

        try {
            const id = await guestDocument(merge);

            merge.onceBefore("listShardRowsToClear", async () => {
                await merge.shards.user.run(async (context: any) => await context.db.delete("documents", id));
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await documentOn(merge, "user", id)).toBeNull();
            expect(await documentOn(merge, "guest", id)).toBeNull();
        } finally {
            merge.close();
        }
    });

    it("never brings over a row the guest wrote after the copy and deleted between the clear's read and its import", async () => {
        const merge = twoShards();

        try {
            const copied = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("before")))) as string;
            let late = "";

            merge.onceBefore("listShardRowsToClear", async () => {
                late = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("written, then deleted")))) as string;
                // The clear reads it; the guest deletes it before the read page is imported on the new shard.
                merge.onceBefore("importShardRows", async () => {
                    await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", late));
                });
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(late).not.toBe("");
            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: copied, title: "before", userId: "user" }]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("never brings over a row the guest deleted between the copy and the clear's read", async () => {
        const merge = twoShards();

        try {
            const kept = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("kept")))) as string;
            const deleted = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("deleted")))) as string;

            // Copied already: the guest deletes it before the clear reads the table, so the clear never sees it.
            merge.onceBefore("listShardRowsToClear", async () => {
                await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", deleted));
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: kept, title: "kept", userId: "user" }]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("keeps the account's edit of a copied row the guest deleted before the clear's read", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

            merge.onceBefore("listShardRowsToClear", async () => {
                await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", id));
                await merge.shards.user.run(async (context: any) => await context.db.patch("threads", id, { title: "the account's title", updatedAt: 2 }));
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "the account's title", userId: "user" }]);
        } finally {
            merge.close();
        }
    });

    it("never brings over a row the guest deleted after the clear kept it for a change, before the clear read it again", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("first")))) as string;

            // Changed between the clear's read and its delete: kept on the guest's shard for the next read, then deleted before it.
            merge.onceBefore("deleteShardRows", async () => {
                await merge.shards.guest.run(async (context: any) => await context.db.patch("threads", id, { title: "second", updatedAt: 2 }));
                merge.onceBefore("listShardRowsToClear", async () => {
                    await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", id));
                });
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("keeps the account's edit of a moved row the guest deleted between the clear's import and its delete", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

            merge.onceBefore("deleteShardRows", async () => {
                await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", id));
                await merge.shards.user.run(async (context: any) => await context.db.patch("threads", id, { title: "the account's title", updatedAt: 2 }));
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "the account's title", userId: "user" }]);
        } finally {
            merge.close();
        }
    });

    it("keeps a row whose binary changed between the clear's import and its delete, and moves it with its bigint and new bytes", async () => {
        const merge = twoShards();

        try {
            const id = await guestDocument(merge, { blob: new Uint8Array([1, 2, 3]).buffer, count: 5n });

            merge.onceBefore("deleteShardRows", async () => {
                await merge.shards.guest.run(
                    async (context: any) => await context.db.patch("documents", id, { contentJson: { blob: new Uint8Array([9, 9, 9]).buffer, count: 5n } }),
                );
            });

            await mergeToEnd(merge.call, "guest", "user");

            const moved = (await documentOn(merge, "user", id))!.contentJson as { blob: ArrayBuffer; count: bigint };

            expect([...new Uint8Array(moved.blob)]).toStrictEqual([9, 9, 9]);
            expect(moved.count).toBe(5n);
            expect(await documentOn(merge, "guest", id)).toBeNull();
        } finally {
            merge.close();
        }
    });

    it("stops an older delivery that read a row before another finished the merge, and never brings back a row the account deleted since", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;
            let finished = false;

            // The older delivery has read the threads page; before its import lands, a later delivery runs the whole merge
            // and drops the markers, and the account deletes the moved row.
            merge.onceBefore("importShardRows", async () => {
                // It has paused past its lease, so the later delivery takes the merge over.
                await merge.lapseLease();
                await mergeToEnd(merge.call, "guest", "user");
                await merge.shards.user.run(async (context: any) => await context.db.delete("threads", id));
                finished = true;
            });

            // The older delivery's own chain of runs ends at the fence instead of importing what it read.
            await mergeToEnd(merge.call, "guest", "user");

            expect(finished).toBe(true);
            expect(await merge.threadsOn("user")).toStrictEqual([]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);

            const fence = await merge.shards.user.run(
                async (context: any) =>
                    await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_FENCE_SCOPE).eq("key", "guest"))
                        .first(),
            );

            expect(fence).toMatchObject({ userId: "user" });
        } finally {
            merge.close();
        }
    });

    it("stops a delivery paused past its lease once a later one took the merge over, so its stale copy never replaces the later edit", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("first title")))) as string;
            let newer: MergeProgress | null = null;

            // The first delivery has read the row and pauses past its lease. The guest edits the row, and a redelivery takes
            // the lease over and runs on from the first delivery's saved progress: it imports the edit; its chain has more runs to go.
            merge.onceBefore("importShardRows", async () => {
                await merge.lapseLease();
                await merge.shards.guest.run(async (context: any) => await context.db.patch("threads", id, { title: "edited during the merge", updatedAt: 2 }));
                // The progress the first delivery saved is ahead of the `resume` given here, so the redelivery goes on from the record
                // (`acquireMergeLease`). It gets a whole run's budget, so it imports the edit within this call.
                ({ next: newer } = await mergeGuestInto(merge.call, REFERENCES, "guest", "user", {
                    budget: MERGE_CALLS_PER_RUN,
                    resume: { cursor: null, moved: 0, phase: "clear", run: 1, table: "threads" },
                }));
            });

            // The first delivery resumes with the old title in hand: its import is refused and its chain ends.
            await mergeToEnd(merge.call, "guest", "user");

            expect(newer).not.toBeNull();
            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "edited during the merge", userId: "user" }]);

            // The later delivery's chain carries the merge to its end.
            let resume: MergeProgress | null = newer;

            while (resume !== null) {
                ({ next: resume } = await mergeGuestInto(merge.call, REFERENCES, "guest", "user", { resume }));
            }

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "edited during the merge", userId: "user" }]);
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
        } finally {
            merge.close();
        }
    });

    it("moves a row written to an already cleared table before the guest's deletion, and deletes the guest only once its shard is empty", async () => {
        const merge = twoShards();

        try {
            const copied = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("before")))) as string;
            let late = "";

            merge.onceBefore("deleteMergedGuest", async () => {
                late = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("written after the clear")))) as string;
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual(
                [
                    { _id: copied, title: "before", userId: "user" },
                    { _id: late, title: "written after the clear", userId: "user" },
                ].toSorted(byId),
            );
            expect(await merge.threadsOn("guest")).toStrictEqual([]);
            expect(merge.guestDeletions).toStrictEqual(["threads", null]);
        } finally {
            merge.close();
        }
    });

    it("keeps the new account's own later edit to a moved row over the guest's older one", async () => {
        const merge = twoShards();

        try {
            const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

            merge.onceBefore("listShardRowsToClear", async () => {
                await merge.shards.user.run(async (context: any) => await context.db.patch("threads", id, { title: "renamed by the account", updatedAt: 5 }));
            });

            await mergeToEnd(merge.call, "guest", "user");

            expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "renamed by the account", userId: "user" }]);
        } finally {
            merge.close();
        }
    });

    describe("a guest erasure that begins during a run", () => {
        /** The merge's caller, with the guest's erasure marked just before its `nth` import of rows on the new account's shard. */
        const erasingBeforeImport = (merge: ReturnType<typeof twoShards>, nth: number): ShardCall => {
            let imports = 0;

            return async (reference, args, shardKey) => {
                if (reference.__lunoraRef.endsWith(":importShardRows")) {
                    imports += 1;

                    if (imports === nth) {
                        await merge.shards.user.run(
                            async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "guest" }),
                        );
                    }
                }

                return await merge.call(reference, args, shardKey);
            };
        };

        /** Every run, chained as the queue would, to the one that ends the merge: what that run says. */
        const lastRun = async (call: ShardCall) => {
            let resume: MergeProgress | undefined;

            for (;;) {
                const result = await mergeGuestInto(call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume });

                if (result.next === null) {
                    return result;
                }

                resume = result.next;
            }
        };

        it("stops the clear's import, keeps the guest and its rows on its shard, and leaves the copy written before it to the new account", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

                // The copy's import ran before the erasure began; the clear's import is the first to see it.
                const result = await lastRun(erasingBeforeImport(merge, 2));

                expect(result).toStrictEqual({ moved: 1, next: null, stopped: true });
                // Nothing of the guest's is deleted by the merge: its erasure takes what is on its shard.
                expect(await merge.threadsOn("guest")).toStrictEqual([{ _id: id, title: "guest title", userId: "guest" }]);
                expect(merge.guestDeletions).toStrictEqual([]);
                // Written before the erasure began: the new account's now, its own erasure's to take.
                expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "guest title", userId: "user" }]);
                // The clear never recorded the page, the merge's markers ended, and the sweep has nothing to restart.
                expect(await claimKeysOf(merge.shards.user, MERGE_CLEARED_SCOPE)).toStrictEqual([]);
                expect(await movesOf(merge.shards.user, "guest")).toStrictEqual(["erasing"]);
                expect(await movesOf(merge.shards.user, "user")).toStrictEqual([]);
                expect(await progressRecordOf(merge.shards.user, "guest")).toBeNull();
            } finally {
                merge.close();
            }
        });

        it("writes no row of the guest's on the new account's shard once the erasure began before the copy's first import", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

                expect(await lastRun(erasingBeforeImport(merge, 1))).toStrictEqual({ moved: 0, next: null, stopped: true });
                expect(await merge.threadsOn("user")).toStrictEqual([]);
                expect(await merge.threadsOn("guest")).toStrictEqual([{ _id: id, title: "guest title", userId: "guest" }]);
                expect(await claimKeysOf(merge.shards.user, IMPORT_MARKER_SCOPE)).toStrictEqual([]);
                expect(merge.guestDeletions).toStrictEqual([]);
            } finally {
                merge.close();
            }
        });

        /** The guest's erasure begins and takes `id` off the guest's shard, as its own deletion would. */
        const eraseGuestRow = async (merge: ReturnType<typeof twoShards>, id: string) => {
            await merge.shards.user.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "guest" }));
            await merge.shards.guest.run(async (context: any) => await context.db.delete("threads", id));
        };

        it("keeps the copy the clear's import wrote when the erasure takes the guest's row before the clear's delete", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

                merge.onceBefore("deleteShardRows", async () => await eraseGuestRow(merge, id));

                expect(await lastRun(merge.call)).toStrictEqual({ moved: 1, next: null, stopped: true });
                // Moved before the erasure began: the new account's, not taken back for a row the erasure deleted.
                expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "guest title", userId: "user" }]);
                expect(merge.guestDeletions).toStrictEqual([]);
                expect(await movesOf(merge.shards.user, "user")).toStrictEqual([]);
                expect(await progressRecordOf(merge.shards.user, "guest")).toBeNull();
            } finally {
                merge.close();
            }
        });

        it("keeps a copied row the reconcile finds missing on the guest's shard once the erasure took it", async () => {
            const merge = twoShards();

            try {
                const id = (await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("guest title")))) as string;

                let erased = false;
                // Copied already; in the run that reaches the threads' clear, the erasure takes the row before its read: the
                // clear finds the table empty, and the reconcile finds the row gone from the guest's shard.
                const call: ShardCall = async (reference, args, shardKey) => {
                    if (!erased && reference.__lunoraRef.endsWith(":listShardRowsToClear") && args.table === "threads") {
                        erased = true;
                        await eraseGuestRow(merge, id);
                    }

                    return await merge.call(reference, args, shardKey);
                };

                expect(await lastRun(call)).toStrictEqual({ moved: 1, next: null, stopped: true });
                expect(erased).toBe(true);
                expect(await merge.threadsOn("user")).toStrictEqual([{ _id: id, title: "guest title", userId: "user" }]);
                expect(merge.guestDeletions).toStrictEqual([]);
                expect(await movesOf(merge.shards.user, "user")).toStrictEqual([]);
                expect(await progressRecordOf(merge.shards.user, "guest")).toBeNull();
            } finally {
                merge.close();
            }
        });
    });

    describe("the stalled-merge sweep", () => {
        type Saved = { progress: MergeProgress | null; savedAt: number };

        /** The merge's progress record on the new account's shard, or `null`. */
        const progressOf = async (merge: ReturnType<typeof twoShards>): Promise<Saved | null> => {
            const row = (await merge.shards.user.run(
                async (context: any) =>
                    await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PROGRESS_SCOPE).eq("key", "guest"))
                        .first(),
            )) as { result: string; userId: string } | null;

            if (row === null) {
                return null;
            }

            expect(row.userId).toBe("user");

            return JSON.parse(row.result) as Saved;
        };

        /** The record last moved past the stall threshold, as it would with no job carrying the merge on. */
        const age = async (merge: ReturnType<typeof twoShards>) => {
            await merge.shards.user.run(async (context: any) => {
                const row = await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PROGRESS_SCOPE).eq("key", "guest"))
                    .first();
                const saved = JSON.parse(row.result) as Saved;

                await context.db.patch("idempotencyClaims", row._id, { result: JSON.stringify({ ...saved, savedAt: Date.now() - MERGE_STALL_MS - 1 }) });
            });
        };

        const sweep = async (merge: ReturnType<typeof twoShards>) => {
            transport.queued = [];

            return (await merge.shards.user.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}))) as {
                dropped: number;
                resumed: number;
            };
        };

        it("restarts a merge whose job died mid-copy from its saved progress, and it finishes with no row lost", async () => {
            const merge = twoShards();

            try {
                const ids = (await merge.shards.guest.run(async (context: any) =>
                    Promise.all(["a", "b", "c"].map(async (title) => await context.db.insert("threads", thread(title)))),
                )) as string[];

                merge.onceFail((name, args) => name === "importShardRows" && args.table === "threads");

                // The chain of runs, until one dies mid-copy on its last redelivery and nothing queues the merge again.
                let resume: MergeProgress | undefined;
                let died: unknown;

                while (died === undefined) {
                    try {
                        const { next } = await mergeGuestInto(merge.call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume });

                        resume = next!;
                    } catch (error) {
                        died = error;
                    }
                }

                expect(String(died)).toContain("cut off");

                const saved = await progressOf(merge);

                expect(saved?.progress).toMatchObject({ phase: "copy", table: "threads" });
                // Not yet stalled: the sweep leaves a merge alone while its progress is fresh.
                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 0 });

                await age(merge);

                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 1 });
                expect(transport.queued).toStrictEqual([
                    {
                        args: { from: "guest", resume: saved?.progress, to: "user" },
                        options: { shardKey: "user" },
                        ref: expect.objectContaining({ __lunoraRef: expect.stringContaining("runGuestMerge") }),
                    },
                ]);
                // The record's time moved, so the next pass waits for the queued job instead of queueing a second.
                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 0 });

                expect(transport.queued).toStrictEqual([]);

                await mergeToEnd(merge.call, "guest", "user", { resume: saved!.progress! });

                const moved = await merge.threadsOn("user");

                expect(moved.map((row) => row._id)).toStrictEqual(ids.toSorted((a, b) => a.localeCompare(b)));
                expect(await merge.threadsOn("guest")).toStrictEqual([]);
                expect(await progressOf(merge)).toBeNull();
            } finally {
                merge.close();
            }
        });

        it("restarts a merge whose first job never took the lease, from the start", async () => {
            const merge = twoShards();

            try {
                await merge.shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));
                await age(merge);

                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 1 });
                expect(transport.queued.map((job) => job.args)).toStrictEqual([{ from: "guest", to: "user" }]);
            } finally {
                merge.close();
            }
        });

        it("never restarts a completed merge, and drops a record one left behind", async () => {
            const merge = twoShards();

            try {
                await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("a")));
                await mergeToEnd(merge.call, "guest", "user");

                expect(await progressOf(merge)).toBeNull();

                // A late hand-over or a stale delivery writes no record once the fence is here.
                await merge.shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));

                expect(await progressOf(merge)).toBeNull();

                // One left from before the fence (a release that failed) is dropped, never queued.
                await merge.shards.user.run(
                    async (context: any) =>
                        await context.db.insert("idempotencyClaims", {
                            claimedAt: 1,
                            expiresAt: Date.now() + 60_000,
                            key: "guest",
                            result: JSON.stringify({ progress: null, savedAt: 1 }),
                            scope: MERGE_PROGRESS_SCOPE,
                            userId: "user",
                        }),
                );

                expect(await sweep(merge)).toStrictEqual({ dropped: 1, resumed: 0 });
                expect(transport.queued).toStrictEqual([]);
                expect(await progressOf(merge)).toBeNull();
            } finally {
                merge.close();
            }
        });

        it("never starts a merge stopped at its run cap again: a late delivery or hand-over writes no lease or record, across sweeps", async () => {
            const merge = twoShards();

            try {
                await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("kept")));

                // A first run saves where it stopped (run 1); a delivery that meets the cap there stops the merge for good.
                const { next } = await mergeGuestInto(merge.call, REFERENCES, "guest", "user", { budget: MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 2 });

                expect(next?.run).toBe(1);
                await expect(mergeGuestInto(merge.call, REFERENCES, "guest", "user", { maxRuns: 1 })).rejects.toThrow("did not finish in 1 runs");
                expect(await progressOf(merge)).toBeNull();

                const leaseOf = async () =>
                    await merge.shards.user.run(
                        async (context: any) =>
                            await context.db
                                .query("idempotencyClaims")
                                .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_LEASE_SCOPE).eq("key", "guest"))
                                .first(),
                    );

                for (let pass = 0; pass < 3; pass += 1) {
                    // A busy-requeued duplicate with the full cap, and the hand-over repeated.
                    expect(await mergeGuestInto(merge.call, REFERENCES, "guest", "user")).toMatchObject({ next: null, stopped: true });
                    await merge.shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));

                    expect(await leaseOf()).toBeNull();
                    expect(await progressOf(merge)).toBeNull();
                    expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 0 });
                    expect(transport.queued).toStrictEqual([]);
                }

                // The guest and its rows stay.
                expect(await merge.threadsOn("guest")).toHaveLength(1);
                expect(merge.guestDeletions).toStrictEqual([]);
            } finally {
                merge.close();
            }
        });

        it("leaves a merge alone while a run holds its lease, so it is never run twice", async () => {
            const merge = twoShards();

            try {
                await merge.shards.user.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }));
                await age(merge);

                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 0 });
                expect(transport.queued).toStrictEqual([]);

                // Once that run's lease lapses with no word from it, the merge is restarted.
                await merge.lapseLease();

                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 1 });
            } finally {
                merge.close();
            }
        });

        it("restarts no merge while either account is being erased, and drops its record", async () => {
            for (const erased of ["guest", "user"]) {
                const merge = twoShards();

                try {
                    await merge.shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));
                    await merge.shards.user.run(
                        async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: erased }),
                    );
                    await age(merge);

                    expect(await sweep(merge)).toStrictEqual({ dropped: 1, resumed: 0 });
                    // No restart: only the note to the guest's shard that its merge stopped before its routes moved.
                    expect(transport.queued.map((job) => [job.ref.__lunoraRef, job.args])).toStrictEqual([
                        ["lib_account_merge:abandonPinsLeft", { from: "guest" }],
                    ]);
                    expect(await progressOf(merge)).toBeNull();
                } finally {
                    merge.close();
                }
            }
        });

        it("drops the record of a merge an erasure stopped at its run's start", async () => {
            const merge = twoShards();

            try {
                await merge.shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));
                await merge.shards.user.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "user" }));

                expect(await mergeGuestInto(merge.call, REFERENCES, "guest", "user")).toStrictEqual({ moved: 0, next: null, stopped: true });
                expect(await progressOf(merge)).toBeNull();
            } finally {
                merge.close();
            }
        });

        /** Every claim on the new account's shard, as an erasure that has finished leaves none tagged with it. */
        const userClaims = async (merge: ReturnType<typeof twoShards>) =>
            (await merge.shards.user.run(async (context: any) => await context.db.query("idempotencyClaims").take(100))) as {
                key: string;
                scope: string;
                userId?: string;
            }[];

        /** The new account's erasure, finished: its rows and every claim tagged with it are gone, and so is its `user` row. */
        const eraseNewAccount = async (merge: ReturnType<typeof twoShards>) => {
            await merge.shards.user.run(async (context: any) => {
                for (const table of ["threads", "idempotencyClaims", "accountMoves"]) {
                    const rows = await context.db[table].findMany({ limit: 100 }).then((found: { page: any[] }) => found.page);

                    for (const row of rows) {
                        await context.db.delete(table, row._id);
                    }
                }
            });
            goneAccounts.add("user");
        };

        it("writes nothing onto an erased account's shard from a late job, and keeps the guest, however often it comes", async () => {
            const merge = twoShards();

            try {
                await merge.shards.guest.run(async (context: any) =>
                    Promise.all(["a", "b", "c"].map(async (title) => await context.db.insert("threads", thread(title)))),
                );

                // A run moves part of the merge and queues its successor; the new account's erasure then finishes.
                const { next } = await mergeGuestInto(merge.call, REFERENCES, "guest", "user", { budget: MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 3 });

                expect(next).not.toBeNull();

                await eraseNewAccount(merge);

                // The delayed successor, a busy-requeued duplicate and a first job: each ends the merge, none takes a lease.
                for (const resume of [next!, next!, undefined]) {
                    expect(await mergeGuestInto(merge.call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume })).toStrictEqual({
                        moved: resume?.moved ?? 0,
                        next: null,
                        stopped: true,
                    });
                }

                // Sweeps after them find nothing to restart, however many pass.
                for (let pass = 0; pass < 3; pass += 1) {
                    expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 0 });
                    expect(transport.queued).toStrictEqual([]);
                }

                expect(await merge.threadsOn("user")).toStrictEqual([]);
                const kept = await merge.threadsOn("guest");

                expect(kept.map((row) => String(row.title)).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["a", "b", "c"]);
                expect(merge.guestDeletions).toStrictEqual([]);
                expect(await userClaims(merge)).toStrictEqual([]);

                const moves = (await merge.shards.user.run(
                    async (context: any) => await context.db.accountMoves.findMany({ limit: 10 }).then((found: { page: any[] }) => found.page),
                )) as {
                    kind: string;
                }[];

                // The guest's merging marker ended with the merge, so its own pin writes go on.
                expect(moves).toStrictEqual([]);
            } finally {
                goneAccounts.delete("user");
                merge.close();
            }
        });

        it("ends a run whose new account was erased after it took the lease, leaving no lease or progress behind", async () => {
            const merge = twoShards();

            try {
                await merge.shards.guest.run(async (context: any) => await context.db.insert("threads", thread("a")));
                merge.onceBefore("beginMergeRun", async () => {
                    await eraseNewAccount(merge);
                });

                expect(await mergeGuestInto(merge.call, REFERENCES, "guest", "user")).toStrictEqual({ moved: 0, next: null, stopped: true });
                expect(await merge.threadsOn("user")).toStrictEqual([]);
                expect(await merge.threadsOn("guest")).toHaveLength(1);
                expect(merge.guestDeletions).toStrictEqual([]);
                expect(await userClaims(merge)).toStrictEqual([]);
            } finally {
                goneAccounts.delete("user");
                merge.close();
            }
        });

        it("drops, never queues, a stalled merge whose new account is gone", async () => {
            const merge = twoShards();

            try {
                await merge.shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));
                await age(merge);
                goneAccounts.add("user");

                expect(await sweep(merge)).toStrictEqual({ dropped: 1, resumed: 0 });
                expect(transport.queued.map((job) => [job.ref.__lunoraRef, job.args])).toStrictEqual([
                    ["lib_account_merge:abandonPinsLeft", { from: "guest" }],
                ]);
                expect(await progressOf(merge)).toBeNull();
                expect(await sweep(merge)).toStrictEqual({ dropped: 0, resumed: 0 });
            } finally {
                goneAccounts.delete("user");
                merge.close();
            }
        });
    });
});

/** The merge's progress record on the new account's shard, or null. */
const progressRecordOf = async (harness: ReturnType<typeof lunoraTest>, from: string) =>
    await harness.run(
        async (context: any) =>
            await context.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PROGRESS_SCOPE).eq("key", from))
                .first(),
    );

/** Every claim of `scope` on the shard, as `key` → `userId`. */
const claimKeysOf = async (harness: ReturnType<typeof lunoraTest>, scope: string) =>
    (
        (await harness.run(
            async (context: any) =>
                await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", scope))
                    .take(100),
        )) as { key: string; userId?: string }[]
    ).map((row) => row.key);

/** One run's start under its own lease, as a delivery makes it: take the lease, begin the run, give the lease back. */
const beginRunOf = async (harness: ReturnType<typeof lunoraTest>, from = "guest", to = "user") =>
    await harness.run(async (context: any) => {
        const { generation } = (await context.runMutation(acquireMergeLease, { from, to })) as { generation: number };
        const begun = await context.runMutation(beginMergeRun, { from, generation, to });

        await context.runMutation(releaseMergeLease, { from, generation });

        return begun;
    });

/** The account's account-move markers, by kind. */
const movesOf = async (harness: ReturnType<typeof lunoraTest>, userId: string) =>
    (
        (await harness.run(async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } }))) as {
            page: { kind: string }[];
        }
    ).page.map((row) => row.kind);

/** The accounts the guest's `merged-guest` routes name: one while a run has it marked, none once it ended or stopped. */
const mergeMarksOf = async (harness: ReturnType<typeof lunoraTest>, from = "guest") =>
    (
        (await harness.run(
            async (context: any) => await context.db.shardRoutes.findMany({ consistency: "primary", where: { key: `merged-guest:${from}` } }),
        )) as {
            page: { ownerId: string }[];
        }
    ).page.map((row) => row.ownerId);

describe("the account-move markers a merge holds", () => {
    it("marks the guest as merging and the new account as importing at each run, and drops both with the last page of import markers", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const begun = await beginRunOf(harness);

            expect(begun).toStrictEqual({ cleanup: false, finished: false, pinWritesUntil: null, stopped: false, superseded: false });
            expect(await movesOf(harness, "guest")).toStrictEqual(["merging"]);
            expect(await movesOf(harness, "user")).toStrictEqual(["importing"]);
            // With the merging marker, the grants' mark: a grant or a count written under the guest from here on finds it.
            expect(await mergeMarksOf(harness)).toStrictEqual(["user"]);

            // A later run renews the markers instead of adding a second pair.
            await beginRunOf(harness);

            expect(await movesOf(harness, "guest")).toStrictEqual(["merging"]);
            expect(await mergeMarksOf(harness)).toStrictEqual(["user"]);

            const { generation } = (await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }))) as {
                generation: number;
            };
            const dropped = await harness.run(
                async (context: any) => await context.runMutation(dropImportMarkersPage, { from: "guest", generation, to: "user" }),
            );

            expect(dropped).toStrictEqual({ fenced: false, hasMore: false });
            expect(await movesOf(harness, "guest")).toStrictEqual([]);
            expect(await movesOf(harness, "user")).toStrictEqual([]);
            expect(await mergeMarksOf(harness)).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("stops the merge and drops its markers when either account is being erased, keeping the erasure's own", async () => {
        for (const erased of ["guest", "user"]) {
            const harness = lunoraTest(schemaWithShardedTables([]) as never);

            try {
                await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: erased }));

                const begun = await beginRunOf(harness);

                expect(begun).toStrictEqual({ cleanup: false, finished: false, pinWritesUntil: null, stopped: true, superseded: false });
                expect(await movesOf(harness, erased)).toStrictEqual(["erasing"]);
                expect(await movesOf(harness, erased === "guest" ? "user" : "guest")).toStrictEqual([]);
                // A stop keeps the guest: its grants' mark goes with its merging marker, so they work as any account's again.
                expect(await mergeMarksOf(harness)).toStrictEqual([]);
            } finally {
                harness.close();
            }
        }
    });

    it("reports a guest pin write still in flight, so the run waits for it", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const until = Date.now() + 60_000;

            await harness.run(async (context: any) => await context.db.insert("pinWriteLeases", { expiresAt: until, userId: "guest" }));

            const begun = await beginRunOf(harness);

            expect(begun).toStrictEqual({ cleanup: false, finished: false, pinWritesUntil: until, stopped: false, superseded: false });
        } finally {
            harness.close();
        }
    });

    it("marks nothing for a delivery that arrives after the merge finished", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(
                async (context: any) =>
                    await context.db.insert("idempotencyClaims", {
                        claimedAt: 1,
                        expiresAt: Date.now() + 60_000,
                        key: "guest",
                        scope: MERGE_FENCE_SCOPE,
                        userId: "user",
                    }),
            );

            expect(await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }))).toStrictEqual({
                finished: true,
                generation: 0,
            });

            // No lease was taken, so a run start with none is an older delivery's: refused, and it marks nothing.
            const begun = await beginRunOf(harness);

            expect(begun).toStrictEqual({ cleanup: false, finished: false, pinWritesUntil: null, stopped: false, superseded: true });
            expect(await claimKeysOf(harness, MERGE_LEASE_SCOPE)).toStrictEqual([]);
            expect(await movesOf(harness, "guest")).toStrictEqual([]);
            expect(await movesOf(harness, "user")).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("leaves the markers alone for an older delivery that resumes after a newer one took the lease", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        /** The account-move markers, by what each is: the read has no order. */
        const markersOf = async () => {
            const { page } = (await harness.run(async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary", where: {} }))) as {
                page: { createdAt: number; kind: string; userId: string }[];
            };
            const markers = page.map(({ createdAt, kind, userId }) => {
                return { createdAt, kind, userId };
            });

            return markers.toSorted((a, b) => `${a.userId}:${a.kind}`.localeCompare(`${b.userId}:${b.kind}`));
        };

        try {
            const older = (await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }))) as {
                generation: number;
            };

            // The older delivery pauses; its lease is given back and a newer one takes the merge on and marks both accounts.
            await harness.run(async (context: any) => await context.runMutation(releaseMergeLease, { from: "guest", generation: older.generation }));

            const newer = (await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }))) as {
                generation: number;
            };

            await harness.run(async (context: any) => await context.runMutation(beginMergeRun, { from: "guest", generation: newer.generation, to: "user" }));

            const before = await markersOf();

            expect(before.map(({ kind, userId }) => `${userId}:${kind}`).toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
                "guest:merging",
                "user:importing",
            ]);

            // An erasure of the guest begins: the older delivery, resuming, would stop the merge and drop the newer run's markers.
            await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "guest" }));

            const begun = await harness.run(
                async (context: any) => await context.runMutation(beginMergeRun, { from: "guest", generation: older.generation, to: "user" }),
            );

            expect(begun).toStrictEqual({ cleanup: false, finished: false, pinWritesUntil: null, stopped: false, superseded: true });
            expect(await markersOf()).toStrictEqual(
                [...before, { createdAt: 1, kind: "erasing", userId: "guest" }].toSorted((a, b) =>
                    `${a.userId}:${a.kind}`.localeCompare(`${b.userId}:${b.kind}`),
                ),
            );
            expect(await progressRecordOf(harness, "guest")).not.toBeNull();
        } finally {
            harness.close();
        }
    });

    it("keeps the account's importing marker, and its erasure waiting, while another guest's merge into it is still running", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const finish = async (from: string) =>
            await harness.run(async (context: any) => {
                const { generation } = (await context.runMutation(acquireMergeLease, { from, to: "user" })) as { generation: number };
                const dropped = await context.runMutation(dropImportMarkersPage, { from, generation, to: "user" });

                await context.runMutation(releaseMergeLease, { from, generation });

                return dropped;
            });
        const waitOf = async () => (await harness.run(async (context: any) => await eraseWaitUntil(context, "user", Date.now()))) as number | null;

        try {
            await beginRunOf(harness, "guest-a");
            await beginRunOf(harness, "guest-b");

            expect(await movesOf(harness, "user")).toStrictEqual(["importing"]);

            expect(await finish("guest-a")).toStrictEqual({ fenced: false, hasMore: false });

            // The first merge's end leaves the second's guard: the account's erasure still waits.
            expect(await movesOf(harness, "guest-a")).toStrictEqual([]);
            expect(await movesOf(harness, "guest-b")).toStrictEqual(["merging"]);
            expect(await movesOf(harness, "user")).toStrictEqual(["importing"]);
            expect(await waitOf()).not.toBeNull();

            // The finished merge is over by its own state, not the shared marker: no cleanup left, its record and lease gone,
            // so the stalled-merge sweep does not restart it and a late delivery takes no lease.
            expect(await beginRunOf(harness, "guest-a")).toStrictEqual({
                cleanup: false,
                finished: false,
                pinWritesUntil: null,
                stopped: false,
                superseded: true,
            });
            expect(await progressRecordOf(harness, "guest-a")).toBeNull();
            expect(await progressRecordOf(harness, "guest-b")).not.toBeNull();

            // A restarted end of the finished merge still leaves the other's guard.
            await finish("guest-a");

            expect(await movesOf(harness, "user")).toStrictEqual(["importing"]);

            // The second merge's run renews its guard; once it ends too, the account's marker goes and the erasure may sweep.
            await beginRunOf(harness, "guest-b");
            await finish("guest-b");

            expect(await movesOf(harness, "user")).toStrictEqual([]);
            expect(await waitOf()).toBeNull();
        } finally {
            harness.close();
        }
    });

    it("gives the lease back when a run throws, so its redelivery takes the merge on instead of finding it busy", async () => {
        const { call } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const made: string[] = [];

        await expect(
            mergeGuestInto(
                async (reference, args, shardKey) => {
                    const name = reference.__lunoraRef.split(":", 2)[1]!;

                    made.push(name);

                    // The first step's read fails, after the lease was taken.
                    if (name === "listShardRowsPage") {
                        throw new Error("the merge job was cut off");
                    }

                    return await call(reference, args, shardKey);
                },
                REFERENCES,
                "guest",
                "user",
            ),
        ).rejects.toThrow("cut off");

        expect(made.at(-1)).toBe("releaseMergeLease");
    });

    it("touches no row of a merge an erasure stopped, and gives the lease back", async () => {
        const { call, shards } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const made: string[] = [];

        const result = await mergeGuestInto(
            async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;

                made.push(name);

                return name === "beginMergeRun" ? ({ finished: false, pinWritesUntil: null, stopped: true } as never) : await call(reference, args, shardKey);
            },
            REFERENCES,
            "guest",
            "user",
        );

        expect(result).toStrictEqual({ moved: 0, next: null, stopped: true });
        // Last, on the guest's shard: a pins-left signal of its, if any, says the merge stopped before its routes moved.
        expect(made).toStrictEqual(["acquireMergeLease", "noteMergeGeneration", "beginMergeRun", "releaseMergeLease", "abandonPinsLeft"]);
        expect(shards.get("guest")?.get("threads")).toHaveLength(1);
    });

    it("queues the same run again for when a guest pin write in flight has run out", async () => {
        const { call } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
        transport.call = async (reference, args, shardKey) =>
            reference.__lunoraRef.endsWith(":beginMergeRun")
                ? ({ finished: false, pinWritesUntil: 1_000_000 + 20_000, stopped: false } as never)
                : await call(reference, args, shardKey);
        transport.queued = [];

        try {
            const resume: MergeProgress = { cursor: null, moved: 3, phase: "pins", run: 2, table: "" };
            const result = await harness.action(async (context: any) => await context.runAction(runGuestMerge, { from: "guest", resume, to: "user" }));

            expect(result).toStrictEqual({ done: false, moved: 3 });
            expect(transport.queued).toStrictEqual([
                { args: { from: "guest", resume, to: "user" }, options: { delayMs: 21_000, shardKey: "user" }, ref: expect.objectContaining({}) },
            ]);
        } finally {
            vi.useRealTimers();
            harness.close();
        }
    });

    it("ends a merge across two real shards with no account-move marker left", async () => {
        const PROCEDURES: Record<string, unknown> = {
            acquireMergeLease,
            beginMergeRun,
            claimHeld,
            claimKey,
            deleteShardRows,
            dropImportMarkersPage,
            dropRowsGoneFromGuest,
            handOverOrganizationContributors,
            importShardRows,
            listRowsMissingOnGuest,
            listShardRowsPage,
            listShardRowsToClear,
            listUnclearedImports,
            noteMergeGeneration,
            releaseKey,
            releaseMergeLease,
            resolvePinsLeft,
        };
        const QUERIES = new Set(["claimHeld", "listRowsMissingOnGuest", "listShardRowsPage", "listShardRowsToClear", "listUnclearedImports"]);
        const shards = { guest: lunoraTest(schemaWithShardedTables([]) as never), user: lunoraTest(schemaWithShardedTables([]) as never) };
        const call: ShardCall = async (reference, args, shardKey) => {
            const name = reference.__lunoraRef.split(":", 2)[1]!;

            switch (name) {
                case "deleteMergedGuest": {
                    return { deleted: true } as never;
                }
                case "listSharedPinRoutesForExport": {
                    return { continueCursor: null, isDone: true, page: [] } as never;
                }
                case "nextSharedPinRoute": {
                    return null as never;
                }
                case "reassignGlobalRows": {
                    return { done: true, reassigned: 0 } as never;
                }
                case "reassignProjectNoteRowsPage":
                case "reassignThreadFollowsPage": {
                    return { hasMore: false, moved: 0 } as never;
                }
                default: {
                    const procedure = PROCEDURES[name];

                    return (await shards[shardKey as keyof typeof shards].run(async (context: any) =>
                        QUERIES.has(name) ? await context.runQuery(procedure, args) : await context.runMutation(procedure, args),
                    )) as never;
                }
            }
        };

        try {
            await shards.guest.run(
                async (context: any) =>
                    await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "a", updatedAt: 1, userId: "guest" }),
            );

            await mergeToEnd(call, "guest", "user");

            expect(await movesOf(shards.user, "guest")).toStrictEqual([]);
            expect(await movesOf(shards.user, "user")).toStrictEqual([]);
        } finally {
            shards.guest.close();
            shards.user.close();
        }
    });
});

describe("a merge's end past the fence", () => {
    const PROCEDURES: Record<string, unknown> = {
        acquireMergeLease,
        beginMergeRun,
        claimHeld,
        claimKey,
        dropImportMarkersPage,
        handOverOrganizationContributors,
        noteMergeGeneration,
        releaseKey,
        releaseMergeLease,
    };

    it("drops every import marker and both account-move markers over several runs once the fence is in, renewing neither", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const call: ShardCall = async (reference, args) => {
            const name = reference.__lunoraRef.split(":", 2)[1]!;

            return (await harness.run(async (context: any) =>
                name === "claimHeld" ? await context.runQuery(PROCEDURES[name], args) : await context.runMutation(PROCEDURES[name], args),
            )) as never;
        };
        const claimsOf = async (scope: string) =>
            (await harness.run(
                async (context: any) =>
                    await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", scope))
                        .collect(),
            )) as { key: string }[];

        try {
            await harness.run(async (context: any) => {
                const expiresAt = Date.now() + 60_000;

                await context.db.insert("idempotencyClaims", { claimedAt: 1, expiresAt, key: "guest", scope: MERGE_FENCE_SCOPE, userId: "user" });

                // More than one page of markers (a page drops 500): the fence went in with the first, the rest are left.
                for (let index = 0; index < 600; index += 1) {
                    await context.db.insert("idempotencyClaims", {
                        claimedAt: 1,
                        expiresAt,
                        key: `guest:threads:${String(index)}`,
                        scope: IMPORT_MARKER_SCOPE,
                        userId: "user",
                    });
                }

                await context.db.insert("accountMoves", { createdAt: 1, kind: "merging", userId: "guest" });
                await context.db.insert("accountMoves", { createdAt: 1, kind: "importing", userId: "user" });
            });

            const begun = await beginRunOf(harness);

            expect(begun).toStrictEqual({ cleanup: true, finished: true, pinWritesUntil: null, stopped: false, superseded: false });

            // A continuation from a stale progress, one markers page per run: the phase is the markers', whatever it says.
            const { runs } = await mergeToEnd(call, "guest", "user", {
                budget: MERGE_LEASE_CALLS + MERGE_STOP_CALLS + 1,
                resume: { cursor: null, moved: 0, phase: "copy", run: 3, table: "threads" },
            });

            expect(runs.map((run) => run.phase)).toStrictEqual(["markers"]);
            expect(await claimsOf(IMPORT_MARKER_SCOPE)).toStrictEqual([]);
            expect(await claimsOf(MERGE_PROGRESS_SCOPE)).toStrictEqual([]);
            expect(await claimsOf(MERGE_FENCE_SCOPE)).toHaveLength(1);

            const moves = (await harness.run(async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary", where: {} }))) as {
                page: unknown[];
            };

            expect(moves.page).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("keeps a fenced merge's record while its markers are left, so the sweep restarts the end", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                const expiresAt = Date.now() + 60_000;

                await context.db.insert("idempotencyClaims", { claimedAt: 1, expiresAt, key: "guest", scope: MERGE_FENCE_SCOPE, userId: "user" });
                await context.db.insert("idempotencyClaims", { claimedAt: 1, expiresAt, key: "guest:threads:1", scope: IMPORT_MARKER_SCOPE, userId: "user" });
            });

            const { generation } = (await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }))) as {
                generation: number;
            };
            const progress: MergeProgress = { cursor: null, moved: 0, phase: "markers", run: 4, table: "" };

            await harness.run(async (context: any) => await context.runMutation(releaseMergeLease, { from: "guest", generation, progress }));

            const record = await harness.run(
                async (context: any) =>
                    await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PROGRESS_SCOPE).eq("key", "guest"))
                        .first(),
            );

            expect(JSON.parse((record as { result: string }).result).progress).toStrictEqual(progress);
        } finally {
            harness.close();
        }
    });
});

describe("how a run ends", () => {
    it("gives the lease back, with where it was, when its generation note fails before any step", async () => {
        const { call } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const releases: Record<string, unknown>[] = [];
        const resume: MergeProgress = { cursor: null, moved: 2, phase: "clear", run: 5, table: "threads" };

        await expect(
            mergeGuestInto(
                async (reference, args, shardKey) => {
                    const name = reference.__lunoraRef.split(":", 2)[1]!;

                    if (name === "noteMergeGeneration") {
                        throw new Error("the guest's shard is unreachable");
                    }

                    if (name === "releaseMergeLease") {
                        releases.push(args);
                    }

                    return await call(reference, args, shardKey);
                },
                REFERENCES,
                "guest",
                "user",
                { resume },
            ),
        ).rejects.toThrow("unreachable");

        // Saved one run on, so a merge that fails here every time still reaches its run cap.
        expect(releases).toStrictEqual([{ from: "guest", generation: 1, progress: { ...resume, run: 6 } }]);
    });

    it("says a delivery was superseded, not done, when another one finished the merge or holds a newer lease", async () => {
        const answers: Record<string, unknown>[] = [
            { importShardRows: { fenced: true, imported: 0, present: [] } },
            { noteMergeGeneration: { current: false } },
            { beginMergeRun: { cleanup: false, finished: true, pinWritesUntil: null, stopped: false } },
        ];

        for (const answer of answers) {
            // The first table the copy reaches, so the fenced import comes within the run.
            const { call } = fakeShards({ guest: { acpSessions: [{ _id: "a1", userId: "guest" }] } });
            const result = await mergeGuestInto(
                async (reference, args, shardKey) => {
                    const name = reference.__lunoraRef.split(":", 2)[1]!;

                    return name in answer ? (answer[name] as never) : await call(reference, args, shardKey);
                },
                REFERENCES,
                "guest",
                "user",
            );

            expect(result).toMatchObject({ next: null, superseded: true });
        }
    });

    it("reports a finished merge as not superseded", async () => {
        const { call } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        let last: Awaited<ReturnType<typeof mergeGuestInto>> | undefined;
        let resume: MergeProgress | undefined;

        for (;;) {
            last = await mergeGuestInto(call, REFERENCES, "guest", "user", resume === undefined ? {} : { resume });

            if (last.next === null) {
                break;
            }

            resume = last.next;
        }

        expect(last.superseded).toBeUndefined();
    });
});

describe("listShardRowsPage", () => {
    it("cuts a page of large rows at the cross-shard byte budget, and the next page starts right after it", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const big = "x".repeat(300 * 1024);

        try {
            const ids = (await harness.run(async (context: any) => {
                const inserted: string[] = [];

                for (const title of ["a", "b", "c"]) {
                    inserted.push(
                        await context.db.insert("threads", {
                            mode: "text",
                            model: "gpt-4o",
                            status: "active",
                            title: `${title}${big}`,
                            updatedAt: 1,
                            userId: "guest",
                        }),
                    );
                }

                return inserted;
            })) as string[];
            const seen: string[] = [];
            let cursor: string | null = null;

            for (;;) {
                const page = (await harness.run(
                    async (context: any) => await context.runQuery(listShardRowsPage, { cursor, from: "guest", table: "threads" }),
                )) as { continueCursor: string | null; isDone: boolean; page: { _id: string }[] };

                // Two of these rows already pass the budget, so each page holds one.
                expect(page.page).toHaveLength(1);

                seen.push(...page.page.map((row) => row._id));

                if (page.isDone || page.continueCursor === null) {
                    break;
                }

                ({ continueCursor: cursor } = page);
            }

            expect(seen.toSorted((a, b) => a.localeCompare(b))).toStrictEqual(ids.toSorted((a, b) => a.localeCompare(b)));
        } finally {
            harness.close();
        }
    });
});

describe("the merge's progress record", () => {
    const recordOf = async (harness: ReturnType<typeof lunoraTest>, from = "guest") => {
        const row = (await harness.run(
            async (context: any) =>
                await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PROGRESS_SCOPE).eq("key", from))
                    .first(),
        )) as { result: string } | null;

        return row === null ? null : (JSON.parse(row.result) as { progress: MergeProgress | null; savedAt: number });
    };
    const acquire = async (harness: ReturnType<typeof lunoraTest>, to = "user") =>
        (await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to }))) as {
            generation: number;
            saved?: MergeProgress;
        };
    const release = async (harness: ReturnType<typeof lunoraTest>, generation: number, progress: MergeProgress) =>
        await harness.run(async (context: any) => await context.runMutation(releaseMergeLease, { from: "guest", generation, progress }));

    it("never moves back: a stale release keeps the later run's record, and the next lease hands that record out", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const later: MergeProgress = { cursor: "c", moved: 40, phase: "clear", run: 5, table: "threads" };
            const first = await acquire(harness);

            await release(harness, first.generation, later);

            // An older delivery takes the next lease: it is told where the merge is.
            const stale = await acquire(harness);

            expect(stale.saved).toStrictEqual(later);

            // Should it still give back an older position, the record stays.
            await release(harness, stale.generation, { cursor: null, moved: 3, phase: "copy", run: 2, table: "threads" });

            const kept = await recordOf(harness);

            expect(kept?.progress).toStrictEqual(later);

            const next = await acquire(harness);

            await release(harness, next.generation, { ...later, run: 6 });

            const moved = await recordOf(harness);

            expect(moved?.progress).toStrictEqual({ ...later, run: 6 });
        } finally {
            harness.close();
        }
    });

    it("notes the new account's shard as active with each save, so housekeeping visits an idle account's shard", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        // Its own key: the activity note is throttled per isolate and key.
        const to = "idle-account-of-a-stalled-merge";

        try {
            await acquire(harness, to);

            const census = (await harness.run(
                async (context: any) => await context.db.shardActivity.findMany({ consistency: "primary", where: { shardKey: to } }),
            )) as { page: { lastActiveAt: number }[] };

            expect(census.page).toHaveLength(1);
            expect(census.page[0]!.lastActiveAt).toBeGreaterThan(Date.now() - 60_000);
        } finally {
            harness.close();
        }
    });

    it("goes on from the record when the delivery's own payload is behind it", async () => {
        const { call } = fakeShards({ guest: { threads: [{ _id: "t1", userId: "guest" }] } });
        const saved: MergeProgress = { cursor: null, moved: 7, phase: "markers", run: 9, table: "" };
        const made: string[] = [];
        const result = await mergeGuestInto(
            async (reference, args, shardKey) => {
                const name = reference.__lunoraRef.split(":", 2)[1]!;

                made.push(name);

                return name === "acquireMergeLease" ? ({ generation: 2, saved } as never) : await call(reference, args, shardKey);
            },
            REFERENCES,
            "guest",
            "user",
            { resume: { cursor: null, moved: 0, phase: "copy", run: 2, table: "threads" } },
        );

        // The copy the payload names is not run again: the record's markers phase is all that is left.
        expect(made).not.toContain("listShardRowsPage");
        expect(made).toContain("dropImportMarkersPage");
        expect(result).toStrictEqual({ moved: 7, next: null });
    });

    it("fails at the run cap the record has reached, ending its markers and keeping the guest", async () => {
        const { call } = fakeShards({});
        const made: string[] = [];

        await expect(
            mergeGuestInto(
                async (reference, args, shardKey) => {
                    const name = reference.__lunoraRef.split(":", 2)[1]!;

                    made.push(name);

                    return name === "acquireMergeLease"
                        ? ({ generation: 2, saved: { cursor: null, moved: 0, phase: "copy", run: 10, table: "threads" } } as never)
                        : await call(reference, args, shardKey);
                },
                REFERENCES,
                "guest",
                "user",
                { maxRuns: 10, resume: { cursor: null, moved: 0, phase: "copy", run: 3, table: "threads" } },
            ),
        ).rejects.toThrow("did not finish in 10 runs");
        expect(made).toStrictEqual(["acquireMergeLease", "stopMergeKeepingGuest", "releaseMergeLease", "abandonPinsLeft"]);
    });

    it("lets the sweep reach a stalled merge behind more fresh records than one pass reads", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const sweep = async () =>
            (await harness.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}))) as { dropped: number; resumed: number };

        try {
            await harness.run(async (context: any) => {
                const now = Date.now();
                const record = (key: string, savedAt: number) => {
                    return {
                        claimedAt: now,
                        expiresAt: now + 60_000,
                        key,
                        result: JSON.stringify({ progress: null, savedAt }),
                        scope: MERGE_PROGRESS_SCOPE,
                        userId: "user",
                    };
                };

                for (let index = 0; index < 40; index += 1) {
                    await context.db.insert("idempotencyClaims", record(`fresh-${String(index).padStart(2, "0")}`, now));
                }

                await context.db.insert("idempotencyClaims", record("stalled", now - MERGE_STALL_MS - 1));
            });
            transport.queued = [];

            // The first pass reads only fresh records; the next reads on after them and finds the stalled one.
            expect(await sweep()).toStrictEqual({ dropped: 0, resumed: 0 });
            expect(await sweep()).toStrictEqual({ dropped: 0, resumed: 1 });
            expect(transport.queued.map((job) => job.args)).toStrictEqual([{ from: "stalled", to: "user" }]);

            // That pass reached the last record, so the next starts from the first again.
            transport.queued = [];

            expect(await sweep()).toStrictEqual({ dropped: 0, resumed: 0 });
            expect(transport.queued).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });
});

describe("pins the clear moves off a guest's shard", () => {
    it("marks the shard once its pins are deleted there, so another merge's pin pass waits for their route", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            const pin = (await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", {
                    mode: "text",
                    model: "gpt-4o",
                    status: "active",
                    title: "T",
                    updatedAt: 1,
                    userId: "owner",
                });

                return await context.db.insert("threadPins", { createdAt: 1, messageRole: "user", threadId, updatedAt: 1, userId: "collaborator" });
            })) as string;

            await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "owner", generation: 1 }));

            expect(await harness.run(async (context: any) => await context.runMutation(pinsLeftShard, { ownerId: "owner" }))).toStrictEqual({
                abandoned: false,
                left: false,
            });

            const { digests } = (await harness.run(
                async (context: any) => await context.runQuery(listShardRowsToClear, { from: "owner", table: "threadPins" }),
            )) as {
                digests: string[];
            };

            await harness.run(
                async (context: any) =>
                    await context.runMutation(deleteShardRows, { from: "owner", generation: 1, rows: [{ digest: digests[0]!, id: pin }], table: "threadPins" }),
            );

            expect(await harness.run(async (context: any) => await context.runMutation(pinsLeftShard, { ownerId: "owner" }))).toStrictEqual({
                abandoned: false,
                left: true,
            });
            expect(
                await harness.run(
                    async (context: any) =>
                        await context.db
                            .query("idempotencyClaims")
                            .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PINS_LEFT_SCOPE).eq("key", "owner"))
                            .first(),
                ),
            ).not.toBeNull();
        } finally {
            harness.close();
        }
    });

    it("marks a stopped merge's signal abandoned, never writes one where none is, and a later clear arms it again", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const left = async (ownerId: string) => await harness.run(async (context: any) => await context.runMutation(pinsLeftShard, { ownerId }));
        const abandon = async (from: string) => await harness.run(async (context: any) => await context.runMutation(abandonPinsLeft, { from }));

        try {
            // No signal: the stopped merge's clear moved no pin, so another merge has nothing to wait on or stop for.
            await abandon("quiet");

            expect(await left("quiet")).toStrictEqual({ abandoned: false, left: false });

            await harness.run(async (context: any) => {
                await context.db.insert("idempotencyClaims", {
                    claimedAt: 1,
                    expiresAt: IMPORT_MARKER_EXPIRES_AT,
                    key: "owner",
                    result: "",
                    scope: MERGE_PINS_LEFT_SCOPE,
                    userId: "owner",
                });
            });
            await abandon("owner");

            expect(await left("owner")).toStrictEqual({ abandoned: true, left: true });

            // A later run of that merge clears pins again: they are on their way once more, and its `global` step re-points them.
            const pin = (await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", {
                    mode: "text",
                    model: "gpt-4o",
                    status: "active",
                    title: "T",
                    updatedAt: 1,
                    userId: "owner",
                });

                return await context.db.insert("threadPins", { createdAt: 1, messageRole: "user", threadId, updatedAt: 1, userId: "collaborator" });
            })) as string;

            await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "owner", generation: 2 }));
            const { digests } = (await harness.run(
                async (context: any) => await context.runQuery(listShardRowsToClear, { from: "owner", table: "threadPins" }),
            )) as { digests: string[] };

            await harness.run(
                async (context: any) =>
                    await context.runMutation(deleteShardRows, { from: "owner", generation: 2, rows: [{ digest: digests[0]!, id: pin }], table: "threadPins" }),
            );

            expect(await left("owner")).toStrictEqual({ abandoned: false, left: true });
        } finally {
            harness.close();
        }
    });
});

describe("import markers outlive any merge", () => {
    const DAY = 24 * 60 * 60 * 1000;

    it("keeps a deleted row deleted when the merge resumes past the old 30-day time to live, even with its marker lapsed", async () => {
        vi.useFakeTimers({ now: 1_000_000_000, toFake: ["Date"] });

        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const markerOf = async (key: string) =>
            (await harness.run(
                async (context: any) =>
                    await context.db
                        .query("idempotencyClaims")
                        .withIndex("by_scope_key", (q: any) => q.eq("scope", IMPORT_MARKER_SCOPE).eq("key", key))
                        .first(),
            )) as { _id: string; expiresAt: number } | null;

        try {
            // The guest's row as the merge reads it: here only so it has an id of this table.
            const row = (await harness.run(async (context: any) => {
                const id = await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "a", updatedAt: 1, userId: "guest" });
                const stored = await context.db.get("threads", id);

                await context.db.delete("threads", id);

                return stored;
            })) as Record<string, unknown>;
            const id = row._id as string;
            const importOnce = async () =>
                (await harness.run(async (context: any) => {
                    const { generation } = await context.runMutation(acquireMergeLease, { from: "guest", to: "user" });
                    const result = await context.runMutation(importShardRows, { from: "guest", generation, rows: [row], table: "threads", to: "user" });

                    await context.runMutation(releaseMergeLease, { from: "guest", generation });

                    return result;
                })) as { imported: number };

            const first = await importOnce();

            expect(first.imported).toBe(1);

            const key = `guest:threads:${id}`;

            const written = await markerOf(key);

            expect(written?.expiresAt).toBe(IMPORT_MARKER_EXPIRES_AT);

            // The new account deletes the moved row; the merge stalls and resumes long after.
            await harness.run(async (context: any) => await context.db.delete("threads", id));
            vi.setSystemTime(Date.now() + 31 * DAY);
            await harness.run(async (context: any) => await context.runMutation(purgeExpiredClaims, {}));

            expect(await markerOf(key)).not.toBeNull();

            const resumed = await importOnce();

            expect(resumed.imported).toBe(0);
            expect(await harness.run(async (context: any) => await context.db.get("threads", id))).toBeNull();

            // A marker that did lapse (written while markers still had a time to live) still says the merge wrote the row.
            const lapsed = (await markerOf(key))!;

            await harness.run(async (context: any) => await context.db.patch("idempotencyClaims", lapsed._id, { expiresAt: Date.now() - 1 }));

            const afterLapse = await importOnce();

            expect(afterLapse.imported).toBe(0);
            expect(await harness.run(async (context: any) => await context.db.get("threads", id))).toBeNull();
        } finally {
            harness.close();
            vi.useRealTimers();
        }
    });
});

describe("a merge's unfinished state never lapses", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const claimOf = (harness: ReturnType<typeof lunoraTest>, scope: string, key: string) =>
        harness.run(
            async (context: any) =>
                await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", scope).eq("key", key))
                    .first(),
        ) as Promise<{ expiresAt: number } | null>;

    it("never hands a generation out twice, however long an unfinished merge waits between runs", async () => {
        vi.useFakeTimers({ now: 1_000_000_000, toFake: ["Date"] });

        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const acquire = async () =>
            (await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }))) as { generation: number };

        try {
            const { generation } = await acquire();

            await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "guest", generation }));
            await harness.run(async (context: any) => await context.runMutation(releaseMergeLease, { from: "guest", generation }));

            const lease = await claimOf(harness, MERGE_LEASE_SCOPE, "guest");
            const seen = await claimOf(harness, MERGE_GENERATION_SCOPE, "guest");

            expect(lease?.expiresAt).toBe(IMPORT_MARKER_EXPIRES_AT);
            expect(seen?.expiresAt).toBe(IMPORT_MARKER_EXPIRES_AT);

            // The merge waits more than the old 30-day time to live; the purge runs meanwhile.
            vi.setSystemTime(Date.now() + 31 * DAY);
            await harness.run(async (context: any) => await context.runMutation(purgeExpiredClaims, {}));

            const next = await acquire();

            expect(next.generation).toBe(generation + 1);
            // The older run's generation is still refused on the guest's shard.
            expect(
                await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "guest", generation: generation + 1 })),
            ).toStrictEqual({ current: true });
            expect(await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "guest", generation }))).toStrictEqual({
                current: false,
            });
        } finally {
            harness.close();
            vi.useRealTimers();
        }
    });

    it("restarts a merge whose progress is older than the old 30-day time to live, after a claim purge", async () => {
        vi.useFakeTimers({ now: 1_000_000_000, toFake: ["Date"] });

        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));

            const record = await claimOf(harness, MERGE_PROGRESS_SCOPE, "guest");

            expect(record?.expiresAt).toBe(IMPORT_MARKER_EXPIRES_AT);

            // No job carries the merge on for a month and more; the purge runs meanwhile.
            vi.setSystemTime(Date.now() + 31 * DAY);
            await harness.run(async (context: any) => await context.runMutation(purgeExpiredClaims, {}));
            transport.queued = [];

            expect(await harness.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}))).toStrictEqual({
                dropped: 0,
                resumed: 1,
            });
            expect(transport.queued.map((job) => job.args)).toStrictEqual([{ from: "guest", to: "user" }]);
            expect(await claimOf(harness, MERGE_PROGRESS_SCOPE, "guest")).not.toBeNull();
        } finally {
            harness.close();
            vi.useRealTimers();
        }
    });

    it("keeps a shard's pins-left signal past the old 30-day time to live, until the merge's global step resolves it", async () => {
        vi.useFakeTimers({ now: 1_000_000_000, toFake: ["Date"] });

        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const left = async () => await harness.run(async (context: any) => await context.runMutation(pinsLeftShard, { ownerId: "owner" }));

        try {
            const pin = (await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", {
                    mode: "text",
                    model: "gpt-4o",
                    status: "active",
                    title: "T",
                    updatedAt: 1,
                    userId: "owner",
                });

                return await context.db.insert("threadPins", { createdAt: 1, messageRole: "user", threadId, updatedAt: 1, userId: "collaborator" });
            })) as string;

            await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "owner", generation: 2 }));

            const { digests } = (await harness.run(
                async (context: any) => await context.runQuery(listShardRowsToClear, { from: "owner", table: "threadPins" }),
            )) as { digests: string[] };

            await harness.run(
                async (context: any) =>
                    await context.runMutation(deleteShardRows, { from: "owner", generation: 2, rows: [{ digest: digests[0]!, id: pin }], table: "threadPins" }),
            );

            const signal = await claimOf(harness, MERGE_PINS_LEFT_SCOPE, "owner");

            expect(signal?.expiresAt).toBe(IMPORT_MARKER_EXPIRES_AT);

            // The owner's merge stalls before its global step; a collaborator's merge comes by more than 30 days later.
            vi.setSystemTime(Date.now() + 31 * DAY);
            await harness.run(async (context: any) => await context.runMutation(purgeExpiredClaims, {}));

            expect(await left()).toStrictEqual({ abandoned: false, left: true });

            // The owner's merge resumes with a new run; a superseded delivery's global step does not end the signal, the current one's does.
            await harness.run(async (context: any) => await context.runMutation(noteMergeGeneration, { from: "owner", generation: 3 }));

            expect(await harness.run(async (context: any) => await context.runMutation(resolvePinsLeft, { from: "owner", generation: 2 }))).toStrictEqual({
                fenced: true,
            });
            expect(await left()).toStrictEqual({ abandoned: false, left: true });
            expect(await harness.run(async (context: any) => await context.runMutation(resolvePinsLeft, { from: "owner", generation: 3 }))).toStrictEqual({
                fenced: false,
            });
            expect(await left()).toStrictEqual({ abandoned: false, left: false });
        } finally {
            harness.close();
            vi.useRealTimers();
        }
    });

    it("resolves the guest's own pins-left signal at its global step", async () => {
        const merge = fakeShards({});

        merge.pinsLeft.add("guest");

        let result = await mergeGuestInto(merge.call, REFERENCES, "guest", "user");

        while (result.next !== null) {
            result = await mergeGuestInto(merge.call, REFERENCES, "guest", "user", { resume: result.next });
        }

        expect(merge.pinsLeft.has("guest")).toBe(false);
    });
});

describe("what a finished merge leaves behind", () => {
    const PROCEDURES: Record<string, unknown> = {
        abandonPinsLeft,
        acquireMergeLease,
        beginMergeRun,
        claimHeld,
        claimKey,
        deleteShardRows,
        dropImportMarkersPage,
        dropRowsGoneFromGuest,
        handOverOrganizationContributors,
        importShardRows,
        listRowsMissingOnGuest,
        listShardRowsPage,
        listShardRowsToClear,
        listUnclearedImports,
        noteMergeGeneration,
        releaseKey,
        releaseMergeLease,
        resolvePinsLeft,
    };
    const QUERIES = new Set(["claimHeld", "listRowsMissingOnGuest", "listShardRowsPage", "listShardRowsToClear", "listUnclearedImports"]);

    /** Every merge claim on the shard, by scope. */
    const mergeClaimsOn = async (harness: ReturnType<typeof lunoraTest>) =>
        ((await harness.run(async (context: any) => await context.db.query("idempotencyClaims").take(200))) as { scope: string }[])
            .map((row) => row.scope)
            .filter((scope) => scope.startsWith("guest-merge-"))
            .toSorted((a, b) => a.localeCompare(b));

    it("keeps no merge claim on either shard but the fence, after a run that stopped right after the guest's deletion", async () => {
        const shards = { guest: lunoraTest(schemaWithShardedTables([]) as never), user: lunoraTest(schemaWithShardedTables([]) as never) };
        let cutAfterDeletion = true;
        const call: ShardCall = async (reference, args, shardKey) => {
            const name = reference.__lunoraRef.split(":", 2)[1]!;

            switch (name) {
                // The guest's `user` row is `.global()`, which this harness does not hold: its shard check, and the claims
                // `auth/hooks.ts#deleteMergedGuest` drops with the guest (tested there), on the guest's shard.
                case "deleteMergedGuest": {
                    const left = (await shards.guest.run(async (context: any) => {
                        if (!(await mergeGenerationCurrent(context.db, "guest", args.generation as number))) {
                            return "fenced";
                        }

                        const table = await firstTableWithGuestRows(context, "guest");

                        if (table === null) {
                            await dropPinsLeft(context.db, "guest");
                            await dropMergeGeneration(context.db, "guest");
                        }

                        return table;
                    })) as string | null;

                    if (left === "fenced") {
                        return { deleted: false, fenced: true } as never;
                    }

                    if (left === null) {
                        goneAccounts.add("guest");
                    }

                    return (left === null ? { deleted: true } : { deleted: false, rowsRemain: left }) as never;
                }
                case "listSharedPinRoutesForExport": {
                    return { continueCursor: null, isDone: true, page: [] } as never;
                }
                case "nextSharedPinRoute": {
                    return null as never;
                }
                case "reassignGlobalRows": {
                    return { done: true, reassigned: 0 } as never;
                }
                case "reassignProjectNoteRowsPage":
                case "reassignThreadFollowsPage": {
                    return { hasMore: false, moved: 0 } as never;
                }
                default: {
                    // The run dies between the guest's deletion and its end: the next delivery runs only the end.
                    if (name === "dropImportMarkersPage" && cutAfterDeletion) {
                        cutAfterDeletion = false;

                        throw new Error("the merge job was cut off");
                    }

                    return (await shards[shardKey as keyof typeof shards].run(async (context: any) =>
                        QUERIES.has(name) ? await context.runQuery(PROCEDURES[name], args) : await context.runMutation(PROCEDURES[name], args),
                    )) as never;
                }
            }
        };

        try {
            await shards.guest.run(
                async (context: any) =>
                    await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "a", updatedAt: 1, userId: "guest" }),
            );
            await shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));

            await expect(mergeToEnd(call, "guest", "user")).rejects.toThrow("cut off");
            expect(goneAccounts.has("guest")).toBe(true);
            expect(await mergeClaimsOn(shards.guest)).toStrictEqual([]);

            // The redelivery finds the guest gone: it writes no generation on the guest's shard and runs the end alone.
            await mergeToEnd(call, "guest", "user");

            // A late delivery, and the sweep, after the end: neither writes a claim.
            expect(await mergeGuestInto(call, REFERENCES, "guest", "user")).toStrictEqual({ moved: 0, next: null, superseded: true });
            await shards.user.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}));

            expect(await mergeClaimsOn(shards.guest)).toStrictEqual([]);
            expect(await mergeClaimsOn(shards.user)).toStrictEqual([MERGE_FENCE_SCOPE]);
            expect(await shards.user.run(async (context: any) => await context.db.query("threads").take(5))).toHaveLength(1);
        } finally {
            goneAccounts.delete("guest");
            shards.guest.close();
            shards.user.close();
        }
    });
    it("moves every row of a guest whose `user` row the anonymous plugin deleted before the first run", async () => {
        const shards = { guest: lunoraTest(schemaWithShardedTables([]) as never), user: lunoraTest(schemaWithShardedTables([]) as never) };
        const call: ShardCall = async (reference, args, shardKey) => {
            const name = reference.__lunoraRef.split(":", 2)[1]!;

            switch (name) {
                // `auth/hooks.ts#deleteMergedGuest` for a guest whose row is already gone (tested there): it sends the merge
                // back for a row still on the shard, and ends the guest once the shard is empty.
                case "deleteMergedGuest": {
                    const left = (await shards.guest.run(async (context: any) => {
                        if (!(await mergeGenerationCurrent(context.db, "guest", args.generation as number))) {
                            return "fenced";
                        }

                        const table = await firstTableWithGuestRows(context, "guest");

                        if (table === null) {
                            await dropPinsLeft(context.db, "guest");
                            await dropMergeGeneration(context.db, "guest");
                        }

                        return table;
                    })) as string | null;

                    if (left === "fenced") {
                        return { deleted: false, fenced: true } as never;
                    }

                    return (left === null ? { deleted: false } : { deleted: false, rowsRemain: left }) as never;
                }
                case "listSharedPinRoutesForExport": {
                    return { continueCursor: null, isDone: true, page: [] } as never;
                }
                case "nextSharedPinRoute": {
                    return null as never;
                }
                case "reassignGlobalRows": {
                    return { done: true, reassigned: 0 } as never;
                }
                case "reassignProjectNoteRowsPage":
                case "reassignThreadFollowsPage": {
                    return { hasMore: false, moved: 0 } as never;
                }
                default: {
                    return (await shards[shardKey as keyof typeof shards].run(async (context: any) =>
                        QUERIES.has(name) ? await context.runQuery(PROCEDURES[name], args) : await context.runMutation(PROCEDURES[name], args),
                    )) as never;
                }
            }
        };

        try {
            for (const title of ["a", "b", "c"]) {
                await shards.guest.run(
                    async (context: any) =>
                        await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title, updatedAt: 1, userId: "guest" }),
                );
            }

            await shards.user.run(async (context: any) => await context.runMutation(recordGuestMerge, { from: "guest", to: "user" }));
            // The plugin's `deleteUser`, in the same sign-up request that queued the merge.
            goneAccounts.add("guest");

            await mergeToEnd(call, "guest", "user");

            const moved = (await shards.user.run(async (context: any) => await context.db.query("threads").take(10))) as { title: string; userId: string }[];

            expect(moved.map((row) => row.title).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["a", "b", "c"]);
            expect(moved.every((row) => row.userId === "user")).toBe(true);
            expect(await shards.guest.run(async (context: any) => await context.db.query("threads").take(10))).toStrictEqual([]);
            expect(await mergeClaimsOn(shards.guest)).toStrictEqual([]);
            expect(await mergeClaimsOn(shards.user)).toStrictEqual([MERGE_FENCE_SCOPE]);

            // The merge did finish: a late redelivery still reports it done and writes nothing.
            expect(await mergeGuestInto(call, REFERENCES, "guest", "user")).toStrictEqual({ moved: 0, next: null, superseded: true });
            expect(await mergeClaimsOn(shards.guest)).toStrictEqual([]);
            expect(await mergeClaimsOn(shards.user)).toStrictEqual([MERGE_FENCE_SCOPE]);
        } finally {
            goneAccounts.delete("guest");
            shards.guest.close();
            shards.user.close();
        }
    });
});

describe("the sweep and a finished merge's lease", () => {
    /** A run took the lease, wrote the fence and died before `releaseMergeLease`: its record and lease are left. */
    const finishedRunDiedBeforeRelease = async (harness: ReturnType<typeof lunoraTest>) => {
        await harness.run(async (context: any) => await context.runMutation(acquireMergeLease, { from: "guest", to: "user" }));
        await harness.run(
            async (context: any) =>
                await context.db.insert("idempotencyClaims", {
                    claimedAt: Date.now(),
                    expiresAt: Date.now() + MERGE_FENCE_TTL_MS,
                    key: "guest",
                    scope: MERGE_FENCE_SCOPE,
                    userId: "user",
                }),
        );
    };

    it("drops a finished merge's lapsed lease along with its record", async () => {
        vi.useFakeTimers({ now: 1_000_000_000, toFake: ["Date"] });

        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await finishedRunDiedBeforeRelease(harness);
            expect(await claimKeysOf(harness, MERGE_LEASE_SCOPE)).toStrictEqual(["guest"]);

            // Past the lease and the stall: no run holds the merge any more.
            vi.setSystemTime(Date.now() + MERGE_STALL_MS + 1);

            expect(await harness.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}))).toStrictEqual({
                dropped: 1,
                resumed: 0,
            });
            expect(await claimKeysOf(harness, MERGE_PROGRESS_SCOPE)).toStrictEqual([]);
            expect(await claimKeysOf(harness, MERGE_LEASE_SCOPE)).toStrictEqual([]);
            expect(await claimKeysOf(harness, MERGE_FENCE_SCOPE)).toStrictEqual(["guest"]);
        } finally {
            harness.close();
            vi.useRealTimers();
        }
    });

    it("keeps a finished merge's lease and record while a run still holds the lease", async () => {
        vi.useFakeTimers({ now: 1_000_000_000, toFake: ["Date"] });

        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await finishedRunDiedBeforeRelease(harness);
            // The record is stale, but a run renewed the lease just now.
            vi.setSystemTime(Date.now() + MERGE_STALL_MS + 1);
            await harness.run(async (context: any) => {
                const lease = await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_LEASE_SCOPE).eq("key", "guest"))
                    .first();

                await context.db.patch("idempotencyClaims", lease._id, { result: JSON.stringify({ generation: 1, until: Date.now() + 60_000 }) });
            });

            expect(await harness.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}))).toStrictEqual({
                dropped: 0,
                resumed: 0,
            });
            expect(await claimKeysOf(harness, MERGE_LEASE_SCOPE)).toStrictEqual(["guest"]);
            expect(await claimKeysOf(harness, MERGE_PROGRESS_SCOPE)).toStrictEqual(["guest"]);
        } finally {
            harness.close();
            vi.useRealTimers();
        }
    });
});

describe("the stalled-merge sweep's statement budget", () => {
    const stalledAt = () => Date.now() - MERGE_STALL_MS - 1;

    /** A `.global()` statement counter around `db`: a facade read is one, an insert, patch or delete {@link MERGE_SWEEP_WRITE_STATEMENTS}. */
    const countingDb = (db: any, spent: { count: number }) => {
        const local = new Set(shardLocalTables());

        return new Proxy(db, {
            get(target, key) {
                const value = Reflect.get(target, key);

                if (typeof key === "string" && ["delete", "insert", "patch"].includes(key)) {
                    return async (table: string, ...rest: unknown[]) => {
                        if (!local.has(table)) {
                            spent.count += MERGE_SWEEP_WRITE_STATEMENTS;
                        }

                        return await value.call(target, table, ...rest);
                    };
                }

                if (typeof key === "string" && !local.has(key) && value !== null && typeof value === "object" && "findMany" in value) {
                    return new Proxy(value, {
                        get(facade, method) {
                            const member = Reflect.get(facade, method);

                            return typeof member === "function"
                                ? async (...args: unknown[]) => {
                                      spent.count += 1;

                                      return await member.apply(facade, args);
                                  }
                                : member;
                        },
                    });
                }

                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    };

    /** One pass, with every D1 statement it sends counted (the new account's `user` read included). */
    const countedPass = async (harness: ReturnType<typeof lunoraTest>) => {
        const spent = { count: 0 };
        const reads = destinationReads.count;
        const result = (await harness.run(async (context: any) => {
            const counted = countingDb(context.db, spent);

            return await resumeStalledMerges(Object.create(context, { db: { value: counted } }));
        })) as { dropped: number; resumed: number };

        return { ...result, statements: spent.count + destinationReads.count - reads };
    };

    const seedStalled = async (harness: ReturnType<typeof lunoraTest>, guests: string[]) => {
        await harness.run(async (context: any) => {
            for (const guest of guests) {
                await context.db.insert("idempotencyClaims", {
                    claimedAt: 0,
                    expiresAt: IMPORT_MARKER_EXPIRES_AT,
                    key: guest,
                    result: JSON.stringify({ progress: null, savedAt: stalledAt() }),
                    scope: MERGE_PROGRESS_SCOPE,
                    userId: "user",
                });
            }
        });
    };

    it("keeps a pass of merges into a gone account, the costliest record, within its budget, and the next passes take the rest", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const guests = ["guest-a", "guest-b", "guest-c", "guest-d", "guest-e"];

        try {
            await seedStalled(harness, guests);
            // Each merge's markers and pin-write lease, so every stop ends the most of them.
            await harness.run(async (context: any) => {
                await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "importing", userId: "user" });

                for (const guest of guests) {
                    await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "merging", userId: guest });
                    await context.db.insert("pinWriteLeases", { expiresAt: Date.now() + 60_000, userId: guest });
                }
            });
            goneAccounts.add("user");

            const perPass = Math.floor((MERGE_SWEEP_STATEMENTS - MERGE_SWEEP_CENSUS_STATEMENTS) / MERGE_SWEEP_RECORD_STATEMENTS);
            let dropped = 0;

            for (const pass of guests.keys()) {
                if (dropped === guests.length) {
                    break;
                }

                expect(pass).toBeLessThan(guests.length);

                const result = await countedPass(harness);

                expect(result.statements).toBeLessThanOrEqual(MERGE_SWEEP_STATEMENTS);
                expect(result.dropped).toBeGreaterThan(0);
                expect(result.dropped).toBeLessThanOrEqual(perPass);
                dropped += result.dropped;
            }

            expect(dropped).toBe(guests.length);
            expect(await progressRecordOf(harness, "guest-e")).toBeNull();
        } finally {
            goneAccounts.delete("user");
            harness.close();
        }
    });

    it("keeps a pass that restarts merges, its census note included, within its budget", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const guests = Array.from({ length: 12 }, (_, index) => `guest-${String(index).padStart(2, "0")}`);

        try {
            await seedStalled(harness, guests);
            transport.queued = [];

            let resumed = 0;

            for (const pass of guests.keys()) {
                if (resumed === guests.length) {
                    break;
                }

                expect(pass).toBeLessThan(guests.length);

                const result = await countedPass(harness);

                expect(result.statements).toBeLessThanOrEqual(MERGE_SWEEP_STATEMENTS);
                expect(result.resumed).toBeGreaterThan(0);
                resumed += result.resumed;
            }

            // Each stalled merge restarted once: a pass's cursor never skips a record nor takes one twice.
            expect(resumed).toBe(guests.length);
            expect(transport.queued.map((job) => String(job.args.from)).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(guests);
        } finally {
            harness.close();
        }
    });
});

describe("importShardRows for the organization ledger", () => {
    it("moves every guest organization row, holding the older ones out of the view where the guest's entry did not become the new account's", async () => {
        const now = 10 * ORGANIZATION_RECORD_LATE_MS;
        const harness = lunoraTest(schemaWithShardedTables(["shardActivity"]) as never, { now } as never);
        const row = (id: string, at: number) => {
            return { _id: id, at, costMicrodollars: 100, organizationId: "org-1", projectKey: "p", replyKey: id, tokens: 1, userId: "guest" };
        };

        try {
            // No contributor entry for the guest yet (its reconcile has not run): before, the old row was skipped and deleted with the guest.
            const { moved, result } = await harness.run(async (context: any) => {
                const imported = await asLeaseHolder(context, importShardRows, {
                    rows: [row("old", now - ORGANIZATION_RECORD_LATE_MS - 1), row("recent", now - ORGANIZATION_RECORD_LATE_MS)],
                    table: "usageOrganizationReplies",
                    to: "user",
                });

                return { moved: await context.db.query("usageOrganizationReplies").take(10), result: imported };
            });

            expect(moved.map((entry: { heldFrom?: string; replyKey: string; userId: string }) => [entry.replyKey, entry.userId, entry.heldFrom])).toEqual([
                ["old", "user", "guest"],
                ["recent", "user", undefined],
            ]);
            expect(result).toStrictEqual({ fenced: false, held: 1, imported: 2, present: ["old", "recent"] });
        } finally {
            harness.close();
        }
    });
});

describe("importShardRows over a row copied before import markers", () => {
    it("confirms none of the guest's row it did not write, so the clear keeps a guest edit made after the old copy", async () => {
        const now = 10 * ORGANIZATION_RECORD_LATE_MS;
        const harness = lunoraTest(schemaWithShardedTables(["shardActivity"]) as never, { now } as never);
        const row = (costMicrodollars: number) => {
            return { _id: "r", at: now - 1, costMicrodollars, organizationId: "org-1", projectKey: "p", replyKey: "r", tokens: 1, userId: "guest" };
        };

        try {
            const { edited, kept, same } = await harness.run(async (context: any) => {
                await asLeaseHolder(context, importShardRows, { rows: [row(100)], table: "usageOrganizationReplies" });

                // The merge code before markers copied it: no marker says this merge wrote it.
                const marker = await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", IMPORT_MARKER_SCOPE))
                    .first();

                await context.db.delete("idempotencyClaims", marker._id);

                return {
                    edited: await asLeaseHolder(context, importShardRows, { rows: [row(200)], table: "usageOrganizationReplies" }),
                    kept: await context.db.get("usageOrganizationReplies", "r"),
                    same: await asLeaseHolder(context, importShardRows, { rows: [row(100)], table: "usageOrganizationReplies" }),
                };
            });

            // The guest's edit is not on the new shard: its row is not confirmed, so the guest's shard keeps it.
            expect(edited).toStrictEqual({ fenced: false, held: 0, imported: 0, kept: ["r"], present: [] });
            expect(kept).toMatchObject({ costMicrodollars: 100, userId: "user" });
            // The same content as the copy is the guest's row already there: confirmed.
            expect(same).toStrictEqual({ fenced: false, held: 0, imported: 0, present: ["r"] });
        } finally {
            harness.close();
        }
    });
});

describe("the clear's re-import of an organization ledger row", () => {
    const now = 10 * ORGANIZATION_RECORD_LATE_MS;
    const row = (id: string, at: number) => {
        return { _id: id, at, costMicrodollars: 100, organizationId: "org-1", projectKey: "p", replyKey: id, tokens: 1, userId: "guest" };
    };
    const heldOf = async (context: any) =>
        ((await context.db.query("usageOrganizationReplies").take(10)) as { heldFrom?: string; replyKey: string }[]).map((entry) => [
            entry.replyKey,
            entry.heldFrom,
        ]);

    it("never holds a row the copy brought in counted, though it has aged past the late window since", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never, { now } as never);

        try {
            const after = await harness.run(async (context: any) => {
                await asLeaseHolder(context, importShardRows, { rows: [row("r", now - 1)], table: "usageOrganizationReplies" });
                // The clear reads it again as it is now: past the late window, with no entry of the guest's handed over.
                await asLeaseHolder(context, importShardRows, { rows: [row("r", now - ORGANIZATION_RECORD_LATE_MS - 1)], table: "usageOrganizationReplies" });

                return await heldOf(context);
            });

            expect(after).toStrictEqual([["r", undefined]]);
        } finally {
            harness.close();
        }
    });

    it("keeps a row the copy held held, though the guest's entry was handed over since", async () => {
        const harness = lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never, { now } as never);
        const old = now - ORGANIZATION_RECORD_LATE_MS - 1;

        try {
            const after = await harness.run(async (context: any) => {
                await asLeaseHolder(context, importShardRows, { rows: [row("r", old)], table: "usageOrganizationReplies" });
                await context.db.insert("usageOrganizationContributors", {
                    cohort: 2,
                    createdAt: 1,
                    mergedFrom: "guest",
                    organizationId: "org-1",
                    userId: "user",
                });
                await asLeaseHolder(context, importShardRows, { rows: [row("r", old)], table: "usageOrganizationReplies" });

                return await heldOf(context);
            });

            expect(after).toStrictEqual([["r", "guest"]]);
        } finally {
            harness.close();
        }
    });
});

describe("merging a guest's organization usage", () => {
    const now = 10 * ORGANIZATION_RECORD_LATE_MS;
    const harness = () => lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never, { now } as never);
    const ledgerRow = (id: string, at: number) => {
        return { _id: id, at, costMicrodollars: 100, organizationId: "org-1", projectKey: "p", replyKey: id, tokens: 1, userId: "guest" };
    };
    const old = now - ORGANIZATION_RECORD_LATE_MS - 1;
    const recent = now - 1;

    /** Hand-over, the copy of the guest's ledger rows (passed in, as the guest's shard would page them), then the global re-point. */
    const merge = async (run: ReturnType<typeof harness>, rows: Record<string, unknown>[]) => {
        await run.run(async (context: any) => await asLeaseHolder(context, handOverOrganizationContributors, { to: "user" }));
        await run.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows, table: "usageOrganizationReplies", to: "user" }));
        await run.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows, { to: "user" }));

        return await run.run(async (context: any) => {
            const entries = await context.db.usageOrganizationContributors.findMany({ where: { organizationId: "org-1" } });
            const ledger = await context.db.usageOrganizationReplies.findMany({ where: { organizationId: "org-1", userId: "user" } });

            return {
                entries: entries.page.map((entry: any) => [entry.userId, entry.cohort, entry.mergedFrom]),
                // A held row (`heldFrom`) is the account's record, outside the view.
                ledger: ledger.page
                    .map((row: any) => (typeof row.heldFrom === "string" ? `${String(row.replyKey)} (held)` : (row.replyKey as string)))
                    .toSorted((a: string, b: string) => a.localeCompare(b)),
            };
        });
    };

    it("keeps the guest's cohort and every ledger row with it, so a contributor is never left without the usage its weeks counted", async () => {
        const run = harness();

        try {
            await run.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 2, createdAt: old, organizationId: "org-1", userId: "guest" });
            });

            // Only rows past the late window: before, none moved, and the new account sat in the guest's cohort with no activity.
            const after = await merge(run, [ledgerRow("closed-a", old), ledgerRow("closed-b", old - 1)]);

            expect(after.entries).toStrictEqual([["user", 2, undefined]]);
            expect(after.ledger).toStrictEqual(["closed-a", "closed-b"]);
        } finally {
            run.close();
        }
    });

    it("keeps the new account's own entry where both are contributors, and holds the guest's rows of weeks the view may show", async () => {
        const run = harness();

        try {
            await run.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 0, createdAt: old, organizationId: "org-1", userId: "guest" });
                await context.db.insert("usageOrganizationContributors", { cohort: 3, createdAt: old, organizationId: "org-1", userId: "user" });
            });

            const after = await merge(run, [ledgerRow("closed", old), ledgerRow("open", recent)]);

            // The new account's closed weeks stay in its cohort, and the guest's closed rows join none: no released cell changes by them.
            expect(after.entries).toStrictEqual([["user", 3, undefined]]);
            expect(after.ledger).toStrictEqual(["closed (held)", "open"]);
        } finally {
            run.close();
        }
    });

    it("drops the guest's entry where the new account has ledger rows under the organization but no entry yet", async () => {
        const run = harness();

        try {
            await run.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 1, createdAt: old, organizationId: "org-1", userId: "guest" });
                await context.db.insert("usageOrganizationReplies", {
                    at: old,
                    costMicrodollars: 100,
                    organizationId: "org-1",
                    projectKey: "p",
                    replyKey: "own",
                    tokens: 1,
                    userId: "user",
                });
            });

            const after = await merge(run, [ledgerRow("closed", old)]);

            expect(after.entries).toStrictEqual([]);
            expect(after.ledger).toStrictEqual(["closed (held)", "own"]);
        } finally {
            run.close();
        }
    });

    it("is safe to run twice: the second hand-over finds nothing of the guest's, and the cohort keeps its rows", async () => {
        const run = harness();

        try {
            await run.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 2, createdAt: old, organizationId: "org-1", userId: "guest" });
            });

            await merge(run, [ledgerRow("closed", old)]);
            const again = await merge(run, []);

            expect(again.entries).toStrictEqual([["user", 2, undefined]]);
            expect(again.ledger).toStrictEqual(["closed"]);
        } finally {
            run.close();
        }
    });
});

describe("an organization contributor entry handed over by a merge", () => {
    const now = 10 * ORGANIZATION_RECORD_LATE_MS;
    const harness = () => lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never, { now } as never);
    const entries = async (run: ReturnType<typeof harness>) =>
        await run.run(async (context: any) => {
            const { page } = await context.db.usageOrganizationContributors.findMany({ where: { organizationId: "org-1" } });

            return page.map((entry: any) => [entry.userId, entry.cohort, entry.mergedFrom]);
        });

    it("survives a reconcile while the copy has not brought its rows yet, and goes at the merge's end when none came", async () => {
        const run = harness();

        try {
            // A stale entry: the guest's rows are gone (pruned), and its reconcile has not run.
            await run.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 2, createdAt: 1, organizationId: "org-1", userId: "guest" });
            });
            await run.run(async (context: any) => await asLeaseHolder(context, handOverOrganizationContributors, { to: "user" }));
            // A prune on the new account's shard between two copy pages reconciles it.
            await run.run(async (context: any) => await context.runMutation(reconcileOrganizationContributor, { organizationId: "org-1", userId: "user" }));

            expect(await entries(run)).toStrictEqual([["user", 2, "guest"]]);

            await run.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows, { to: "user" }));

            // No ledger row reached the new account: no member sits in the cohort with no usage.
            expect(await entries(run)).toStrictEqual([]);
        } finally {
            run.close();
        }
    });
});

describe("a guest entry the new account's own entry outranks", () => {
    const harness = () => lunoraTest(schemaWithShardedTables([...Object.keys(GLOBAL_USER_COLUMNS), "shardActivity"]) as never);
    const entries = async (run: ReturnType<typeof harness>) =>
        await run.run(async (context: any) => {
            const { page } = await context.db.usageOrganizationContributors.findMany({ where: { organizationId: "org-1" } });

            return page.map((entry: any) => [entry.userId, entry.cohort, entry.mergedFrom]).toSorted((a: string[], b: string[]) => a[0]!.localeCompare(b[0]!));
        });

    it("stays the guest's, marked, until the guest's shard is empty: their cohort is withheld and they are not booked again meanwhile", async () => {
        const run = harness();

        try {
            await run.run(async (context: any) => {
                await context.db.insert("usageOrganizationContributors", { cohort: 0, createdAt: 1, organizationId: "org-1", userId: "guest" });
                await context.db.insert("usageOrganizationContributors", { cohort: 3, createdAt: 1, organizationId: "org-1", userId: "user" });
            });
            await run.run(async (context: any) => await asLeaseHolder(context, handOverOrganizationContributors, { to: "user" }));

            expect(await entries(run)).toStrictEqual([
                ["guest", 0, "guest"],
                ["user", 3, undefined],
            ]);

            // Rows still on the guest's shard: the global step leaves the mark while the merge could not empty it.
            await run.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows, { guestDrained: false, to: "user" }));

            expect(await entries(run)).toHaveLength(2);

            await run.run(async (context: any) => await asLeaseHolder(context, reassignGlobalRows, { to: "user" }));

            expect(await entries(run)).toStrictEqual([["user", 3, undefined]]);
        } finally {
            run.close();
        }
    });
});

describe("a merge that stops for good", () => {
    const guestMayPin = async (harness: ReturnType<typeof lunoraTest>) =>
        !((await harness.run(async (context: any) => await isAccountMoving(context, "guest", Date.now()))) as boolean);

    it("ends its markers at the run cap and drops its lease and record, so the guest pins again", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await beginRunOf(harness);
            expect(await guestMayPin(harness)).toBe(false);

            await expect(
                mergeGuestInto(
                    async (reference, args) => {
                        const name = reference.__lunoraRef.split(":", 2)[1]!;
                        const procedures: Record<string, unknown> = { acquireMergeLease, releaseMergeLease, stopMergeKeepingGuest };

                        if (procedures[name] === undefined) {
                            // The guest's shard (`abandonPinsLeft`) is not this harness's.
                            return null as never;
                        }

                        return (await harness.run(async (context: any) => {
                            const result = await context.runMutation(procedures[name], args);

                            // The record has reached the cap: this run is the one past it.
                            return name === "acquireMergeLease"
                                ? { ...(result as object), saved: { cursor: null, moved: 0, phase: "copy", run: MAX_MERGE_RUNS, table: "threads" } }
                                : result;
                        })) as never;
                    },
                    REFERENCES,
                    "guest",
                    "user",
                ),
            ).rejects.toThrow(`did not finish in ${String(MAX_MERGE_RUNS)} runs`);

            expect(await movesOf(harness, "guest")).toStrictEqual([]);
            expect(await movesOf(harness, "user")).toStrictEqual([]);
            expect(await guestMayPin(harness)).toBe(true);
            expect(await claimKeysOf(harness, MERGE_LEASE_SCOPE)).toStrictEqual([]);
            expect(await progressRecordOf(harness, "guest")).toBeNull();
            expect(await claimKeysOf(harness, MERGE_FENCE_SCOPE)).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("ends the markers of a record the sweep drops past the run cap, keeping the guest", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        transport.queued = [];

        try {
            await beginRunOf(harness);
            // The last run saved its progress at the cap, then its job ran out of redeliveries: the markers are still live.
            await harness.run(async (context: any) => {
                const record = await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", MERGE_PROGRESS_SCOPE).eq("key", "guest"))
                    .first();

                await context.db.patch("idempotencyClaims", record._id, {
                    result: JSON.stringify({
                        progress: { cursor: null, moved: 0, phase: "copy", run: MAX_MERGE_RUNS, table: "threads" },
                        savedAt: Date.now() - MERGE_STALL_MS - 1,
                    }),
                });
            });
            expect(await guestMayPin(harness)).toBe(false);

            expect(await harness.run(async (context: any) => await context.runMutation(resumeStalledGuestMerges, {}))).toMatchObject({
                dropped: 1,
                resumed: 0,
            });
            expect(await movesOf(harness, "guest")).toStrictEqual([]);
            expect(await movesOf(harness, "user")).toStrictEqual([]);
            expect(await guestMayPin(harness)).toBe(true);
            expect(await progressRecordOf(harness, "guest")).toBeNull();
            expect(await claimKeysOf(harness, MERGE_LEASE_SCOPE)).toStrictEqual([]);
            expect(transport.queued.map((job) => [job.ref.__lunoraRef, job.args])).toStrictEqual([["lib_account_merge:abandonPinsLeft", { from: "guest" }]]);
        } finally {
            transport.queued = [];
            harness.close();
        }
    });

    it("stops before its first step on a store every user shares, keeping the guest and its rows and never fencing itself done", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        const PROCEDURES: Record<string, { fn: unknown; kind: "mutation" | "query" }> = {
            abandonPinsLeft: { fn: abandonPinsLeft, kind: "mutation" },
            acquireMergeLease: { fn: acquireMergeLease, kind: "mutation" },
            beginMergeRun: { fn: beginMergeRun, kind: "mutation" },
            handOverOrganizationContributors: { fn: handOverOrganizationContributors, kind: "mutation" },
            listShardRowsPage: { fn: listShardRowsPage, kind: "query" },
            noteMergeGeneration: { fn: noteMergeGeneration, kind: "mutation" },
            releaseMergeLease: { fn: releaseMergeLease, kind: "mutation" },
            stopMergeKeepingGuest: { fn: stopMergeKeepingGuest, kind: "mutation" },
        };
        const made: string[] = [];

        try {
            const threadId = await harness.run(
                async (context: any) =>
                    await context.db.insert("threads", {
                        mode: "text",
                        model: "gpt-4o",
                        status: "active",
                        title: "the guest's",
                        updatedAt: 1,
                        userId: "guest",
                    }),
            );

            // Live from an earlier run's start, as a merge that began before the store was shared would leave them.
            await harness.run(async (context: any) => {
                await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "merging", userId: "guest" });
            });

            // `SHARD_ROUTING=off`: every call, the guest's included, lands on `__root__`.
            const result = await mergeGuestInto(
                async (reference, args) => {
                    const name = reference.__lunoraRef.split(":", 2)[1]!;
                    const procedure = PROCEDURES[name];

                    made.push(name);

                    if (procedure === undefined) {
                        throw new Error(`${name} must not run on a shared store`);
                    }

                    return (await runInShard(
                        "__root__",
                        async () =>
                            await harness.run(async (context: any) =>
                                procedure.kind === "query" ? await context.runQuery(procedure.fn, args) : await context.runMutation(procedure.fn, args),
                            ),
                    )) as never;
                },
                REFERENCES,
                "guest",
                "user",
            );

            expect(result).toStrictEqual({ moved: 0, next: null, stopped: true });
            expect(made).toStrictEqual(["acquireMergeLease", "noteMergeGeneration", "stopMergeKeepingGuest", "releaseMergeLease", "abandonPinsLeft"]);
            expect(await claimKeysOf(harness, MERGE_FENCE_SCOPE)).toStrictEqual([]);
            expect(await claimKeysOf(harness, MERGE_GENERATION_SCOPE)).toStrictEqual([]);
            expect(await progressRecordOf(harness, "guest")).toBeNull();
            expect(await movesOf(harness, "guest")).toStrictEqual([]);
            expect(await harness.run(async (context: any) => await context.db.get("threads", threadId))).toMatchObject({ userId: "guest" });
        } finally {
            harness.close();
        }
    });
});

describe("guest merge: memories the account deleted or retired while the merge copied them", () => {
    const vector = Array.from({ length: 768 }, (_, index) => index / 768);
    let harness: ReturnType<typeof lunoraTest>;

    /** A guest memory row; `supersededBy` makes it an older version of that row. */
    const guest = (id: string, supersededBy?: string, embeddingId?: string): Row => {
        return {
            _id: id,
            memory: `fact ${id}`,
            type: "preference",
            userId: "guest",
            ...(supersededBy !== undefined && { retiredReason: "revised", supersededBy }),
            ...(embeddingId !== undefined && { embeddingId }),
        };
    };
    /** Ids for guest rows that this shard does not hold yet. */
    const freshIds = async (count: number): Promise<string[]> =>
        await harness.run(async (context: any) => {
            const ids: string[] = [];

            for (let index = 0; index < count; index += 1) {
                ids.push(await context.db.insert("memories", { memory: "x", type: "preference", userId: "guest" }));
            }

            for (const id of ids) {
                await context.db.delete("memories", id);
            }

            return ids;
        });
    /** Ids for guest vectors that this shard does not hold yet. */
    const freshVectorIds = async (count: number): Promise<string[]> =>
        await harness.run(async (context: any) => {
            const ids: string[] = [];

            for (let index = 0; index < count; index += 1) {
                ids.push(await context.db.insert("embeddings_768", { model: "m", table: "memories", userId: "guest", vector }));
            }

            for (const id of ids) {
                await context.db.delete("embeddings_768", id);
            }

            return ids;
        });
    /** A vector the copy of the embeddings tables brought in, before the memories. */
    const copyVector = async () =>
        await harness.run(async (context: any) => await context.db.insert("embeddings_768", { model: "m", table: "memories", userId: "user", vector }));
    const importMemories = async (rows: Row[]) =>
        (await harness.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows, table: "memories" }))) as {
            imported: number;
            present: string[];
        };
    const deleteOnNewShard = async (id: string) =>
        await harness.run(async (context: any) => await deleteMemoryRows(context, [await context.db.get("memories", id)], "user"));
    /** The cleanup jobs, each record worked to its end. */
    const drainCleanups = async () => {
        for (let round = 0; round < 50; round += 1) {
            const records = (await harness.run(async (context: any) => await context.db.query("memoryCleanups").collect())) as { _id: string }[];

            if (records.length === 0) {
                return;
            }

            for (const record of records) {
                await harness.run(async (context: any) => await context.runMutation(stepMemoryCleanup, { cleanupId: record._id }));
            }
        }

        throw new Error("the cleanup records did not drain");
    };
    const existing = async (table: string, ids: string[]) =>
        await harness.run(async (context: any) => {
            const rows = await Promise.all(ids.map(async (id) => await context.db.get(table, id)));

            return rows.filter(Boolean).length;
        });

    beforeEach(() => {
        harness = lunoraTest(schemaWithShardedTables([]) as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("starts the scope-key walk over when a memory with a vector lands, after its vector did", async () => {
        const [id] = await freshIds(1);
        const vectorId = await copyVector();

        // A walk that finished between the vectors' step and the memories' step.
        await harness.run(
            async (context: any) =>
                await context.db.insert("idempotencyClaims", {
                    claimedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                    key: "user",
                    result: "done",
                    scope: SCOPE_CLAIM,
                    userId: "user",
                }),
        );
        await importMemories([guest(id!, undefined, vectorId)]);

        await expect(harness.run(async (context: any) => await isMemoryVectorScopeDone(context, "user"))).resolves.toBe(false);
    });

    it("copies none of its older versions that arrive later, nor their vectors, and erases those already copied", async () => {
        const [aId, bId, cId, dId] = await freshIds(4);
        // The guest's chain, oldest first: A was superseded by B, B by the current memory C; D points at B too.
        const [a, b, c, d] = [guest(aId!, bId, await copyVector()), guest(bId!, cId, await copyVector()), guest(cId!), guest(dId!, bId, await copyVector())];

        // The copy reaches A and C first (a reflection merge can point a row at an older one, so the order is not the chain's).
        await importMemories([a, c]);
        // The person deletes C: nothing on this shard points at it yet.
        await deleteOnNewShard(c._id);

        // B arrives, pointing at the deleted C, and D after it, pointing at B: neither is copied, and A goes with B.
        const result = await importMemories([b, d]);

        expect(result.imported).toBe(0);
        expect(result.present).toStrictEqual([b._id, d._id]);

        await drainCleanups();

        expect(await existing("memories", [a._id, b._id, c._id, d._id])).toBe(0);
        expect(
            await existing(
                "embeddings_768",
                [a, b, d].map((row) => row["embeddingId"] as string),
            ),
        ).toBe(0);
        // A repeat of the page copies nothing either.
        const repeat = await importMemories([b, d]);

        expect(repeat.imported).toBe(0);
    });

    /** The account's memory vectors all keyed: the scope-key walk's claim marked done, as a finished walk leaves it. */
    const markScopeWalkDone = async () =>
        await harness.run(
            async (context: any) =>
                await context.db.insert("idempotencyClaims", {
                    claimedAt: 1,
                    expiresAt: Number.MAX_SAFE_INTEGER,
                    key: "user",
                    result: "done",
                    scope: SCOPE_CLAIM,
                    userId: "user",
                }),
        );
    const scopeWalkDone = async () => (await harness.run(async (context: any) => await isMemoryVectorScopeDone(context, "user"))) as boolean;

    it("keeps the key a moved memory vector's copy held, and starts the account's scope-key walk over", async () => {
        const [keyless, keyed, other] = await freshVectorIds(3);
        const vectorRow = (id: string, extra: Record<string, unknown>): Row => {
            return { model: "m", model_table_userId: "m|x|guest", userId: "guest", vector, ...extra, _id: id };
        };

        await markScopeWalkDone();

        const moved = (await harness.run(
            async (context: any) =>
                await asLeaseHolder(context, importShardRows, {
                    rows: [
                        vectorRow(keyless!, { table: "memories" }),
                        vectorRow(keyed!, { memory_scope: "b:somebot", table: "memories" }),
                        vectorRow(other!, { table: "knowledgeChunks" }),
                    ],
                    table: "embeddings_768",
                }),
        )) as { imported: number };

        expect(moved.imported).toBe(3);

        const read = async (id: string) => (await harness.run(async (context: any) => await context.db.get("embeddings_768", id))) as Row;

        // A guest's bot memory keeps its bot's key; a keyless copy stays keyless until the walk keys it from its memory row.
        expect(await read(keyless!)).not.toHaveProperty("memory_scope");
        expect(await read(keyed!)).toMatchObject({ memory_scope: "b:somebot", userId: "user" });
        expect(await read(other!)).not.toHaveProperty("memory_scope");
        await expect(scopeWalkDone()).resolves.toBe(false);
    });

    it("leaves the scope-key walk done when the vectors it moves are no memory's", async () => {
        const [other] = await freshVectorIds(1);

        await markScopeWalkDone();
        await harness.run(
            async (context: any) =>
                await asLeaseHolder(context, importShardRows, {
                    rows: [{ _id: other!, model: "m", model_table_userId: "m|x|guest", table: "knowledgeChunks", userId: "guest", vector }],
                    table: "embeddings_768",
                }),
        );

        await expect(scopeWalkDone()).resolves.toBe(true);
    });

    describe("a memory vector's owner key", () => {
        const GUEST_KEY = "m|memories|guest";
        const OWNER_KEY = "m|memories|user";

        /** An id of `embeddings_1024` this shard does not hold yet. */
        const freshVector1024Id = async (): Promise<string> =>
            await harness.run(async (context: any) => {
                const id = await context.db.insert("embeddings_1024", { model: "m", table: "memories", userId: "guest", vector });

                await context.db.delete("embeddings_1024", id);

                return id as string;
            });
        const guestVector = (id: string): Row => {
            return { _id: id, memory_scope: "u", model: "m", model_table_userId: GUEST_KEY, table: "memories", userId: "guest", vector };
        };
        const importVector = async (row: Row) =>
            (await harness.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [row], table: "embeddings_1024" }))) as {
                imported: number;
            };
        const takeBack = async (id: string) =>
            (await harness.run(async (context: any) => await asLeaseHolder(context, dropRowsGoneFromGuest, { ids: [id], table: "embeddings_1024" }))) as {
                dropped: number;
            };
        const patchCopy = async (id: string, fields: Record<string, unknown>) =>
            await harness.run(async (context: any) => await context.db.patch("embeddings_1024", id, fields));
        const copyOf = async (id: string) => (await harness.run(async (context: any) => await context.db.get("embeddings_1024", id))) as Row | null;
        const markerResultOf = async (id: string) =>
            (
                (await harness.run(
                    async (context: any) =>
                        await context.db
                            .query("idempotencyClaims")
                            .withIndex("by_scope_key", (q: any) => q.eq("scope", IMPORT_MARKER_SCOPE).eq("key", `guest:embeddings_1024:${id}`))
                            .first(),
                )) as { result: string }
            ).result;

        it("is written with the copy, and a repair that corrects it to the account's is no edit: the guest's delete still takes the copy back", async () => {
            const id = await freshVector1024Id();

            const imported = await importVector(guestVector(id));

            expect(imported.imported).toBe(1);
            expect(await copyOf(id)).toMatchObject({ model_table_userId: GUEST_KEY });

            // The memory read-back's repair on the new shard (`patchMemoryVectorKeys`).
            await patchCopy(id, { model_table_userId: OWNER_KEY });

            const taken = await takeBack(id);

            expect(taken.dropped).toBe(1);
            expect(await copyOf(id)).toBeNull();
        });

        it("still counts an edit of the copy's other content: the guest's delete leaves it", async () => {
            const id = await freshVector1024Id();

            await importVector(guestVector(id));
            await patchCopy(id, { memory_scope: "b:somebot", model_table_userId: OWNER_KEY });

            const taken = await takeBack(id);

            expect(taken.dropped).toBe(0);
            expect(await copyOf(id)).not.toBeNull();
        });

        it("accepts an import marker recorded before the key was derived: it held the digest of the whole row", async () => {
            const id = await freshVector1024Id();

            await importVector(guestVector(id));

            const copy = (await copyOf(id)) as Row;
            const legacy = await legacyRowDigest(copy);

            expect(legacy).not.toBe(await markerResultOf(id));

            // Rewritten as the code before the change left it.
            await harness.run(async (context: any) => {
                const marker = await context.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", IMPORT_MARKER_SCOPE).eq("key", `guest:embeddings_1024:${id}`))
                    .first();

                await context.db.patch("idempotencyClaims", marker._id, { result: legacy });
            });

            const taken = await takeBack(id);

            expect(taken.dropped).toBe(1);
        });

        it("keeps the account's corrected key when the merge writes the guest's row over an unchanged copy", async () => {
            const id = await freshVector1024Id();

            await importVector(guestVector(id));
            await patchCopy(id, { model_table_userId: OWNER_KEY });

            // The guest's row changed after the copy (its scope), and the copy is still what the merge wrote: it is replaced, the key is the new shard's.
            const again = await importVector({ ...guestVector(id), memory_scope: "p:project" });

            expect(again.imported).toBe(0);
            expect(await copyOf(id)).toMatchObject({ memory_scope: "p:project", model_table_userId: OWNER_KEY });
        });
    });

    it("takes a row it does not copy out of a digest already on the shard", async () => {
        const [olderId, newerId] = await freshIds(2);

        await importMemories([guest(newerId!)]);

        const digestId = await harness.run(
            async (context: any) =>
                await context.db.insert("memoryDigests", {
                    createdAt: Date.now(),
                    learned: [{ memory: `fact ${olderId}`, memoryId: olderId, type: "preference" }],
                    localDay: "2026-11-28",
                    stats: { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 1, promoted: 0, retired: 0 },
                    summary: `Learned fact ${olderId}.`,
                    userId: "user",
                }),
        );

        await deleteOnNewShard(newerId!);
        await importMemories([guest(olderId!, newerId)]);
        await drainCleanups();

        expect(await harness.run(async (context: any) => await context.db.get("memoryDigests", digestId))).toBeNull();
    });

    it("copies a guest digest after the memories without the entries of rows it did not copy, and keeps only the summaries not written from one", async () => {
        const [keptId, olderId, newerId] = await freshIds(3);
        // `sources` `null`: a digest saved before its sources were stored.
        const digest = (id: string, learned: string[], summary: string, sources: string[] | null = learned): Row => {
            return {
                _id: id,
                createdAt: 1,
                learned: learned.map((memoryId) => {
                    return { memory: `fact ${memoryId}`, memoryId, type: "preference" };
                }),
                localDay: "2026-11-28",
                ...(sources !== null && { sourceIds: sources }),
                stats: { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 1, promoted: 0, retired: 0 },
                summary,
                userId: "guest",
            };
        };
        const [quotingId, otherId, mergedId, legacyId] = await harness.run(async (context: any) => {
            const made: string[] = [];

            for (let index = 0; index < 4; index += 1) {
                made.push(await context.db.insert("memoryDigests", digest("x", [], "x") as never));
            }

            for (const id of made) {
                await context.db.delete("memoryDigests", id);
            }

            return made;
        });

        // The tables go in order: the memories first, with one row skipped, then the digests.
        await importMemories([guest(keptId!), guest(newerId!)]);
        await deleteOnNewShard(newerId!);
        await importMemories([guest(olderId!, newerId)]);
        // The skip's cleanup record is armed at once, so it runs before the digests arrive.
        await drainCleanups();

        const digests = [
            digest(quotingId!, [olderId!, keptId!], `Learned fact ${olderId}.`),
            digest(otherId!, [keptId!], "Learned a kept fact."),
            // Quotes the older version it does not list: a merge put it in the summary.
            digest(mergedId!, [keptId!], `Merged fact ${olderId}.`, [keptId!, olderId!]),
            digest(legacyId!, [keptId!], "Learned a kept fact, long ago.", null),
        ];
        const copy = (await harness.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: digests, table: "memoryDigests" }))) as {
            imported: number;
        };

        await drainCleanups();

        const [quoting, other, merged, legacy] = await harness.run(
            async (context: any) => await Promise.all([quotingId, otherId, mergedId, legacyId].map((id) => context.db.get("memoryDigests", id))),
        );

        expect(copy.imported).toBe(4);
        expect(quoting.learned.map((entry: { memoryId: string }) => entry.memoryId)).toStrictEqual([keptId]);
        expect(quoting.summary).toBe("");
        expect(other.summary).toBe("Learned a kept fact.");
        // Copied with its sources, so a later delete on the account still knows what it quotes.
        expect(other.sourceIds).toStrictEqual([keptId]);
        expect(merged.learned.map((entry: { memoryId: string }) => entry.memoryId)).toStrictEqual([keptId]);
        expect(merged.summary).toBe("");
        // No sources to go by: a guest digest saved without them is always copied without its summary.
        expect(legacy.summary).toBe("");
    });

    /** A guest digest of no learned entries; `sourceIds` absent is one saved before sources were stored. */
    const sourcedDigest = (id: string, sourceIds: string[] | undefined, summary: string): Row => {
        return {
            _id: id,
            createdAt: 1,
            learned: [],
            localDay: "2026-11-28",
            ...(sourceIds !== undefined && { sourceIds }),
            stats: { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 1, promoted: 0, retired: 0 },
            summary,
            userId: "guest",
        };
    };
    /** Ids for guest digests this shard does not hold yet. */
    const freshDigestIds = async (count: number): Promise<string[]> =>
        await harness.run(async (context: any) => {
            const made: string[] = [];

            for (let index = 0; index < count; index += 1) {
                made.push(await context.db.insert("memoryDigests", sourcedDigest("x", [], "x") as never));
            }

            for (const id of made) {
                await context.db.delete("memoryDigests", id);
            }

            return made;
        });
    /** Imports one page of digests, recording every memory the import reads; resolves the summaries as copied. */
    const importDigestsReading = async (rows: Row[]): Promise<{ reads: string[]; summaries: string[] }> => {
        const reads: string[] = [];

        await harness.run(async (context: any) => {
            const db = new Proxy(context.db, {
                get: (target, key) =>
                    key === "get"
                        ? async (table: string, id: string) => {
                              if (table === "memories") {
                                  reads.push(id);
                              }

                              return await target.get(table, id);
                          }
                        : Reflect.get(target, key),
            });

            const { generation } = (await context.runMutation(acquireMergeLease, { from: "guest", to: "user" })) as { generation: number };

            // The handler itself, so it reads through the proxy (`runMutation` would hand it a context of its own).
            return await (importShardRows as any).handler(Object.create(context, { db: { value: db } }), {
                from: "guest",
                generation,
                rows,
                table: "memoryDigests",
                to: "user",
            });
        });

        const copied = await harness.run(async (context: any) => await Promise.all(rows.map((row) => context.db.get("memoryDigests", row._id))));

        return { reads, summaries: copied.map((row: { summary: string }) => row.summary) };
    };

    it("reads at most a capped number of sources for a page of guest digests, and drops the summaries it could not check", async () => {
        const [keptId, laterId] = await freshIds(2);
        // Not on this shard: one more than the page has reads left for once the first digest read its one source.
        const absent = await freshIds(DIGEST_SOURCE_LOOKUPS_PER_PAGE);
        const ids = await freshDigestIds(6);

        await importMemories([guest(keptId!), guest(laterId!)]);

        const { reads, summaries } = await importDigestsReading([
            // No sources to check: it charges nothing.
            sourcedDigest(ids[0]!, undefined, "Learned a fact, long ago."),
            sourcedDigest(ids[1]!, [keptId!], "Learned a kept fact."),
            // More than the page has left: unread, and it charges nothing either.
            sourcedDigest(ids[2]!, absent, "Learned many facts."),
            // Exactly what is left: read, and gone.
            sourcedDigest(ids[3]!, absent.slice(1), "Learned most of the facts."),
            // Its source is here, but the page has no reads left: the summary cannot be checked.
            sourcedDigest(ids[4]!, [laterId!], "Learned a later fact."),
            // Already read: no read needed.
            sourcedDigest(ids[5]!, [keptId!], "Learned the kept fact again."),
        ]);

        expect(summaries).toStrictEqual(["", "Learned a kept fact.", "", "", "", "Learned the kept fact again."]);
        expect(reads.filter((id) => id === laterId || id === absent[0])).toStrictEqual([]);
        expect(reads).toHaveLength(DIGEST_SOURCE_LOOKUPS_PER_PAGE);
    });

    it("reads each memory once a page, however many digests or entries name it, and charges only the reads", async () => {
        const [keptId, laterId] = await freshIds(2);
        // Not on this shard: exactly what the page has left once the first digest read its one new source.
        const absent = await freshIds(DIGEST_SOURCE_LOOKUPS_PER_PAGE - 1);
        const [first, second, third] = await freshDigestIds(3);

        await importMemories([guest(keptId!), guest(laterId!)]);

        const { reads, summaries } = await importDigestsReading([
            // The learned entry reads `keptId`, which the list names again; it names `laterId` twice: one source read in all.
            {
                ...sourcedDigest(first!, [keptId!, laterId!, laterId!, keptId!], "Learned two facts."),
                learned: [{ memory: `fact ${keptId}`, memoryId: keptId, type: "preference" }],
            },
            sourcedDigest(second!, absent, "Learned many facts."),
            sourcedDigest(third!, [laterId!, keptId!], "Learned them again."),
        ]);

        expect(summaries).toStrictEqual(["Learned two facts.", "", "Learned them again."]);
        // Every id read once, the absent ones included: the first digest was charged one read, not four.
        expect(reads).toHaveLength(absent.length + 2);
        expect(new Set(reads)).toStrictEqual(new Set([keptId, laterId, ...absent]));
    });

    it("stops reading sources once a page has read its byte budget, and drops the summaries it could not check", async () => {
        const large = await freshIds(3);
        const [smallId] = await freshIds(1);
        const [first, second] = await freshDigestIds(2);
        // Three rows of more than a third of the budget each: the third read passes it, by no more than one row.
        const text = "x".repeat(Math.ceil(DIGEST_SOURCE_BYTES_PER_PAGE / 3) + 1);

        await importMemories(
            large.map((id) => {
                return { ...guest(id), memory: text };
            }),
        );
        await importMemories([guest(smallId!)]);

        const { reads, summaries } = await importDigestsReading([
            sourcedDigest(first!, large, "Learned three long facts."),
            sourcedDigest(second!, [smallId!], "Learned a short fact."),
        ]);

        expect(summaries).toStrictEqual(["Learned three long facts.", ""]);
        expect(reads).not.toContain(smallId);
    });

    it("drops the summary only of an account digest written from a removed row, through every step of the cleanup", async () => {
        const OLDER = 150;
        const [rootId, skippedId, ...olderIds] = await freshIds(OLDER + 2);
        // `sources` `null`: a digest saved before its sources were stored.
        const accountDigest = async (learned: string[], summary: string, sources: string[] | null = learned) =>
            (await harness.run(
                async (context: any) =>
                    await context.db.insert("memoryDigests", {
                        createdAt: Date.now(),
                        learned: learned.map((memoryId) => {
                            return { memory: `fact ${memoryId}`, memoryId, type: "preference" };
                        }),
                        localDay: "2026-11-28",
                        ...(sources !== null && { sourceIds: sources }),
                        stats: { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 1, promoted: 0, retired: 0 },
                        summary,
                        userId: "user",
                    }),
            )) as string;

        // More copied older versions than one step removes, all pointing at the row the merge will skip.
        await importMemories([guest(rootId!)]);
        await importMemories(olderIds.slice(0, 100).map((id) => guest(id, skippedId)));
        await importMemories(olderIds.slice(100).map((id) => guest(id, skippedId)));
        await deleteOnNewShard(rootId!);

        const unrelated = await accountDigest([], "Learned that you like hiking.");
        const listing = await accountDigest([olderIds.at(-1)!, rootId!], "Learned an older fact.");
        // Quotes a copied older version, one the last step removes, without listing it.
        const quoting = await accountDigest([rootId!], "Merged an older fact.", [rootId!, olderIds.at(-1)!]);
        const legacy = await accountDigest([rootId!], "Learned a fact, long ago.", null);

        await importMemories([guest(skippedId!, rootId)]);
        await drainCleanups();

        const [kept, cleaned, quoted, failedClosed] = await harness.run(
            async (context: any) => await Promise.all([unrelated, listing, quoting, legacy].map((id) => context.db.get("memoryDigests", id))),
        );

        expect(await existing("memories", olderIds)).toBe(0);
        expect(kept.summary).toBe("Learned that you like hiking.");
        expect(cleaned.learned.map((entry: { memoryId: string }) => entry.memoryId)).toStrictEqual([rootId]);
        expect(cleaned.summary).toBe("");
        expect(quoted.learned.map((entry: { memoryId: string }) => entry.memoryId)).toStrictEqual([rootId]);
        expect(quoted.summary).toBe("");
        // No sources to go by: it fails closed.
        expect(failedClosed.summary).toBe("");
    });

    it("does not copy a guest digest whose every entry names a memory not on the new shard", async () => {
        const [olderId, newerId, digestId] = await freshIds(3);

        await importMemories([guest(newerId!)]);
        await deleteOnNewShard(newerId!);
        await importMemories([guest(olderId!, newerId)]);
        await drainCleanups();

        const digest: Row = {
            _id: digestId!,
            createdAt: 1,
            learned: [{ memory: `fact ${olderId}`, memoryId: olderId, type: "preference" }],
            localDay: "2026-11-28",
            stats: { contradictionsResolved: 0, decayed: 0, merged: 0, newMemories: 1, promoted: 0, retired: 0 },
            summary: `Learned fact ${olderId}.`,
            userId: "guest",
        };
        const copyDigest = async () =>
            (await harness.run(async (context: any) => await asLeaseHolder(context, importShardRows, { rows: [digest], table: "memoryDigests" }))) as {
                imported: number;
                present: string[];
            };
        const first = await copyDigest();
        // The clear's repeat of the page writes nothing either, and lets the guest's copy go.
        const again = await copyDigest();

        expect([first.imported, again.imported]).toStrictEqual([0, 0]);
        expect(again.present).toStrictEqual([digestId]);
        expect(await existing("memoryDigests", [digestId!])).toBe(0);
    });

    it("commits a page of many skipped rows by recording their cleanup, which the cleanup jobs then finish", async () => {
        const SKIPPED = 30;
        const OLDER_EACH = 4;
        const ids = await freshIds(SKIPPED * (OLDER_EACH + 2));
        const roots = ids.slice(0, SKIPPED);
        const skipped = ids.slice(SKIPPED, 2 * SKIPPED);
        const older = ids.slice(2 * SKIPPED);
        // Each skipped row already has older versions on this shard, pointing at it.
        const olderRows = older.map((id, index) => guest(id, skipped[Math.floor(index / OLDER_EACH)]));

        await importMemories(roots.map((id) => guest(id)));
        await importMemories(olderRows);

        for (const root of roots) {
            await deleteOnNewShard(root);
        }

        const page = await importMemories(skipped.map((id, index) => guest(id, roots[index])));

        // The page wrote markers and one cleanup record, not the walk: the older versions are still here.
        expect(page.imported).toBe(0);
        expect(await existing("memories", older)).toBe(older.length);

        await drainCleanups();

        expect(await existing("memories", [...skipped, ...older])).toBe(0);
    });

    it("copies a retired row without its vector, and deletes the vector the copy brought in", async () => {
        const [currentId, retiredId] = await freshIds(2);
        const embeddingId = await copyVector();

        await importMemories([guest(currentId!), guest(retiredId!, currentId, embeddingId)]);

        const copied = await harness.run(async (context: any) => await context.db.get("memories", retiredId));

        expect(copied).toMatchObject({ supersededBy: currentId });
        expect(copied.embeddingId).toBeUndefined();

        await drainCleanups();

        expect(await existing("embeddings_768", [embeddingId])).toBe(0);
        // The clear's repeat of the page keeps the row as it is: it matches what the merge wrote.
        const repeat = await importMemories([guest(currentId!), guest(retiredId!, currentId, embeddingId)]);

        expect(repeat.present).toStrictEqual([currentId, retiredId]);
    });
});
