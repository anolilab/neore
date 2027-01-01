/**
 * The background processes of Neore's own agent (its `s4b` arm), as the person sees them: read from the agent's answers to
 * `neore/processes` and `neore/stopProcess`. The agent is not trusted with what the window draws, so a row is rebuilt field by field
 * (a closed set of states, bounded numbers, a command cut and scrubbed again) and a row that does not fit is dropped.
 */
import { cutText } from "@neore/ai/utils";

/** The most rows one list shows; the agent keeps 8 per session and 16 in all. */
export const MAX_PROCESS_ROWS = 16;

/** The most characters of a command a row keeps. */
export const MAX_COMMAND_CHARS = 200;

export const PROCESS_STATES = ["running", "exited", "stopped", "timedOut"] as const;

export type ProcessState = (typeof PROCESS_STATES)[number];

export interface ProcessRow {
    /** The first line of the command, as the model is shown it. */
    command: string;
    /** Set once it ended on its own or by a stop. */
    exitCode?: number;
    /** `p1`, `p2`, …: the agent's name for it in this session. */
    id: string;
    /** Bytes of output the agent holds for it (the last part of what it wrote, at most 1 MiB). */
    outputBytes: number;
    runtimeMs: number;
    signal?: string;
    /** Milliseconds since the Unix epoch. */
    startedAt: number;
    state: ProcessState;
}

const PROCESS_ID = /^p\d{1,9}$/u;
const SIGNAL = /^[A-Z][A-Z0-9]{1,15}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The id of a process as the agent names it; nothing else is sent back to the agent. */
export const isProcessId = (value: unknown): value is string => typeof value === "string" && PROCESS_ID.test(value);

const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const isState = (value: unknown): value is ProcessState => (PROCESS_STATES as ReadonlyArray<unknown>).includes(value);

/** One row of the agent's list, or `undefined` when it is not one. `scrub` removes what the session holds secret from the command. */
export const readProcessRow = (value: unknown, scrub: (text: string) => string): ProcessRow | undefined => {
    if (!isRecord(value)) {
        return undefined;
    }

    const { command, exitCode, id, outputBytes, runtimeMs, signal, startedAt, state } = value;
    const output = count(outputBytes);
    const runtime = count(runtimeMs);
    const started = count(startedAt);

    if (output === undefined || runtime === undefined || started === undefined || typeof command !== "string" || !isProcessId(id) || !isState(state)) {
        return undefined;
    }

    return {
        command: cutText(scrub(command).split("\n", 1)[0] ?? "", MAX_COMMAND_CHARS),
        id,
        outputBytes: output,
        runtimeMs: runtime,
        startedAt: started,
        state,
        ...typeof exitCode === "number" && Number.isSafeInteger(exitCode) && { exitCode },
        ...typeof signal === "string" && SIGNAL.test(signal) && { signal },
    };
};

const byNumber = (left: ProcessRow, right: ProcessRow): number => Number(left.id.slice(1)) - Number(right.id.slice(1));

/** The rows of a `neore/processes` answer: at most {@link MAX_PROCESS_ROWS}, each id once, in the order they were started. */
export const readProcessList = (answer: unknown, scrub: (text: string) => string): ProcessRow[] => {
    const listed = isRecord(answer) && Array.isArray(answer.processes) ? (answer.processes as unknown[]) : undefined;

    if (listed === undefined) {
        throw new Error("the agent did not answer with a list of processes");
    }

    const rows: ProcessRow[] = [];
    const seen = new Set<string>();

    for (const value of listed) {
        const row = readProcessRow(value, scrub);

        if (row !== undefined && !seen.has(row.id) && rows.length < MAX_PROCESS_ROWS) {
            seen.add(row.id);
            rows.push(row);
        }
    }

    return rows.toSorted(byNumber);
};

/** The process a `neore/stopProcess` answer says where it stands. */
export const readStoppedProcess = (answer: unknown, scrub: (text: string) => string): ProcessRow => {
    const row = isRecord(answer) ? readProcessRow(answer.process, scrub) : undefined;

    if (row === undefined) {
        throw new Error("the agent did not say where the process stands");
    }

    return row;
};
