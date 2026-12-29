/**
 * The clock on one `session/load`. The agent replays the whole history before it answers, so a long chat takes minutes, and only its silence says that it
 * is stuck: the limit counts from the last update of the session it loads. A load is over after {@link LOAD_MAX_MS} all the same, for an agent that sends
 * for ever.
 */

/** How long the agent may send nothing of the session it loads. */
export const LOAD_SILENCE_MS = 120_000;
/** The longest a load may take. The backend waits for as long (`SESSION_LOAD_MAX_MS` in `backend/lunora/acp/lib/constants.ts`, whose test reads this). */
export const LOAD_MAX_MS = 15 * 60_000;
/** How often the caller is told that the load goes on: well inside the two minutes the backend gives a session that says nothing (`START_GRACE_MS`). */
const LOADING_REPORT_MS = 30_000;

export class LoadWatch {
    private restart: (() => void) | undefined;

    public constructor(private readonly onLoading?: () => void) {}

    /** The agent sent something of the session it loads. */
    public alive(): void {
        this.restart?.();
    }

    /** The answer of the load, or an error once the agent was silent for too long or took too long. */
    public async wait<Value>(load: Promise<Value>): Promise<Value> {
        let silence: ReturnType<typeof setTimeout> | undefined;
        let longest: ReturnType<typeof setTimeout> | undefined;
        const report = setInterval(() => this.onLoading?.(), LOADING_REPORT_MS);

        try {
            return await Promise.race([
                load,
                new Promise<never>((_resolve, reject) => {
                    const giveUp = (): void => reject(new Error("the agent did not finish loading the session"));

                    this.restart = () => {
                        clearTimeout(silence);
                        silence = setTimeout(giveUp, LOAD_SILENCE_MS);
                    };
                    this.restart();
                    longest = setTimeout(giveUp, LOAD_MAX_MS);
                }),
            ]);
        } finally {
            this.restart = undefined;
            clearInterval(report);
            clearTimeout(silence);
            clearTimeout(longest);
        }
    }
}
