/** The event the `nextWaitingChat` shortcut sends; `components/next-waiting-chat.tsx` answers it. */
export const NEXT_WAITING_CHAT_EVENT = "nextWaitingChat";

/**
 * The chat to open among those that wait: the one after the open chat in the section's order, wrapping around, and the first
 * one when the open chat is not among them. Undefined when none waits.
 */
export const pickNextWaitingChat = (order: ReadonlyArray<string>, currentThreadId: string | undefined): string | undefined => {
    if (order.length === 0) {
        return undefined;
    }

    const current = currentThreadId === undefined ? -1 : order.indexOf(currentThreadId);

    return order[(current + 1) % order.length];
};
