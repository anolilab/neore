/** Why a report did not work, for the person. */
export type AgentUsageTrouble = "prices" | "read" | "refused" | "send" | "unread";

/** A report that did not work and is tried again. The message is a fixed word or a status, for the log. */
export class ReportFailedError extends Error {
    public constructor(
        public readonly kind: AgentUsageTrouble,
        message: string,
    ) {
        super(message);
        this.name = "ReportFailedError";
    }
}
