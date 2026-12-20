/**
 * The local audit of the files view: one JSON line per request (when, which operation, the relative path, how much, what came of
 * it). It lives in a file of this computer's own, read by nothing in the app and sent nowhere, so the person can see what the
 * page looked at. The file is kept to about two MiB: past one it is moved aside once and a new one starts.
 */
import { appendFileSync, renameSync, statSync } from "node:fs";

import type { HostFilesInput } from "../device/validate";

/** One local audit line: where in the folder, how much, what came of it, and when. Written to a file on this computer only. */
export interface AuditLine {
    at: number;
    op: HostFilesInput["op"];
    outcome: string;
    /** A relative path (read, list) or the name query (search). Never leaves this computer. */
    rel: string;
    /** Bytes of a file, or the number of entries or hits. */
    size: number;
}

export const MAX_AUDIT_BYTES = 1024 * 1024;

/** Appends one audit line to `file`; a line that cannot be written is lost, and that is said without the path in it. */
export const writeAuditLine = (file: string, log: (message: string) => void, line: AuditLine): void => {
    try {
        try {
            if (statSync(file).size > MAX_AUDIT_BYTES) {
                renameSync(file, `${file}.1`);
            }
        } catch {
            // No file yet.
        }

        appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {
        // A file that cannot be written must not stop the view.
        log("the files view could not write its audit line");
    }
};
