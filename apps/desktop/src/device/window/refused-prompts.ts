import type { RefusedPrompt } from "../../acp/types";
import type { PromptBox } from "./prompt-submit";

/** Shown when a queued prompt was refused. Fixed text: the manager's own reasons are worded for the log, not for the person. */
export const REFUSED_PROMPT_MESSAGE =
    "Your prompt was not sent: the agent was busy or a fork of this chat was being made. It is back in the prompt box, so you can send it again.";

/**
 * Puts the prompts a session refused after they were queued back into the box, and says so. A prompt typed here is cleared from the box
 * when it enters the queue, so a refusal there would otherwise lose it without a word. The refused text goes first and what was typed since
 * stays after it, a blank line apart, so nothing typed is overwritten; a box that already holds the refused text is left as it is. It never
 * sends anything. A refusal is acted on once: the first snapshot of a session only sets the mark (a window that was reloaded, or a session
 * opened later, does not bring an old refusal back), and later snapshots restore what is past the mark.
 */
export class RefusedPrompts {
    private readonly seen = new Map<string, number>();

    public constructor(
        private readonly box: PromptBox,
        private readonly notify: (message: string) => void,
    ) {}

    public apply(sessionId: string, refused: ReadonlyArray<RefusedPrompt> | undefined): void {
        const latest = Math.max(0, ...(refused ?? []).map((entry) => entry.id));
        const mark = this.seen.get(sessionId);

        this.seen.set(sessionId, Math.max(mark ?? 0, latest));

        const fresh = mark === undefined ? [] : (refused ?? []).filter((entry) => entry.id > mark);

        if (fresh.length === 0) {
            return;
        }

        const text = fresh.map((entry) => entry.text).join("\n\n");
        const typed = this.box.read();

        if (typed.trim() === "") {
            this.box.write(text);
        } else if (typed !== text) {
            this.box.write(`${text}\n\n${typed}`);
        }

        this.notify(REFUSED_PROMPT_MESSAGE);
    }
}
