/**
 * A Stop from the list of what is left to the signal, with real processes and the built addon: what an ended session left ends, and a program that is
 * not its own goes on. Skipped where the addon is not built; on Linux in CI it is, so a missing one fails.
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir, uptime } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readComputer } from "../load";
import type { ProcessReader } from "../load-agents";
import type { LiveSession } from "./owners";
import type { StopProcess } from "./stop";
import { stopLeftovers } from "./stop";
import { UsageWatcher } from "./watcher";

interface Addon {
    processStop: StopProcess;
    processUsage: ProcessReader["table"];
}

const load = (): Addon | undefined => {
    try {
        const addon = createRequire(import.meta.url)("@neore/device-core-node") as Partial<Addon>;

        // One that was built before these existed is as good as none.
        return addon.processStop === undefined ? undefined : (addon as Addon);
    } catch {
        return undefined;
    }
};

const addon = process.platform === "win32" ? undefined : load();
const mustBeBuilt = process.env.CI !== undefined && process.env.CI !== "" && process.platform === "linux";

/** A program that has ended and waits for a parent to ask does not run: in a container nobody may ever ask. */
const isRunning = async ({ processUsage }: Addon, pid: number): Promise<boolean> => {
    const rows = await processUsage([pid], [], []);

    return rows.some((row) => row.pid === pid && !row.hasEnded);
};

describe.skipIf(addon === undefined && !mustBeBuilt)("a Stop with real processes", () => {
    const started: ChildProcess[] = [];

    /** A shell that puts `command` in the background, says its pid and waits for it. */
    const shell = async (command: string): Promise<{ child: number; shell: ChildProcess }> => {
        const parent = spawn("/bin/sh", ["-c", `${command} & echo $!; wait`], { stdio: ["ignore", "pipe", "ignore"] });

        started.push(parent);

        const child = await new Promise<number>((resolve) => {
            parent.stdout.once("data", (text: Buffer) => resolve(Number(text.toString())));
        });

        return { child, shell: parent };
    };

    afterEach(() => {
        for (const child of started) {
            child.kill("SIGKILL");
        }

        started.length = 0;
    });

    it("ends what an ended session left, asks again before it forces, and spares every other program", async () => {
        const { processStop, processUsage } = addon as Addon;
        const runs = async (pid: number): Promise<boolean> => await isRunning(addon as Addon, pid);
        const mine = await shell("sleep 60");
        // Does not end when it is asked to.
        const stubborn = await shell("sh -c 'trap \"\" TERM; while :; do sleep 0.1; done'");
        const stranger = await shell("sleep 60");
        let sessions: LiveSession[] = [
            { commandsEnded: 0, pids: [mine.shell.pid as number], sessionId: "mine" },
            { commandsEnded: 0, pids: [stubborn.shell.pid as number], sessionId: "stubborn" },
        ];
        const watcher = new UsageWatcher({
            appPid: process.pid,
            computer: readComputer,
            cores: availableParallelism(),
            file: path.join(tmpdir(), "neore-no-such-folder", "usage.json"),
            isOn: true,
            log: () => {},
            now: Date.now,
            power: () => {
                return { lowPower: false, onBattery: false };
            },
            read: processUsage,
            readNow: processUsage,
            sessions: () => sessions,
            uptime: () => uptime() * 1000,
            warnings: () => {
                return { highCpu: false, lowDisk: false, lowMemory: false };
            },
        });

        const leftIds = async (): Promise<Set<string>> => {
            const left = await watcher.leftovers();

            return new Set(left.keys());
        };

        // Seen once while the sessions ran; then their shells are gone, and the programs stand below nobody of theirs.
        await watcher.beat();
        mine.shell.kill("SIGKILL");
        stubborn.shell.kill("SIGKILL");
        sessions = [];
        await expect.poll(leftIds).toStrictEqual(new Set(["mine", "stubborn"]));

        const usage = { leftovers: async () => await watcher.leftovers() };

        await expect(stopLeftovers(usage, processStop, { force: false, graceMs: 3000, sessionId: "mine" })).resolves.toBe("ended");
        await expect(runs(mine.child)).resolves.toBe(false);

        await expect(stopLeftovers(usage, processStop, { force: false, graceMs: 1000, sessionId: "stubborn" })).resolves.toBe("running");
        await expect(stopLeftovers(usage, processStop, { force: true, graceMs: 3000, sessionId: "stubborn" })).resolves.toBe("ended");
        await expect(runs(stubborn.child)).resolves.toBe(false);

        await expect(runs(stranger.child)).resolves.toBe(true);
        process.kill(stranger.child, "SIGKILL");
    });
});
