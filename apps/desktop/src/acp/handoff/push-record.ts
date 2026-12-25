import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { isRecord } from "../signed-post";
import { isCommitId } from "./repo";

/**
 * What this computer pushed for a handoff, written before the push and kept until the branch is deleted: a push whose end nobody heard (a crash, a line that
 * broke) can then still be told apart from a branch somebody else made. Under the app's own data, where nothing that runs in the repository can change it.
 */
export interface PushRecord {
    at: number;
    commit: string;
}

const fileOf = (folder: string, id: string): string => path.join(folder, `${id}.json`);

/** Rejects when this handoff has one already: its branch is pushed once. */
export const keepPushRecord = async (folder: string, id: string, record: PushRecord): Promise<void> => {
    await mkdir(folder, { mode: 0o700, recursive: true });
    await writeFile(fileOf(folder, id), JSON.stringify(record), { flag: "wx", mode: 0o600 });
};

export const pushRecordOf = async (folder: string, id: string): Promise<PushRecord | undefined> => {
    try {
        const record: unknown = JSON.parse(await readFile(fileOf(folder, id), "utf8"));

        return isRecord(record) && typeof record.at === "number" && typeof record.commit === "string" && isCommitId(record.commit)
            ? { at: record.at, commit: record.commit }
            : undefined;
    } catch {
        return undefined;
    }
};

export const dropPushRecord = async (folder: string, id: string): Promise<void> => {
    await rm(fileOf(folder, id), { force: true });
};
