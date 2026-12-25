/** The agent's background processes as rows of a list. Its sibling in the desktop is `apps/desktop/src/acp/processes.ts`. */
import { isRecord } from "../acp";
import type { PanelItem } from "./panel";

/** The agent keeps 8 per session and 16 in all. */
const MAX_ROWS = 16;
const PROCESS_ID = /^p\d{1,9}$/u;

const STATES: Record<string, string> = { exited: "ended", running: "running", stopped: "stopped", timedOut: "ended: time was up" };

/** The rows of a `neore/processes` answer; an entry that does not fit is left out. The command is the agent's word, the state ours. */
export const readProcesses = (answer: unknown, redact: (text: string) => string): PanelItem[] => {
    const listed: unknown[] = isRecord(answer) && Array.isArray(answer["processes"]) ? answer["processes"] : [];

    return listed.slice(0, MAX_ROWS).flatMap((row) => {
        if (!isRecord(row)) {
            return [];
        }

        const { command, exitCode, id, runtimeMs, state } = row;

        if (typeof command !== "string" || typeof id !== "string" || typeof state !== "string" || !PROCESS_ID.test(id) || !Object.hasOwn(STATES, state)) {
            return [];
        }

        const time = typeof runtimeMs === "number" && Number.isFinite(runtimeMs) ? ` ${String(Math.round(Math.max(0, runtimeMs) / 1000))} s` : "";
        const code = typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? `, exit code ${String(exitCode)}` : "";

        return [{ detail: `(${id} ${STATES[state] ?? ""}${time}${code})`, name: redact(command), value: id }];
    });
};
