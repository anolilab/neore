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
 * and the app's own send all end in `AgentSession.send`. A fourth route to `session/prompt` would skip an awaited step placed in `run`, so it
 * fails here until it is routed through `run`.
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

    it("calls `run` from exactly the three sites the checkpoint step is placed before", () => {
        expect(occurrences(session, "this.run(")).toBe(3);
    });

    it("hands every route of a prompt to `AgentSession.send`: the app's send, the computer's own typed prompt and a file-event hook's", () => {
        const manager = readFileSync(path.join(here, "manager.ts"), "utf8");
        const runner = readFileSync(path.join(here, "hooks", "runner.ts"), "utf8");
        const servers = readFileSync(path.join(here, "servers.ts"), "utf8");

        // `sendLocal` and the app's `send` both end in the session's `send`; a hook hands the manager's `sendLocal` a prepare step.
        expect(occurrences(manager, ".send(")).toBeGreaterThanOrEqual(2);
        expect(runner).toContain("this.options.send(");
        // A server's session is another machine's agent: its prompts do not pass this computer's `run`.
        expect(servers).toContain("acp.send(");
    });
});
