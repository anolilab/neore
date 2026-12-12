export const FORK_HELD_MESSAGE = "The prompt was not sent: this chat is being forked, or that could not be checked. Try again in a moment.";

/**
 * A prompt typed on this computer was refused because a fork of its chat is still being copied, or because the backend could not be asked
 * (`AcpManager.sendLocal`). It is a type of its own so a hook can keep its trigger and ask again, never reading the message to tell it from
 * the other reasons a prompt is not sent.
 */
export class ForkHeldError extends Error {
    public constructor() {
        super(FORK_HELD_MESSAGE);
        this.name = "ForkHeldError";
    }
}
