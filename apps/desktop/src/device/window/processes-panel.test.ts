/**
 * The background-processes panel's rules: state is always in words, a Stop names its process, and nothing read or clicked for one session
 * reaches the screen or the agent of another.
 */
import { describe, expect, it } from "vitest";

import type { ProcessRow } from "../../acp/processes";
import { formatRuntime, PROCESSES_MIN_GAP_MS, ProcessesPanelModel, rowText, stateText, statusText, stopLabel } from "./processes-panel";

const row = (overrides: Partial<ProcessRow> = {}): ProcessRow => {
    return { command: "npm run dev", id: "p1", outputBytes: 12, runtimeMs: 65_000, startedAt: 1_700_000_000_000, state: "running", ...overrides };
};

describe("the words of a process", () => {
    it("says how long it ran in plain units", () => {
        expect(formatRuntime(0)).toBe("0 s");
        expect(formatRuntime(45_900)).toBe("45 s");
        expect(formatRuntime(125_000)).toBe("2 min 5 s");
        expect(formatRuntime(2 * 3_600_000 + 4 * 60_000 + 30_000)).toBe("2 h 4 min");
    });

    it("says every state in words, so colour never carries it", () => {
        expect(stateText(row())).toBe("running");
        expect(stateText(row({ state: "stopped" }))).toBe("stopped");
        expect(stateText(row({ state: "timedOut" }))).toBe("ended at its time limit");
        expect(stateText(row({ exitCode: 3, state: "exited" }))).toBe("exited with code 3");
        expect(stateText(row({ signal: "SIGSEGV", state: "exited" }))).toBe("ended by SIGSEGV");
        expect(stateText(row({ state: "exited" }))).toBe("exited");
    });

    it("puts the id, the command, the state, the time and the output in one line", () => {
        expect(rowText(row())).toBe("p1: npm run dev — running, running for 1 min 5 s, 12 bytes of output");
        expect(rowText(row({ exitCode: 0, state: "exited" }))).toBe("p1: npm run dev — exited with code 0, ran for 1 min 5 s, 12 bytes of output");
    });

    it("names the process on its Stop button", () => {
        expect(stopLabel(row())).toBe("Stop p1 (npm run dev) and everything it started");
    });

    it("counts what the list holds, for the live region", () => {
        expect(statusText([])).toBe("No background processes.");
        expect(statusText([row()])).toBe("1 background process, 1 running.");
        expect(statusText([row(), row({ id: "p2", state: "stopped" })])).toBe("2 background processes, 1 running.");
    });
});

describe("what the panel may draw and send", () => {
    it("drops a read that finishes after the open session changed", () => {
        const panel = new ProcessesPanelModel();

        panel.select("a");

        const token = panel.begin(1000);

        panel.select("b");

        expect(panel.accepts(token, "a")).toBe(false);
        expect(panel.accepts(panel.begin(2000), "b")).toBe(true);
    });

    it("drops an older read once a newer one began, and one for a session that is not open", () => {
        const panel = new ProcessesPanelModel();

        panel.select("a");

        const older = panel.begin(1000);
        const newer = panel.begin(1100);

        expect(panel.accepts(older, "a")).toBe(false);
        expect(panel.accepts(newer, "a")).toBe(true);
        expect(panel.accepts(newer, "other")).toBe(false);
    });

    it("reads again only after a gap, unless asked to, and never with no session", () => {
        const panel = new ProcessesPanelModel();

        expect(panel.due(10_000)).toBe(false);

        panel.select("a");
        expect(panel.due(10_000)).toBe(true);
        panel.begin(10_000);
        expect(panel.due(10_000 + PROCESSES_MIN_GAP_MS - 1)).toBe(false);
        expect(panel.due(10_000 + PROCESSES_MIN_GAP_MS - 1, true)).toBe(true);
        expect(panel.due(10_000 + PROCESSES_MIN_GAP_MS)).toBe(true);
    });

    it("lets a Stop through once, and never for a row drawn for another session", () => {
        const panel = new ProcessesPanelModel();

        panel.select("a");

        expect(panel.beginStop("b", "p1")).toBe(false);
        expect(panel.beginStop("a", "p1")).toBe(true);
        expect(panel.beginStop("a", "p1")).toBe(false);
        expect(panel.isStopping("p1")).toBe(true);
        expect(panel.beginStop("a", "p2")).toBe(true);

        panel.endStop("p1");
        expect(panel.beginStop("a", "p1")).toBe(true);
    });

    it("forgets a Stop that was going when the session changed", () => {
        const panel = new ProcessesPanelModel();

        panel.select("a");
        panel.beginStop("a", "p1");
        panel.select("b");
        panel.select("a");

        expect(panel.beginStop("a", "p1")).toBe(true);
    });
});
