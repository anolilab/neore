/**
 * Which previews ended on their own between two reads of the ports list, so the window can say so in its live status
 * region: a row's own text is not live, and a preview can end (a crash, a server that changed) while its server keeps
 * listening. Only a row seen with its preview open is announced when it is seen ended, so a list read for the first
 * time, a close the person asked for and a server that left say nothing.
 */
import type { PortRow } from "../../acp/preview/controller";

type Row = Pick<PortRow, "name" | "pid" | "port" | "preview" | "startedAt">;

/** `seen` maps a process and port to the state its preview was last read in; hand the returned one to the next call. */
export const previewTransitions = (seen: ReadonlyMap<string, string>, ports: ReadonlyArray<Row>): { announcements: string[]; seen: Map<string, string> } => {
    const next = new Map<string, string>();
    const announcements: string[] = [];

    for (const { name, pid, port, preview, startedAt } of ports) {
        if (preview === undefined) {
            continue;
        }

        const key = JSON.stringify([pid, startedAt, name, port]);

        // A share that ended is a state of its own: that it did is said once, and why.
        const share = preview.state === "open" ? preview.share : undefined;

        next.set(key, share === undefined ? preview.state : share.state);

        if (share?.state === "unshared" && seen.get(key) === "shared") {
            announcements.push(`The preview of ${name} on port ${String(port)} is no longer shared: ${share.reason}.`);
        }

        if (preview.state === "ended" && ["open", "shared", "unshared"].includes(seen.get(key) ?? "")) {
            announcements.push(`The preview of ${name} on port ${String(port)} closed: ${preview.reason}.`);
        }
    }

    return { announcements, seen: next };
};
