/** The text box the prompt form sends from: what is typed now, and a way to replace it. */
export interface PromptBox {
    read: () => string;
    write: (text: string) => void;
}

/**
 * One draft per session over the one text box. The box shows the open session's draft; a session that is not open keeps its own, so what is
 * typed in one session is never shown in, merged into or sent from another. Reads and writes name the session: they reach the box only
 * while that session is the open one, else its kept draft. What is typed while no session is open goes to the first session opened, if
 * that one has no draft yet.
 */
export class PromptDrafts {
    private current: string | undefined;

    private readonly kept = new Map<string | undefined, string>();

    /** Sessions whose draft holds words that were not typed in this window. */
    private readonly mixed = new Set<string | undefined>();

    /** Sessions whose draft ever held such words: an undo can bring them back, also after a send. */
    private readonly wasMixed = new Set<string | undefined>();

    public constructor(private readonly box: PromptBox) {}

    /** The open session (`undefined`: none). */
    public get open(): string | undefined {
        return this.current;
    }

    /** The open session changed. Call it from the one place that changes it, before the new session's snapshot is applied. */
    public select(sessionId: string | undefined): void {
        if (sessionId === this.current) {
            return;
        }

        const incoming = this.kept.get(sessionId) ?? "";

        this.kept.delete(sessionId);

        // Typed with no session open and the opened one has nothing yet: the text goes on into it.
        if (this.current !== undefined || incoming.trim() !== "") {
            this.keep(this.current, this.box.read());
            this.box.write(incoming);
        }

        this.current = sessionId;
    }

    public read(sessionId: string | undefined): string {
        return sessionId === this.current ? this.box.read() : (this.kept.get(sessionId) ?? "");
    }

    public write(sessionId: string | undefined, text: string): void {
        if (sessionId === this.current) {
            this.box.write(text);
        } else {
            this.keep(sessionId, text);
        }
    }

    public clear(sessionId: string | undefined): void {
        this.write(sessionId, "");
        this.mixed.delete(sessionId);
    }

    /** Words that were not typed in this window went into the session's draft: it counts as not typed until it is sent. */
    public markMixed(sessionId: string): void {
        this.mixed.add(sessionId);
        this.wasMixed.add(sessionId);
    }

    /** An undo or a redo changed the open session's draft. */
    public undone(): void {
        if (this.wasMixed.has(this.current)) {
            this.mixed.add(this.current);
        }
    }

    /** Whether everything in the session's draft was typed in this window. */
    public isTyped(sessionId: string): boolean {
        return !this.mixed.has(sessionId);
    }

    private keep(sessionId: string | undefined, text: string): void {
        if (text === "") {
            this.kept.delete(sessionId);
        } else {
            this.kept.set(sessionId, text);
        }
    }
}
