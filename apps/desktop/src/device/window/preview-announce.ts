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

    for (const port of ports) {
        const state = port.preview?.state;

        if (state === undefined) {
            continue;
        }

        const key = JSON.stringify([port.pid, port.startedAt, port.name, port.port]);

        next.set(key, state);

        if (port.preview?.state === "ended" && seen.get(key) === "open") {
            announcements.push(`The preview of ${port.name} on port ${String(port.port)} closed: ${port.preview.reason}.`);
        }
    }

    return { announcements, seen: next };
};
