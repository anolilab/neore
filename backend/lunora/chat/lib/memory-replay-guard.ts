import type { ModelMessage } from "ai";

/**
 * What a resumed run's context passes its model messages through BEFORE any compression: it withholds the results of memory tools
 * when they may no longer be sent (`recheckMemoryEachStep`). Compression copies a tool result's text into a plain summary, where
 * no later step can recognise it as a memory result.
 */
export type MemoryReplayGuard = (messages: ModelMessage[]) => Promise<ModelMessage[]>;

/** The agent forwards the action ctx down to the code that compresses, which reads the guard off it as it reads the run's organization. */
export const setMemoryReplayGuard = (ctx: object, guard: MemoryReplayGuard | undefined): void => {
    (ctx as { memoryReplayGuard?: MemoryReplayGuard }).memoryReplayGuard = guard;
};

/** `messages` as the run's guard lets them be compressed and sent: unchanged (the same array) for a run with none. */
export const guardMemoryReplay = async (ctx: object, messages: ModelMessage[]): Promise<ModelMessage[]> => {
    const { memoryReplayGuard } = ctx as { memoryReplayGuard?: MemoryReplayGuard };

    return memoryReplayGuard ? await memoryReplayGuard(messages) : messages;
};
