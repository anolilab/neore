/**
 * What the window takes from the agent's list of background processes: a closed set of states, bounded numbers, a command that is cut
 * and scrubbed again, and no row that does not fit. The agent is not trusted with what is drawn.
 */
import { describe, expect, it } from "vitest";

import { isProcessId, MAX_COMMAND_CHARS, MAX_PROCESS_ROWS, readProcessList, readProcessRow, readStoppedProcess } from "./processes";

const row = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    return { command: "npm run dev", id: "p1", outputBytes: 12, runtimeMs: 3400, startedAt: 1_700_000_000_000, state: "running", ...overrides };
};

const keep = (text: string): string => text;

describe("a process row", () => {
    it("is taken field by field", () => {
        expect(readProcessRow(row(), keep)).toEqual({ command: "npm run dev", id: "p1", outputBytes: 12, runtimeMs: 3400, startedAt: 1_700_000_000_000, state: "running" });
        expect(readProcessRow(row({ exitCode: 3, signal: "SIGKILL", state: "exited" }), keep)).toMatchObject({ exitCode: 3, signal: "SIGKILL", state: "exited" });
    });

    it("is dropped when a field is not what it should be", () => {
        for (const bad of [
            row({ id: "p1; rm -rf" }),
            row({ id: "1" }),
            row({ state: "paused" }),
            row({ runtimeMs: -1 }),
            row({ runtimeMs: 1.5 }),
            row({ outputBytes: "12" }),
            row({ startedAt: NaN }),
            row({ command: 7 }),
            "p1",
            null,
        ]) {
            expect(readProcessRow(bad, keep)).toBeUndefined();
        }
    });

    it("drops a signal that is not a signal's name and an exit code that is not a whole number", () => {
        const taken = readProcessRow(row({ exitCode: 1.5, signal: "<img src=x>", state: "exited" }), keep);

        expect(taken).toBeDefined();
        expect(taken).not.toHaveProperty("signal");
        expect(taken).not.toHaveProperty("exitCode");
    });

    it("keeps the first line of the command, scrubbed again, and cuts it", () => {
        const scrub = (text: string): string => text.replaceAll("sk-planted", "[secret removed]");

        const scrubbed = readProcessRow(row({ command: "echo sk-planted\nsecond line" }), scrub);
        const cut = readProcessRow(row({ command: "x".repeat(1000) }), keep);

        const emoji = readProcessRow(row({ command: `${"x".repeat(MAX_COMMAND_CHARS - 1)}😀` }), keep);

        expect(scrubbed?.command).toBe("echo [secret removed]");
        expect(cut?.command).toHaveLength(MAX_COMMAND_CHARS);
        expect(emoji?.command).toBe("x".repeat(MAX_COMMAND_CHARS - 1));
    });
});

describe("the list", () => {
    it("holds at most sixteen rows, each id once, in the order they were started", () => {
        const many = Array.from({ length: 40 }, (_unused, index) => row({ id: `p${String(40 - index)}` }));
        const rows = readProcessList({ processes: [...many, row({ id: "p40" })] }, keep);

        expect(rows).toHaveLength(MAX_PROCESS_ROWS);
        expect(new Set(rows.map((entry) => entry.id)).size).toBe(MAX_PROCESS_ROWS);
        const numbers = rows.map((entry) => Number(entry.id.slice(1)));

        expect(numbers).toEqual(numbers.toSorted((left, right) => left - right));
    });

    it("skips a row that does not fit and refuses an answer that is not a list", () => {
        expect(readProcessList({ processes: [row(), { id: "p2" }, "x"] }, keep).map((entry) => entry.id)).toEqual(["p1"]);
        expect(() => readProcessList({}, keep)).toThrow("did not answer with a list");
        expect(() => readProcessList(null, keep)).toThrow("did not answer with a list");
    });

    it("reads the answer to a stop as one process, or refuses it", () => {
        expect(readStoppedProcess({ process: row({ state: "stopped" }) }, keep).state).toBe("stopped");
        expect(() => readStoppedProcess({ process: { id: "p1" } }, keep)).toThrow("did not say where the process stands");
        expect(() => readStoppedProcess({}, keep)).toThrow("did not say where the process stands");
    });
});

describe("a process id", () => {
    it("is p and a number, and nothing else", () => {
        expect(["p1", "p12", "p123456789"].every((id) => isProcessId(id))).toBe(true);
        expect(["", "p", "p0x1", "P1", "p1 ", " p1", "p1234567890", "../p1", 1, undefined].some((id) => isProcessId(id))).toBe(false);
    });
});
