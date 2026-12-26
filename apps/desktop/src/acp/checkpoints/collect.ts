import type { AgentProcess } from "../process";
import { createSpawner, unixGroup } from "../process";
import { storeConfig } from "./git";
import type { CheckpointStore } from "./store";

/** Longest a repack of a store may take. It runs beside everything else, so this only ends one that hangs. */
const COLLECT_TIMEOUT_MS = 30 * 60 * 1000;

/** `--force`: git takes a lock file that a killed run left behind for a run of another program, if its process number is in use again. */
const COLLECT = ["gc", "--force", "--prune=now", "--quiet"];

/** A repack of a store that runs now. */
export interface Collecting {
    /** Whether git finished it. Never rejects. */
    done: Promise<boolean>;
    /** Ends it, and resolves once nothing of it runs any more. The first signal is sent before this returns, so an app that quits need not wait. */
    stop: () => Promise<void>;
}

/**
 * Lets the objects go that no checkpoint needs, and packs the rest. git does this with processes of its own, which a signal to the first does not
 * reach, and one that went on would delete objects under a capture. So it is started as an agent is: in a group that is ended as one, at a low
 * priority, and gone when the app is.
 */
export const startCollect = (store: CheckpointStore): Collecting => {
    const child: AgentProcess = createSpawner(unixGroup)(
        {
            args: ["--git-dir", store.gitDir, ...storeConfig(), ...COLLECT],
            command: "git",
            cwd: store.directory,
            env: Object.fromEntries(Object.entries(store.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
            firstParty: false,
            gatewayRoute: false,
            scratch: false,
            secretNames: [],
        },
        "checkpoints",
    );
    const timer = setTimeout(() => {
        // eslint-disable-next-line unicorn/prefer-await -- a timer callback: `done` tells how it ended
        child.stop().catch(() => {});
    }, COLLECT_TIMEOUT_MS);

    return {
        done: (async () => {
            const { code } = await child.exited;

            clearTimeout(timer);

            return code === 0;
        })(),
        stop: async () => {
            await child.stop();
        },
    };
};
