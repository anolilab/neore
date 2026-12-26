/**
 * The provisioning sweep that `ensureGlobalTables` runs (`runD1GlobalTableMigrations`) against the REAL schema, on a database an earlier
 * build created: a column added to a `.global()` table since then has to be added by the sweep itself (`@lunora/sql-store`'s
 * `alterGlobalTableDrift`), and before the sweep creates an index that names it. `ensure-global-tables.test.ts` mocks the sweep and
 * cannot say so.
 */
import { runD1GlobalTableMigrations } from "@lunora/d1";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

/** The tables as earlier builds created them: `chatSnapshots` without `slotId`, `accountMoves` without the admin cleanup's columns, `pinWriteLeases` without `writerId`. */
const OLD_CHAT_SNAPSHOTS = `CREATE TABLE "chatSnapshots" (id TEXT PRIMARY KEY, _creationTime REAL NOT NULL, audience TEXT, bodyId TEXT, createdAt REAL, createdBy TEXT, expiresAt REAL, includesToolDetails INTEGER, messageCount REAL, organizationId TEXT, ownerId TEXT, threadId TEXT, title TEXT, tokenHash TEXT)`;
const OLD_ACCOUNT_MOVES = `CREATE TABLE "accountMoves" (id TEXT PRIMARY KEY, _creationTime REAL NOT NULL, createdAt REAL, kind TEXT, userId TEXT)`;
const OLD_PIN_WRITE_LEASES = `CREATE TABLE "pinWriteLeases" (id TEXT PRIMARY KEY, _creationTime REAL NOT NULL, expiresAt REAL, userId TEXT)`;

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

    database.exec(`${OLD_CHAT_SNAPSHOTS}; ${OLD_ACCOUNT_MOVES}; ${OLD_PIN_WRITE_LEASES}`);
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

    it.each([false, true])("adds the later columns of accountMoves and pinWriteLeases, the indexed one included (batched: %s)", async (withBatch) => {
        const database = await sweepOnOldDatabase(withBatch);
        const columnsOf = (table: string) => (database.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);

        expect(columnsOf("accountMoves")).toEqual(expect.arrayContaining(["admittedAt", "cleanupKey", "deletionBegunAt", "leaseId"]));
        expect(columnsOf("pinWriteLeases")).toContain("writerId");

        // The unique index on the new column is what admits one cleanup per account.
        const admit = () => database.prepare(`INSERT INTO "accountMoves" (id, _creationTime, cleanupKey) VALUES (?, 1, 'user-1')`).run(crypto.randomUUID());

        admit();

        expect(admit).toThrow("UNIQUE");
    });
});
