import { DatabaseSync } from "node:sqlite";

import type { D1PreparedStatementLike } from "@lunora/d1";

/** The slice of D1 that raw readers use (`prepare`, `bind`, `first`, `all`, `run`), over a real in-memory SQLite. */
export const createSqliteD1 = (ddl: string) => {
    const sqlite = new DatabaseSync(":memory:");
    const log: string[] = [];

    sqlite.exec(ddl);

    const statement = (sql: string, values: unknown[]): D1PreparedStatementLike => {
        const prepared = sqlite.prepare(sql);

        return {
            all: async <T>() => {
                log.push(sql);

                return { results: prepared.all(...(values as never[])) as T[], success: true };
            },
            bind: (...next: unknown[]) => statement(sql, next),
            first: async <T>() => {
                log.push(sql);

                return (prepared.get(...(values as never[])) ?? null) as T | null;
            },
            raw: async () => [],
            run: async () => {
                log.push(sql);
                prepared.run(...(values as never[]));

                return { success: true };
            },
        };
    };

    return { log, prepare: (sql: string): D1PreparedStatementLike => statement(sql, []), sqlite };
};
