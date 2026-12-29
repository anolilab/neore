import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { HandoffEnvironment } from "./environment";

/** Takes away what an app that stopped in the middle left in this folder: all that was there before `startedAt`, when this one started. Never rejects. */
export const clearScratch = async (parent: string, startedAt: number): Promise<void> => {
    let names: string[];

    try {
        names = await readdir(parent);
    } catch {
        // None was ever made.
        return;
    }

    for (const name of names) {
        const left = path.join(parent, name);

        try {
            // eslint-disable-next-line no-await-in-loop -- a leftover is rare
            const { mtimeMs } = await stat(left);

            if (mtimeMs < startedAt) {
                // eslint-disable-next-line no-await-in-loop -- as above
                await rm(left, { force: true, recursive: true });
            }
        } catch {
            // In use, on Windows: the next start of the app finds it again.
        }
    }
};

/** A folder of this call's own under the app's data, gone when `work` has ended. One the app stopped in goes at its next start ({@link clearScratch}). */
export const withScratch = async <Result>({ scratch: parent }: Pick<HandoffEnvironment, "scratch">, work: (scratch: string) => Promise<Result>): Promise<Result> => {
    await mkdir(parent, { mode: 0o700, recursive: true });

    const scratch = await mkdtemp(path.join(parent, "handoff-"));

    try {
        return await work(scratch);
    } finally {
        await rm(scratch, { force: true, recursive: true });
    }
};
