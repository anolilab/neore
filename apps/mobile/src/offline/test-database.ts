import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SqlDatabase, SqlParameter as SqlParametereter } from "./sql";

/** A SQLite behind the same async seam expo-sqlite fills in the app: the cache in memory unless a file is named, `kept` in a file that goes with `close`. Tests only. */
export const createTestDatabase = ({ cacheFile = ":memory:", keptFile }: { cacheFile?: string; keptFile?: string } = {}): SqlDatabase & { close: () => void } => {
    const database = new DatabaseSync(cacheFile);
    const folder = keptFile === undefined ? mkdtempSync(join(tmpdir(), "neore-kept-")) : undefined;
    const keptPath = keptFile ?? join(folder ?? "", "kept.db");

    return {
        close: () => {
            database.close();

            if (folder !== undefined) {
                rmSync(folder, { force: true, recursive: true });
            }
        },
        execAsync: async (source) => {
            database.exec(source);
        },
        getAllAsync: async <T>(source: string, params: SqlParametereter[] = []) => database.prepare(source).all(...params) as T[],
        kept: {
            path: async () => keptPath,
            remove: async () => {
                rmSync(keptPath, { force: true });
            },
        },
        runAsync: async (source, params = []) => {
            database.prepare(source).run(...params);
        },
        withTransactionAsync: async (task) => {
            database.exec("BEGIN");

            try {
                await task();
                database.exec("COMMIT");
            } catch (error) {
                database.exec("ROLLBACK");

                throw error;
            }
        },
    };
};
