import type { PromptDrafts } from "./prompt-drafts";

/**
 * The prompt form's submit rule. A send belongs to the session that was open, and to the draft it was typed in, when it started: the text
 * is sent into that session, whichever session is open by the time the answer comes. The text stays in that draft until the send is
 * answered (a failed send keeps it, so nothing typed is lost), and then only the text that was sent is cleared, and only from that
 * session's draft: whatever was typed for the next prompt meanwhile is kept, and no other session's draft is looked at. The same text is
 * not sent a second time from the same session while its first send is still waiting for an answer; the same text in another session is
 * its own prompt.
 */
export class PromptSubmit {
    private readonly inFlight = new Map<string | undefined, Set<string>>();

    public constructor(
        private readonly drafts: PromptDrafts,
        private readonly send: (sessionId: string | undefined, prompt: string) => Promise<void>,
    ) {}

    /** Sends what is typed in the open session. Rejects with the send's own error, leaving the text where it is. */
    public async submit(): Promise<void> {
        const sessionId = this.drafts.open;
        const prompt = this.drafts.read(sessionId);
        const sending = this.inFlight.get(sessionId) ?? new Set<string>();

        if (prompt.trim() === "" || sending.has(prompt)) {
            return;
        }

        sending.add(prompt);
        this.inFlight.set(sessionId, sending);

        try {
            await this.send(sessionId, prompt);

            if (this.drafts.read(sessionId) === prompt) {
                this.drafts.clear(sessionId);
            }
        } finally {
            sending.delete(prompt);

            if (sending.size === 0) {
                this.inFlight.delete(sessionId);
            }
        }
    }
}
