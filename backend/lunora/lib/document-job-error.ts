/** Why the text of a finished document job cannot be made, and will not be by trying again: the row fails with this reason (`agent/extraction-assemble.ts`). */
export type DocumentJobFailure = "failed" | "no_text" | "too_large";

export class DocumentJobError extends Error {
    public readonly reason: DocumentJobFailure;

    public constructor(reason: DocumentJobFailure, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "DocumentJobError";
        this.reason = reason;
    }
}
