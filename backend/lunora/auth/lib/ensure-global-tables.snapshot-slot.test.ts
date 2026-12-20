/**
 * The provisioning sweep that `ensureGlobalTables` runs (`runD1GlobalTableMigrations`) against the REAL schema, on a database an earlier
 * build created: `chatSnapshots.slotId` is an ordinary optional column on a table that already exists, and no entry of
 * `COLUMNS_ADDED_SINCE` carries it, so the sweep itself has to add it (`@lunora/sql-store`'s `alterGlobalTableDrift`, reached when the
 * sweep finds a wanted column missing). `ensure-global-tables.test.ts` mocks the sweep and cannot say so.
 */
import { runD1GlobalTableMigrations } from "@lunora/d1";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

/** The table as the build before the slots created it: every column but `slotId`. */
const OLD_CHAT_SNAPSHOTS = `CREATE TABLE "chatSnapshots" (id TEXT PRIMARY KEY, _creationTime REAL NOT NULL, audience TEXT, bodyId TEXT, createdAt REAL, createdBy TEXT, expiresAt REAL, includesToolDetails INTEGER, messageCount REAL, organizationId TEXT, ownerId TEXT, threadId TEXT, title TEXT, tokenHash TEXT)`;

const sweepOnOldDatabase = async (withBatch: boolean) => {
    // The harness declares the `.global()` tables sharded; the sweep must see the schema as it deploys.
    const { default: schema } = await vi.importActual<{ default: never }>("../../schema");
    const database = new DatabaseSync(":memory:");
    const exec = {
        all: async (sql: string, params: unknown[] = []) => database.prepare(sql).all(...(params as never[])),
        ...(withBatch && {
            batch: async (statements: { params: unknown[]; sql: string }[]) => {
                for (const { params, sql } of statements) {
                    database.prepare(sql).run(...(params as never[]));
                }
            },
        }),
        run: async (sql: string, params: unknown[] = []) => {
            database.prepare(sql).run(...(params as never[]));
        },
    };

    database.exec(OLD_CHAT_SNAPSHOTS);
    await runD1GlobalTableMigrations(exec as never, schema);

    return database;
};

describe("a database an earlier build created, swept by the build that adds the snapshot places", () => {
    it.each([false, true])("adds chatSnapshots.slotId to the existing table and creates chatSnapshotSlots (batched: %s)", async (withBatch) => {
        const database = await sweepOnOldDatabase(withBatch);
        const columns = (database.prepare(`PRAGMA table_info("chatSnapshots")`).all() as { name: string; type: string }[]).filter(
            (column) => column.name === "slotId",
        );
        const tables = (database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chatSnapshotSlots'`).all() as { name: string }[])
            .length;

        expect(columns).toEqual([expect.objectContaining({ name: "slotId", type: "TEXT" })]);
        expect(tables).toBe(1);
    });
});
