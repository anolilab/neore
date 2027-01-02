/**
 * `payment_customers.by_reference` is unique on `(provider, referenceId)`. A shard whose table holds two rows for one pair keeps the old index and
 * reports why; the migration, run by the shard's own runner, stops on such a row and changes nothing; once one row of the pair is gone the
 * index is built. The rows are written by raw SQL under the old, non-unique index, as a table from before the upgrade holds them.
 */
import { DatabaseSync } from "node:sqlite";

import { createShardCtxDb, runShardMigrations, type SqlExec } from "@lunora/shard-engine";
import { runDataMigration } from "lunorash/do";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { requireOnePaymentCustomerPerReference } from "./migrations";
import schema from "./schema";

type Row = Record<string, unknown>;

const INDEX = "payment_customers_by_reference";
const IDENTIFIERS = /cus_|u1/u;

const sqlOn = (connection: DatabaseSync): SqlExec => {
    const exec = (query: string, ...parameters: unknown[]) => {
        const statement = connection.prepare(query);
        const rows = statement.columns().length > 0 ? (statement.all(...(parameters as never[])) as Row[]) : (statement.run(...(parameters as never[])), []);

        return { one: () => rows[0] as Row, [Symbol.iterator]: () => rows[Symbol.iterator](), toArray: () => rows };
    };

    return { exec } as unknown as SqlExec;
};

let shard: DatabaseSync;
let state: DatabaseSync;
let sql: SqlExec;

const insert = (id: string, customerId: string, referenceId = "u1") =>
    shard
        .prepare(`INSERT INTO "payment_customers" (id, _creationTime, __doc__) VALUES (?, 0, ?)`)
        .run(id, JSON.stringify({ createdAt: 1, provider: "creem", providerCustomerId: customerId, referenceId }));

const indexSql = () => (shard.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(INDEX) as { sql: string }).sql;

const rows = () => shard.prepare(`SELECT id, __doc__ FROM "payment_customers" ORDER BY id`).all();

/** The migration run over the shard's rows, as `lunora migrate up` runs it. */
const migrate = async () =>
    await runDataMigration({
        migration: requireOnePaymentCustomerPerReference as never,
        sql: sqlOn(state) as never,
        writer: createShardCtxDb({ schema: schema as never, sql }) as never,
    });

beforeEach(() => {
    shard = new DatabaseSync(":memory:");
    state = new DatabaseSync(":memory:");
    sql = sqlOn(shard);
    runShardMigrations(sql, schema as never);
    // What the table was before the index was unique.
    shard.exec(`DROP INDEX "${INDEX}"`);
    shard.exec(`CREATE INDEX "${INDEX}" ON "payment_customers" (json_extract(__doc__, '$.referenceId'))`);
});

afterEach(() => {
    shard.close();
    state.close();
});

describe("a shard whose payment_customers holds one row for each pair", () => {
    it("runs the migration without rewriting a row, and builds the unique index", async () => {
        expect.assertions(4);

        insert("a", "cus_1", "u1");
        insert("b", "cus_2", "u2");

        const before = rows();

        await expect(migrate()).resolves.toMatchObject({ changed: 0, processed: 2, status: "completed" });
        expect(rows()).toStrictEqual(before);
        expect(runShardMigrations(sql, schema as never, { deferBlockedUniqueIndexes: true })).toStrictEqual([]);
        expect(indexSql()).toContain("UNIQUE");
    });
});

describe("a shard whose payment_customers holds two rows for one pair", () => {
    it("keeps its rows and the old index, and reports the block", () => {
        expect.assertions(3);

        insert("a", "cus_1");
        insert("b", "cus_2");

        const blocked = runShardMigrations(sql, schema as never, { deferBlockedUniqueIndexes: true });

        expect(blocked).toHaveLength(1);
        expect(blocked[0]).toContain("existing rows are duplicates");
        expect(indexSql()).not.toContain("UNIQUE");
    });

    it("fails the migration without changing a row, and names no customer or reference", async () => {
        expect.assertions(4);

        insert("a", "cus_1");
        insert("b", "cus_2");

        const before = rows();
        const outcome = await migrate()
            .then((result) => result)
            .catch((error: unknown) => error);
        const message = outcome instanceof Error ? outcome.message : JSON.stringify(outcome);

        expect(message).toContain("payment_customers holds 2 rows for one (provider, referenceId)");
        expect(message).not.toMatch(IDENTIFIERS);
        expect(rows()).toStrictEqual(before);
        expect(state.prepare(`SELECT status FROM "__lunora_migrations"`).all()).not.toContainEqual({ status: "completed" });
    });

    it("builds the unique index once one row of the pair is removed", () => {
        expect.assertions(2);

        insert("a", "cus_1");
        insert("b", "cus_2");
        shard.prepare(`DELETE FROM "payment_customers" WHERE id = 'b'`).run();

        expect(runShardMigrations(sql, schema as never, { deferBlockedUniqueIndexes: true })).toStrictEqual([]);
        expect(indexSql()).toContain("UNIQUE");
    });
});
