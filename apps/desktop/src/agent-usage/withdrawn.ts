/** Nobody wants the report any more: the switch went off, or the pairing changed. */
export class ReportWithdrawnError extends Error {
    public constructor() {
        super("the report is not wanted any more");
        this.name = "ReportWithdrawnError";
    }
}
