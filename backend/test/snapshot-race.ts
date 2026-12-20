/**
 * What the snapshot suites that race creates, revokes and erasures share: the mocks' state and factories (a `vi.mock` factory reaches them
 * with a dynamic import, since it is hoisted above this module's static imports), the hooks that make a create meet another one, and the
 * place + body + link fixture. Each suite keeps its own `vi.mock` calls and `beforeEach`.
 */
import { NOW } from "./snapshot-test-kit";

const DAY = 24 * 60 * 60 * 1000;

/** The shard the `callOnShard` mock runs a call on: the suite's own harness, set in its `beforeEach`. */
export const shard = { harness: undefined as unknown as { run: (body: (ctx: any) => Promise<unknown>) => Promise<unknown> } };

/** Makes the viewer's session lookup fail while `failing` is set. */
export const session = { failing: false };

export const sessionFrom = async (context: { auth: { userId?: string | null } }) => {
    if (session.failing) {
        throw new Error("the session store is down");
    }

    const { userId } = context.auth;

    return userId
        ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, impersonatedBy: undefined, isAdmin: false, name: userId, userId }
        : null;
};

/** The contexts the rate limit guard was asked about. */
export const limiter = { calls: [] as unknown[] };

// A create that races another: a hook before its first write (what another shard's create or an account's erasure does in that
// window), and places other creates take just before this one's insert. Every delete a create makes through `systemDb` is recorded, so a
// test can tell a back-out the create did from a rollback the harness does on any rejected mutation.
export const race = {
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

/** Puts every hook and recording back, for a suite's `afterEach`. */
export const resetRace = (): void => {
    session.failing = false;
    race.clashSlotInserts = 0;
    race.failDeleteOf = undefined;
    race.beforeFirstInsert = undefined;
    race.afterInsertInto.clear();
    race.beforeFind.clear();
    race.onOpen.clear();
    race.deletes.length = 0;
    limiter.calls.length = 0;
};

/** `lib/cross-shard`: a call to another shard runs on the suite's one harness. */
export const crossShardMock = () => {
    return {
        callOnShard: async (reference: { kind?: string }, args: never) =>
            await shard.harness.run(async (ctx: any) =>
                reference.kind === "mutation" ? await ctx.runMutation(reference, args) : await ctx.runQuery(reference, args),
            ),
    };
};

/** `lib/crpc-auth-helpers` with the session lookups answered from the context's own user (and failing on `session.failing`). */
export const sessionHelpersMock = <T extends object>(original: T): T => {
    return {
        ...original,
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
};

/** `auth` with the identity read from the context's own user. */
export const authMock = <T extends object>(original: T): T => {
    return {
        ...original,
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
};

/** `lib/rate-limiter` with the guard only recording that it was asked. */
export const rateLimiterMock = <T extends object>(original: T): T => {
    return {
        ...original,
        rateLimitGuard: async (context: unknown) => {
            limiter.calls.push(context);
        },
    };
};

/** `lib/rls/scope` with `systemDb` wrapped in the hooks of {@link race}. */
export const rlsScopeMock = <T extends { systemDb: (context: never) => unknown }>(original: T): T => {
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
};

/**
 * A link as a create leaves it, written straight on `db` (a hook's, or a context's): its place, its body, its link, in the order the create
 * writes them. The body is the link's maker's and owner's. `slot` left out writes no place (a link made before places existed);
 * `stopAfter` leaves what a create that died after that write left.
 */
export const insertPlacedLink = async (
    db: any,
    fields: {
        claimedAt?: number;
        createdAt?: number;
        createdBy: string;
        expiresAt?: number;
        ownerId: string;
        slot?: number;
        stopAfter?: "body" | "place";
        threadId: string;
        tokenHash: string;
    },
): Promise<void> => {
    const { claimedAt = NOW, createdAt = NOW, createdBy, expiresAt = NOW + 30 * DAY, ownerId, slot, stopAfter, threadId, tokenHash } = fields;
    const slotId = slot === undefined ? undefined : await db.insert("chatSnapshotSlots", { claimedAt, createdBy, expiresAt, slot });

    if (stopAfter === "place") {
        return;
    }

    const bodyId = await db.insert("chatSnapshotBodies", { createdBy, expiresAt, messages: [], ownerId });

    if (stopAfter === "body") {
        return;
    }

    await db.insert("chatSnapshots", {
        audience: "anyone",
        bodyId,
        createdAt,
        createdBy,
        expiresAt,
        includesToolDetails: false,
        messageCount: 0,
        ownerId,
        ...(slotId !== undefined && { slotId }),
        threadId,
        tokenHash,
    });
};
