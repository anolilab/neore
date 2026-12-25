import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { HandoffEnvironment } from "./environment";

/** A folder older than this was left by an app that stopped in the middle. */
const STALE_MS = 60 * 60_000;

/** A folder of this call's own under the app's data, gone when `work` has ended. Ones an earlier run left are taken away first. */
export const withScratch = async <Result>(env: Pick<HandoffEnvironment, "now" | "scratch">, work: (scratch: string) => Promise<Result>): Promise<Result> => {
    const parent = env.scratch;
    const now = (env.now ?? Date.now)();

    await mkdir(parent, { mode: 0o700, recursive: true });

    const names = await readdir(parent);

    for (const name of names) {
        const left = path.join(parent, name);

        try {
            // eslint-disable-next-line no-await-in-loop -- a leftover is rare
            const { mtimeMs } = await stat(left);

            if (now - mtimeMs > STALE_MS) {
                // eslint-disable-next-line no-await-in-loop -- as above
                await rm(left, { force: true, recursive: true });
            }
        } catch {
            // Another run took it away.
        }
    }

    const scratch = await mkdtemp(path.join(parent, "handoff-"));

    try {
        return await work(scratch);
    } finally {
        await rm(scratch, { force: true, recursive: true });
    }
};
