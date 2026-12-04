/** The text box the prompt form sends from: what is typed now, and a way to empty it or to replace it. */
export interface PromptBox {
    clear: () => void;
    read: () => string;
    write: (text: string) => void;
}

/**
 * The prompt form's submit rule. The text stays in the box until the send is answered (a failed send keeps it, so nothing typed is
 * lost), and then only the text that was sent is cleared: whatever was typed for the next prompt meanwhile is kept. The same text is
 * not sent a second time while its first send is still waiting for an answer.
 */
export class PromptSubmit {
    private readonly inFlight = new Set<string>();

    public constructor(
        private readonly box: PromptBox,
        private readonly send: (prompt: string) => Promise<void>,
    ) {}

    /** Sends what is typed. Rejects with the send's own error, leaving the text where it is. */
    public async submit(): Promise<void> {
        const prompt = this.box.read();

        if (prompt.trim() === "" || this.inFlight.has(prompt)) {
            return;
        }

        this.inFlight.add(prompt);

        try {
            await this.send(prompt);

            if (this.box.read() === prompt) {
                this.box.clear();
            }
        } finally {
            this.inFlight.delete(prompt);
        }
    }
}
