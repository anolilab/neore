/**
 * Ends what ended sessions left running. A page names a session, never a process: which programs that is comes from a reading made now, and
 * the core judges each by its pid and its start again right before it is signalled (`device-core/src/usage.rs#stop`).
 */
import type { ProcessIdentity } from "./spent";
import { identity } from "./spent";
import type { UsageWatcher } from "./watcher";

/**
 * `ended`: all of it. `gone`: there was nothing left to stop. `running`: some of it still runs after {@link GRACE_MS}, and may be forced.
 * `refused`: the system does not let this app end it.
 */
export type StopOutcome = "ended" | "gone" | "refused" | "running";

/** The core's `processStop`. */
export type StopProcess = (process: ProcessIdentity, force: boolean) => "gone" | "refused" | "signalled";

/** How long a program has to end by itself before the person is asked whether to force it. */
const GRACE_MS = 5000;
const LOOK_EVERY_MS = 500;

/** `sessionId`: what that session left; without one, what all of them did. */
export const stopLeftovers = async (
    { leftovers }: { leftovers: UsageWatcher["leftovers"] },
    stop: StopProcess,
    { force, graceMs = GRACE_MS, sessionId }: { force: boolean; graceMs?: number; sessionId?: string },
): Promise<StopOutcome> => {
    const read = async (): Promise<ProcessIdentity[]> => {
        const left = await leftovers();

        return sessionId === undefined ? [...left].flatMap(([, processes]) => processes) : (left.get(sessionId) ?? []);
    };
    const wanted = await read();

    if (wanted.length === 0) {
        return "gone";
    }

    const answers = wanted.map(({ pid, started }) => stop({ pid, started }, force));
    const asked = new Set(wanted.map((process) => identity(process)));

    for (let waited = 0; waited < graceMs; waited += LOOK_EVERY_MS) {
        // eslint-disable-next-line no-await-in-loop -- one look after the other
        await new Promise((resolve) => {
            setTimeout(resolve, LOOK_EVERY_MS);
        });

        // eslint-disable-next-line no-await-in-loop -- as above
        const left = await read();

        if (left.every((process) => !asked.has(identity(process)))) {
            return "ended";
        }
    }

    return answers.includes("refused") ? "refused" : "running";
};
