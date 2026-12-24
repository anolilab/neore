/**
 * Rows as better-auth leaves them in D1: its Lunora adapter sets `supportsDates: false` and writes past Lunora's
 * validators, so its date columns hold ISO strings where `schema.ts` declares `v.number()`. The harness validates its own
 * writes, so a test inserts a row normally and then rewrites its dates as text in the harness's D1-like database (a
 * `.global()` table's real column, which SQLite stores as text as it would in D1).
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";

/** The table a statement reads or updates. */
const TABLE_OF_STATEMENT = /\b(?:FROM|UPDATE)\s+"([^"]+)"/i;

/** What a test needs of the database that holds the `.global()` tables: `prepare`. */
export type GlobalSqlite = Pick<DatabaseSync, "prepare">;

/**
 * A harness and the database under its `.global()` tables. The harness opens that database on its own and creates a
 * table in it on first use, so the database is found, when asked, as the one that holds the table. Every database the
 * harness prepares a statement on is noted by a plain wrapper of `prepare` (not a `vi.spyOn`, which `measureDb`'s own
 * spy would recurse into), put back when the harness closes.
 */
export const harnessWithSqlite = (schema: unknown): { harness: ReturnType<typeof lunoraTest>; sqlite: GlobalSqlite } => {
    const { prepare } = DatabaseSync.prototype;
    const opened = new Set<DatabaseSync>();

    DatabaseSync.prototype.prepare = function notedPrepare(this: DatabaseSync, sql: string) {
        opened.add(this);

        return prepare.call(this, sql);
    };

    const harness = lunoraTest(schema as never);
    const close = harness.close.bind(harness);

    harness.close = () => {
        close();
        DatabaseSync.prototype.prepare = prepare;
    };

    const holding = (sql: string): DatabaseSync => {
        const table = TABLE_OF_STATEMENT.exec(sql)?.[1] ?? "";

        for (const database of opened) {
            if (prepare.call(database, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined) {
                return database;
            }
        }

        throw new Error(`no harness database holds the table of: ${sql}`);
    };

    return { harness, sqlite: { prepare: (sql: string) => prepare.call(holding(sql), sql) } };
};

/** Rewrites `columns` of row `id` in `table` as the ISO strings better-auth stores; a column not held as a number is left. */
export const storeDatesAsText = (sqlite: GlobalSqlite, table: string, id: string, columns: ReadonlyArray<string>): void => {
    for (const column of columns) {
        const { value } = sqlite.prepare(`SELECT "${column}" AS value FROM "${table}" WHERE id = ?`).get(id) as { value: unknown };

        if (typeof value === "number") {
            sqlite.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE id = ?`).run(new Date(value).toISOString(), id);
        }
    }
};
