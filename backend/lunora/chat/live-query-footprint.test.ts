/**
 * What a chat's live queries depend on. The shard re-runs a live query only when a write can change what it read, and since
 * `@lunora/shard-engine@alpha.278` a guarded read of ONE row counts as a dependency on that row, not on the table. So the queries about
 * one chat sleep on a write to ANOTHER chat of the same person, and wake on the rows of their own chat.
 *
 * Each query runs with its real handler over the engine's own read footprint (`createReadFootprint`), and a write is held against it
 * with the engine's own test (`writeTouchesMemo`), the pair the shard decides with. A query that wakes on its own chat's writes is the
 * control: an empty footprint would sleep on everything.
 */
import { DatabaseSync } from "node:sqlite";

import {
    type ChangedKeys,
    createReadFootprint,
    createShardCtxDb,
    recordChangedKeys,
    runShardMigrations,
    type SqlExec,
    type SubscriptionReadFootprint,
    writeTouchesMemo,
} from "@lunora/shard-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getThreadRelationship } from "../agent/threads";
import { loadFunction } from "../_generated/functions";
import { getThreadPaneState } from "./composite";
import { getThreadTemporaryStatus } from "./functions";
import { getPinnedGoal } from "./goals/functions";
import schema from "../schema";
import { getEffectivePermissionMode } from "./thread-state";

const OWNER = "owner";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      email: `${context.auth.userId}@example.com`,
                      id: context.auth.userId,
                      impersonatedBy: null,
                      isAdmin: false,
                      name: context.auth.userId,
                      userId: context.auth.userId,
                  }
                : null,
    };
});

// The caller's account is read from a `.global()` table first, which no shard footprint holds; the query's own reads follow.
vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async () => {
            return { userId: "owner" };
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

type Database = ReturnType<typeof createShardCtxDb>;
type Write = (database: Database, ids: Ids) => Promise<unknown>;

interface Ids {
    /** Another chat of the same person. */
    other: string;
    /** The chat the query is about. */
    own: string;
    /** The parent a comparison or sub-agent chat runs under. */
    parent: string;
}

/** The SQLite engine `node:sqlite` gives, in the shape a Durable Object's `SqlStorage` has. */
const sqlOn = (connection: DatabaseSync): SqlExec => {
    const exec = (query: string, ...parameters: unknown[]) => {
        const rows = connection.prepare(query).all(...(parameters as never[])) as Record<string, unknown>[];

        return {
            one() {
                if (rows.length !== 1) {
                    throw new Error(`expected exactly one row, received ${String(rows.length)}`);
                }

                return rows[0];
            },
            [Symbol.iterator]: () => rows[Symbol.iterator](),
            toArray: () => rows,
        };
    };

    return { exec } as unknown as SqlExec;
};

let connection: DatabaseSync;
let sql: SqlExec;
let ids: Ids;

/** Writes through a database that reports each change the way the shard batches it, then says whether `memo` would run again. */
const wakes = async (memo: SubscriptionReadFootprint, write: Write): Promise<boolean> => {
    const changed = new Set<string>();
    let changedKeys: ChangedKeys | undefined;
    const database = createShardCtxDb({
        broadcast: (delta) => {
            changed.add(delta.table);
            changedKeys = recordChangedKeys(changedKeys, delta.table, delta.indexKeys);
        },
        schema: schema as never,
        sql,
    });

    await write(database, ids);

    return writeTouchesMemo(memo, changed, changedKeys);
};

/** What `handler` read, run as the owner through the guarded `ctx.db` the shard hands a query. */
const footprintOf = async (handler: unknown, args: Record<string, unknown>): Promise<SubscriptionReadFootprint> => {
    const footprint = createReadFootprint();
    const db = createShardCtxDb({
        auth: { userId: OWNER } as never,
        enforceRls: true,
        onRead: footprint.onRead,
        onReadRange: footprint.onReadRange,
        schema: schema as never,
        sql,
    });

    type Call = (context: unknown, arguments_: unknown) => Promise<unknown>;
    const context = {
        auth: { userId: OWNER },
        db,
        log: { event() {} },
        // A nested query runs in the caller's transaction, over the same footprint. `getThread` is stood in for: it first checks the caller's
        // account in a `.global()` table, which no shard footprint holds, and its title read is a by-id read of the chat like the rest.
        runQuery: async (reference: { __lunoraRef: string }, arguments_: unknown) =>
            reference.__lunoraRef === "chat_functions:getThread"
                ? { title: "Own" }
                : await ((await loadFunction(reference.__lunoraRef)) as unknown as { handler: Call }).handler(context, arguments_),
    };

    await (handler as { handler: Call }).handler(context, args);

    const ranges = footprint.ranges();

    return { ...(ranges !== undefined && { ranges }), tables: footprint.tables };
};

/** The writes that must not run a query about `own` again: another chat of the same person changes in every way the chat can. */
const OTHER_CHAT: Record<string, Write> = {
    "a new relationship row": async (database, { other, parent }) =>
        database.insert("threadRelationships", { branchType: "comparison", createdAt: 1, parentThreadId: parent, threadId: other, userId: OWNER }),
    "a new temporary status": async (database, { other }) => database.insert("temporaryThreads", { expiresAt: 2, threadId: other, userId: OWNER }),
    "its hard delete": async (database, { other }) => database.delete("threads", other),
    "its lock": async (database, { other }) => database.patch("threads", other, { lockedAt: 1 }),
    "its mode": async (database, { other }) => database.patch("threads", other, { permissionMode: "full" }),
    "its pinned goal": async (database, { other }) => database.patch("threads", other, { pinnedGoal: { maxRounds: 3, text: "Ship it" } }),
    "its trash": async (database, { other }) => database.patch("threads", other, { deleted: true }),
};

/** The writes a query must run again for, by what it reads of the chat it is about. */
const OWN_CHAT = {
    delete: async (database, { own }) => database.delete("threads", own),
    lock: async (database, { own }) => database.patch("threads", own, { lockedAt: 1 }),
    mode: async (database, { own }) => database.patch("threads", own, { permissionMode: "full" }),
    parentMode: async (database, { parent }) => database.patch("threads", parent, { permissionMode: "supervised" }),
    pinnedGoal: async (database, { own }) => database.patch("threads", own, { pinnedGoal: { maxRounds: 3, text: "Ship it" } }),
    relationship: async (database, { own, parent }) =>
        database.insert("threadRelationships", { branchType: "comparison", createdAt: 2, parentThreadId: parent, threadId: own, userId: OWNER }),
    temporary: async (database, { own }) => database.insert("temporaryThreads", { expiresAt: 2, threadId: own, userId: OWNER }),
    trash: async (database, { own }) => database.patch("threads", own, { deleted: true }),
} satisfies Record<string, Write>;

interface Query {
    args: () => Record<string, unknown>;
    handler: unknown;
    name: string;
    wakesOn: ReadonlyArray<keyof typeof OWN_CHAT>;
}

const QUERIES: Query[] = [
    {
        args: () => {
            return { threadId: ids.own };
        },
        handler: getEffectivePermissionMode,
        name: "permission mode",
        wakesOn: ["mode", "lock", "trash", "delete", "relationship", "parentMode"],
    },
    {
        args: () => {
            return { threadId: ids.own };
        },
        handler: getPinnedGoal,
        name: "pinned goal",
        wakesOn: ["pinnedGoal", "lock", "trash", "delete"],
    },
    {
        args: () => {
            return { threadId: ids.own };
        },
        handler: getThreadRelationship,
        name: "relationship",
        wakesOn: ["relationship"],
    },
    {
        args: () => {
            return { threadId: ids.own };
        },
        handler: getThreadTemporaryStatus,
        name: "temporary status",
        wakesOn: ["temporary", "trash", "delete"],
    },
    {
        args: () => {
            return { threadId: ids.own };
        },
        handler: getThreadPaneState,
        name: "pane state",
        wakesOn: ["pinnedGoal", "lock", "trash", "delete", "relationship"],
    },
];

beforeEach(async () => {
    connection = new DatabaseSync(":memory:");
    sql = sqlOn(connection);
    runShardMigrations(sql, schema as never);

    const seed = createShardCtxDb({ schema: schema as never, sql });
    const thread = async (title: string) => String(await seed.insert("threads", { status: "active", title, userId: OWNER }));

    ids = { other: await thread("Other"), own: await thread("Own"), parent: await thread("Parent") };
    await seed.insert("threadRelationships", { branchType: "comparison", createdAt: 1, parentThreadId: ids.parent, threadId: ids.own, userId: OWNER });
    await seed.insert("temporaryThreads", { expiresAt: 2, threadId: ids.own, userId: OWNER });
});

afterEach(() => {
    connection.close();
});

describe("a live query about one chat", () => {
    describe.each(QUERIES)("$name", (query) => {
        it.each(Object.entries(OTHER_CHAT))("sleeps on %s of another chat of the same person", async (_label, write) => {
            expect.assertions(1);

            const memo = await footprintOf(query.handler, query.args());

            await expect(wakes(memo, write)).resolves.toBe(false);
        });

        it.each(query.wakesOn)("wakes on %s of its own chat", async (event) => {
            expect.assertions(1);

            const memo = await footprintOf(query.handler, query.args());

            await expect(wakes(memo, OWN_CHAT[event])).resolves.toBe(true);
        });
    });
});
