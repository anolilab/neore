/**
 * One reading at a time, shared by all who ask at the same moment. A reading that takes too long is dropped, and the next one is held
 * back, longer each time: a computer that is that slow must not be asked more often.
 */
import type { ProcessReader } from "../load-agents";
import type { ProcessUsage } from "./spent";

type Read = ProcessReader["table"];

/** Whoever asks within this time after a reading gets the same one. */
const FRESH_MS = 1000;
const DEADLINE_MS = 500;
const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 5 * 60_000;

export const shareReadings = (read: Read, now: () => number = Date.now): Read => {
    let last: { at: number; hasDisk: boolean; roots: ReadonlySet<number>; table: ProcessUsage[] } | undefined;
    let pause = { ms: 0, until: 0 };
    let pending: Promise<unknown> | undefined;
    /** One that was dropped may still run: it cannot be called off. */
    let isRunning = false;

    const take = async (...request: Parameters<Read>): Promise<ProcessUsage[]> => {
        const reading = (async () => {
            isRunning = true;

            try {
                return await read(...request);
            } finally {
                isRunning = false;
            }
        })();
        let timer: ReturnType<typeof setTimeout> | undefined;

        try {
            const table = await Promise.race([
                reading,
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(reject, DEADLINE_MS, new Error("reading what the programs use took too long"));
                }),
            ]);

            last = { at: now(), hasDisk: request[3] === true, roots: new Set(request[0]), table };
            pause = { ms: 0, until: 0 };

            return table;
        } catch (error) {
            const ms = Math.min(LONGEST_PAUSE_MS, pause.ms === 0 ? FIRST_PAUSE_MS : pause.ms * 2);

            pause = { ms, until: now() + ms };

            throw error;
        } finally {
            clearTimeout(timer);
        }
    };

    return async (roots, known, groups, disk = false) => {
        while (pending !== undefined) {
            // eslint-disable-next-line no-await-in-loop -- another may have begun meanwhile
            await pending;
        }

        const age = last === undefined ? Infinity : now() - last.at;

        if (last !== undefined && age >= 0 && age < FRESH_MS && (!disk || last.hasDisk) && roots.every((root) => last?.roots.has(root))) {
            return last.table;
        }

        // A clock set back must not hold it longer than the pause was meant to be.
        if (isRunning || (now() < pause.until && pause.until - now() <= pause.ms)) {
            throw new Error("reading what the programs use is held back after a slow one");
        }

        const reading = take(roots, known, groups, disk);

        pending = (async () => {
            try {
                await reading;
            } catch {
                // For whoever asked for it.
            } finally {
                pending = undefined;
            }
        })();

        return await reading;
    };
};
