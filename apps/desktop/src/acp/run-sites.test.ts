import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const here = import.meta.dirname;
const TEST_FILE = /\.test\.ts$/u;

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "testing" ? [] : sourceFiles(full);
        }

        return entry.name.endsWith(".ts") && !TEST_FILE.test(entry.name) ? [full] : [];
    });

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

/**
 * The step a checkpoint's `before` state hangs on: every prompt reaches the agent through `AgentSession.run`, from one of its three call
 * sites (an idle session, a queued prompt whose `beforeRun` was awaited, and the queue's drain). A typed-on-computer prompt, a file-event hook's
 * and the app's own send all end in `AgentSession.send`. `run` hands the prompt to `prompt`, which records the folder (`recordBefore`, awaited,
 * with the session already busy and the turn already started) before the one `session/prompt` request. A fourth route to `session/prompt` would
 * skip that step, so it fails here until it is routed through `run`.
 */
describe("every prompt reaches the agent through AgentSession.run", () => {
    const session = readFileSync(path.join(here, "session.ts"), "utf8");

    it("sends session/prompt from one place, and only `run` calls it", () => {
        const others = sourceFiles(here)
            .filter((file) => path.basename(file) !== "session.ts")
            .filter((file) => readFileSync(file, "utf8").includes("METHOD.prompt"));

        expect(others).toEqual([]);
        expect(occurrences(session, "METHOD.prompt")).toBe(1);
        expect(occurrences(session, "this.prompt(")).toBe(1);
        expect(session.slice(session.indexOf("private run("), session.indexOf("private async prompt("))).toContain("this.prompt(turn, context)");
    });

    it("calls `run` from exactly the three sites the checkpoint step is reached from", () => {
        expect(occurrences(session, "this.run(")).toBe(3);
    });

    it("awaits the folder's `before` state in `prompt`, ahead of the request, after the turn is busy, and never in `run` itself", () => {
        const run = session.slice(session.indexOf("private run("), session.indexOf("private async prompt("));
        const prompt = session.slice(session.indexOf("private async prompt("), session.indexOf("private async recordBefore("));

        expect(run).not.toContain("await");
        expect(run.indexOf("this.status = \"busy\"")).toBeGreaterThan(-1);
        expect(prompt.indexOf("await this.recordBefore(turn)")).toBeGreaterThan(-1);
        expect(prompt.indexOf("await this.recordBefore(turn)")).toBeLessThan(prompt.indexOf("METHOD.prompt"));
    });

    it("ends a turn's `after` state before the observer is told the turn ended", () => {
        const later = session.slice(session.indexOf("private async observeEndLater("));

        expect(later.indexOf("await this.recordAfter(turn)")).toBeGreaterThan(-1);
        expect(later.indexOf("await this.recordAfter(turn)")).toBeLessThan(later.indexOf("observer.turnEnded"));
    });
});
