/**
 * The shard gate's organization-share statement against the real tables, not a stand-in that matches on the SQL's text:
 * the `.global()` tables are provisioned from the schema into a SQLite database by Lunora's own migration, and
 * `createGrantLookup` runs on it. The gate's `catch` reads any SQL error as "no grant", so a wrong table or column name
 * would deny every organization member forever and no assertion about the statement's text would notice.
 */
import { DatabaseSync } from "node:sqlite";

import { runD1GlobalTableMigrations } from "@lunora/d1";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { createGrantLookup, GRANT_NEGATIVE_CACHE_TTL_MS } from "./shard-routing";

type Exec = Parameters<typeof runD1GlobalTableMigrations>[0];
type SchemaLike = Parameters<typeof runD1GlobalTableMigrations>[1];

let sqlite: DatabaseSync;

/** The D1 surface the gate reads: `prepare(sql).bind(...).first()`. */
const d1 = () => {
    return {
        prepare: (sql: string) => {
            return {
                bind: (...values: string[]) => {
                    return { first: async () => (sqlite.prepare(sql).get(...values) as Record<string, unknown> | undefined) ?? null };
                },
            };
        },
    };
};

beforeAll(async () => {
    // The setup file swaps `.global()` tables for sharded ones in the imported schema; the provisioner needs the real thing.
    const { default: schema } = await vi.importActual<typeof import("../lunora/schema")>("../lunora/schema");

    sqlite = new DatabaseSync(":memory:");

    const exec = {
        all: async (sql: string, parameters: ReadonlyArray<unknown>) => sqlite.prepare(sql).all(...(parameters as never[])),
        run: async (sql: string, parameters: ReadonlyArray<unknown>) => {
            sqlite.prepare(sql).run(...(parameters as never[]));
        },
    } as unknown as Exec;

    await runD1GlobalTableMigrations(exec, schema as unknown as SchemaLike);
});

const columnsOf = (table: string): string[] => (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);

describe("the organization-share statement of the shard gate", () => {
    it("names tables and columns that exist", () => {
        expect(columnsOf("member")).toEqual(expect.arrayContaining(["organizationId", "userId"]));
        expect(columnsOf("threadShares")).toEqual(expect.arrayContaining(["organizationId", "ownerId", "threadId", "shareId"]));
    });

    it("admits a member of the organization an owner shared a chat with, and nobody else", async () => {
        sqlite.exec(`INSERT INTO "member" (id, _creationTime, organizationId, userId, role, createdAt) VALUES ('m1', 0, 'org', 'caller', 'member', 0)`);
        sqlite.exec(
            `INSERT INTO "threadShares" (id, _creationTime, organizationId, ownerId, threadId, orgPermission, orgSharedAt, shareId) VALUES ('s1', 0, 'org', 'owner', 't1', 'read', 0, 'share-1')`,
        );

        const lookup = createGrantLookup(d1() as never);

        await expect(lookup("caller", "owner")).resolves.toBe(true);
        // Not a member of that organization, and a member whose organization shared nothing with them.
        await expect(lookup("stranger", "owner")).resolves.toBe(false);
        await expect(lookup("caller", "someone-else")).resolves.toBe(false);
    });

    it("stops admitting a member whose row is deleted, once the negative answer's short cache lapses", async () => {
        // Its own share row, so the test passes on its own and leaves nothing for another.
        sqlite.exec(
            `INSERT INTO "threadShares" (id, _creationTime, organizationId, ownerId, threadId, orgPermission, orgSharedAt, shareId) VALUES ('s-late', 0, 'org-late', 'owner-late', 't-late', 'read', 0, 'share-late')`,
        );

        let now = 1000;
        const lookup = createGrantLookup(d1() as never, () => now);

        await expect(lookup("late", "owner-late")).resolves.toBe(false);

        sqlite.exec(`INSERT INTO "member" (id, _creationTime, organizationId, userId, role, createdAt) VALUES ('m2', 0, 'org-late', 'late', 'member', 0)`);

        // Within the negative TTL the earlier "no" still stands.
        now += GRANT_NEGATIVE_CACHE_TTL_MS - 1;
        await expect(lookup("late", "owner-late")).resolves.toBe(false);

        now += 2;
        await expect(lookup("late", "owner-late")).resolves.toBe(true);

        sqlite.exec(`DELETE FROM "member" WHERE userId = 'late'`);
        sqlite.exec(`DELETE FROM "threadShares" WHERE ownerId = 'owner-late'`);

        await expect(createGrantLookup(d1() as never)("late", "owner-late")).resolves.toBe(false);
    });
});
