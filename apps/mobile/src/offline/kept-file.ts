import type { SqlDatabase } from "./sql";

/**
 * What a person typed and only this phone has, in a second file attached as `kept` (`database.ts`), which the system does not empty. It names its
 * account itself, since the cache beside it can be gone. Its tables are never dropped: a change of them needs a step that keeps the rows.
 */
const KEPT_SCHEMA = `
CREATE TABLE IF NOT EXISTS kept.kept_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kept.chat_drafts (
    chat_key TEXT PRIMARY KEY NOT NULL,
    text TEXT NOT NULL,
    draft_from TEXT,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kept.unsent_prompts (
    id TEXT PRIMARY KEY NOT NULL,
    chat_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    value TEXT NOT NULL
);
`;

/** SQLite's words for a file that will never open again. A locked file, a full disk or a folder that is not there passes, and deletes nothing. */
const DAMAGED = /file is not a database|malformed|unsupported file format/u;

export const letGoOfKept = async (database: SqlDatabase): Promise<void> => {
    await database.execAsync("DETACH DATABASE kept");
};

/** Attaches the file at `path` once every page of it reads well. */
const attachSound = async (database: SqlDatabase, path: string): Promise<void> => {
    await database.runAsync("ATTACH DATABASE ? AS kept", [path]);

    try {
        const [check] = await database.getAllAsync<{ quick_check: string }>("PRAGMA kept.quick_check(1)");

        if (check?.quick_check !== "ok") {
            throw new Error("the file is malformed");
        }

        await database.execAsync(KEPT_SCHEMA);
    } catch (error) {
        await letGoOfKept(database);

        throw error;
    }
};

/**
 * Attaches an empty `kept` in memory in place of the file, which stays as it is: the saved chats do not need it, and the drafts are missing until the
 * app starts again.
 */
export const attachStandIn = async (database: SqlDatabase, error: unknown): Promise<void> => {
    // eslint-disable-next-line no-console -- no logger in the app; the drafts are missing, but not silently
    console.warn("Could not open the saved drafts.", error);
    await database.execAsync("ATTACH DATABASE ':memory:' AS kept");
    await database.execAsync(KEPT_SCHEMA);
};

/** Attaches `kept` where it is not yet, made anew when its file is damaged. Answers whether it is the file, and not the stand-in. */
export const attachKept = async (database: SqlDatabase): Promise<boolean> => {
    const databases = await database.getAllAsync<{ file: string | null; name: string }>("PRAGMA database_list");
    const attached = databases.find(({ name }) => name === "kept");

    if (attached !== undefined) {
        return Boolean(attached.file);
    }

    try {
        const path = await database.kept.path();

        try {
            await attachSound(database, path);
        } catch (error) {
            if (!(error instanceof Error && DAMAGED.test(error.message))) {
                throw error;
            }

            await database.kept.remove();
            await attachSound(database, path);
        }

        return true;
    } catch (error) {
        await attachStandIn(database, error);

        return false;
    }
};
