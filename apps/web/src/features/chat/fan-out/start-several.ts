import type { FanOutAgent } from "./fan-out-store";

/** `error.data.code` of a start the computer has no room for right now (`HOST_START_CODES.busy`): worth asking again in a moment. */
const BUSY = "HOST_START_BUSY";

/** A computer holds three calls at a time and a start with its message is two of them, so the next agent waits for the computer to take the one before. */
const BUSY_WAITS_MS: ReadonlyArray<number> = [500, 1000, 2000, 3000, 5000, 8000];

export interface AgentOutcome {
    agent: FanOutAgent;
    /** Why the agent has no chat. Absent when it has one. */
    error?: unknown;
    threadId?: string;
}

interface StartSeveralOptions {
    /** Whether the account that asked is still signed in: the rest is not started for another. */
    isCurrent: () => boolean;
    onStarting: (agent: FanOutAgent, at: number) => void;
    /** One agent. A repeat after a lost answer is the same start: its ids say so. */
    start: (agent: FanOutAgent) => Promise<{ threadId?: string }>;
    wait: (ms: number) => Promise<void>;
}

/** A refusal carries a code. Without one nobody answered, so it is not known whether the agent was started. */
const isUnanswered = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === undefined;
const isBusy = (error: unknown): boolean => (error as { data?: { code?: unknown } } | null)?.data?.code === BUSY;

const startOne = async (agent: FanOutAgent, { isCurrent, start, wait }: StartSeveralOptions): Promise<AgentOutcome> => {
    let hasAskedAgain = false;

    for (let tries = 0; ; tries += 1) {
        try {
            const { threadId } = await start(agent);

            return threadId === undefined ? { agent, error: new Error("The start answered without a chat") } : { agent, threadId };
        } catch (error) {
            const delay = BUSY_WAITS_MS[tries];
            const goesOn = isBusy(error) || (isUnanswered(error) && !hasAskedAgain);

            hasAskedAgain ||= isUnanswered(error);

            if (!goesOn || delay === undefined || !isCurrent()) {
                return { agent, error };
            }

            await wait(delay);
        }
    }
};

/** Starts the agents one after another, each on its own: one that cannot start keeps none of the others back. */
export const startSeveral = async (agents: ReadonlyArray<FanOutAgent>, options: StartSeveralOptions): Promise<AgentOutcome[]> => {
    const outcomes: AgentOutcome[] = [];

    for (const [index, agent] of agents.entries()) {
        if (!options.isCurrent()) {
            break;
        }

        options.onStarting(agent, index + 1);

        outcomes.push(await startOne(agent, options));
    }

    return outcomes;
};
