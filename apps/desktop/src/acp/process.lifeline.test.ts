/**
 * An agent ends with the app that started it, also when no code of the app ran at its end (a crash, a `kill -9`). A stand-in for the app
 * is a process of its own here, since it has to die: it starts the agent through the real spawner and is then killed.
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentProcess } from "./process";
import { spawnAgent } from "./process";
import type { SpawnPlan } from "./types";

const planFor = (script: string): SpawnPlan => {
    return {
        args: ["-c", script],
        command: "/bin/sh",
        cwd: tmpdir(),
        env: { PATH: "/usr/bin:/bin" },
        firstParty: false,
        gatewayRoute: false,
        scratch: false,
        secretNames: [],
    };
};

const alive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

/** The numbers on the first line of `stream`. */
const firstPids = async (stream: NodeJS.ReadableStream): Promise<number[]> => {
    const line = await new Promise<string>((resolve) => {
        let text = "";

        stream.on("data", (chunk: Buffer) => {
            text += chunk.toString();

            if (text.includes("\n")) {
                resolve(text);
            }
        });
    });

    return line.trim().split(" ").map(Number);
};

describe.skipIf(process.platform === "win32")("an agent whose app is gone", () => {
    let directory = "";
    let app: ChildProcess | undefined;
    let agent: AgentProcess | undefined;
    const left = new Set<number>();

    beforeAll(() => {
        directory = mkdtempSync(path.join(tmpdir(), "neore-lifeline-"));
        buildSync({
            bundle: true,
            entryPoints: [fileURLToPath(new URL("process.ts", import.meta.url))],
            format: "cjs",
            outfile: path.join(directory, "process.cjs"),
            platform: "node",
        });
        writeFileSync(
            path.join(directory, "app.cjs"),
            `const agent = require("./process.cjs").spawnAgent(JSON.parse(process.argv[2]), "agent");
             agent.stdout.pipe(process.stdout);
             setInterval(() => {}, 1000);`,
        );
    });

    afterEach(async () => {
        app?.kill("SIGKILL");
        app = undefined;
        await agent?.stop();
        agent = undefined;

        for (const pid of left) {
            if (alive(pid)) {
                process.kill(pid, "SIGKILL");
            }
        }

        left.clear();
    });

    afterAll(() => {
        rmSync(directory, { force: true, recursive: true });
    });

    const startApp = async (script: string): Promise<number[]> => {
        app = spawn(process.execPath, [path.join(directory, "app.cjs"), JSON.stringify(planFor(script))], { stdio: ["ignore", "pipe", "inherit"] });

        const pids = await firstPids(app.stdout as NodeJS.ReadableStream);

        for (const pid of pids) {
            left.add(pid);
        }

        return pids;
    };

    it("ends with a killed app, and so does what it started, though neither listens to a signal or to its input", async () => {
        const pids = await startApp(`trap '' TERM HUP; sh -c 'trap "" TERM HUP; while :; do sleep 1; done' & echo "$$ $!"; while :; do sleep 1; done`);

        expect(pids.map((pid) => alive(pid))).toEqual([true, true]);

        app?.kill("SIGKILL");

        await vi.waitFor(
            () => {
                expect(pids.map((pid) => alive(pid))).toEqual([false, false]);
            },
            { interval: 100, timeout: 10_000 },
        );
    }, 20_000);

    it("is asked to end first, so it can put its things in order", async () => {
        const note = path.join(directory, "ended-well");
        // The shell's own notes ("Terminated") would go to a pipe nobody reads any more, and end it before its trap runs.
        const [pid = 0] = await startApp(`exec 2>/dev/null; trap 'echo yes > "${note}"; exit 0' TERM; echo "$$"; while :; do sleep 0.1; done`);

        app?.kill("SIGKILL");

        await vi.waitFor(
            () => {
                expect(alive(pid)).toBe(false);
            },
            { interval: 50, timeout: 10_000 },
        );
        expect(readFileSync(note, "utf8")).toBe("yes\n");
    }, 20_000);

    it("does not get the lifeline's descriptor, and is not held back by it at a normal end", async () => {
        agent = spawnAgent(planFor("if ( : <&3 ) 2>/dev/null; then echo 1; else echo 0; fi; wait; exit 7"), "agent");

        await expect(firstPids(agent.stdout)).resolves.toEqual([0]);
        await expect(agent.exited).resolves.toEqual({ code: 7, signal: null });
    });
});
