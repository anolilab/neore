import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AdbServer } from "./adb-server.js";

const STARTED = /^nodaemon server \d+$/u;

let folder = "";
let isThere = false;
const servers: AdbServer[] = [];

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-adb-server-"));
    isThere = false;
    writeFileSync(path.join(folder, "adb"), `#!/bin/sh\necho "$* $$" >> "${folder}/log"\nexec sleep 30\n`, { mode: 0o755 });
});
afterEach(() => {
    for (const server of servers) {
        server.stop();
    }

    servers.length = 0;

    rmSync(folder, { force: true, recursive: true });
});

const log = (): string[] => (existsSync(path.join(folder, "log")) ? readFileSync(path.join(folder, "log"), "utf8").trim().split("\n") : []);
const isAlive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};
const make = (adb = path.join(folder, "adb")): AdbServer => {
    // Ours answers as soon as it runs.
    const server = new AdbServer(
        () => adb,
        async () => isThere || log().some((line) => isAlive(Number(line.split(" ").at(-1)))),
    );

    servers.push(server);

    return server;
};
const pidOf = (line: string | undefined): number => Number(line?.split(" ").at(-1));

describe.skipIf(process.platform === "win32")("the server adb needs", () => {
    it("is a child of the app, one for all who ask at once, and ends with it", async () => {
        const server = make();

        await Promise.all([server.watch(), server.watch()]);
        await server.watch();
        expect(log()).toStrictEqual([expect.stringMatching(STARTED)]);

        const pid = pidOf(log()[0]);

        expect(isAlive(pid)).toBe(true);
        server.stop();
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false));
    });

    it("is left alone when it was there before", async () => {
        const adb = vi.fn(() => path.join(folder, "adb"));
        const server = new AdbServer(adb, async () => true);

        await server.watch();
        server.stop();
        expect(adb).not.toHaveBeenCalled();
    });

    it("is left alone when somebody else started one after ours had ended", async () => {
        const server = make();

        await server.watch();

        const pid = pidOf(log()[0]);

        process.kill(pid, "SIGKILL");
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false));
        isThere = true;
        await server.watch();

        server.stop();
        // Nothing of ours is left to end, and no `kill-server`, which would reach theirs, was sent.
        expect(log()).toHaveLength(1);
    });

    it("is started again when ours has ended and nobody else has one", async () => {
        const server = make();

        await server.watch();

        const pid = pidOf(log()[0]);

        process.kill(pid, "SIGKILL");
        await vi.waitFor(async () => {
            await server.watch();
            expect(log()).toHaveLength(2);
        });

        const [, second] = log();

        expect(isAlive(pidOf(second))).toBe(true);
    });

    it("says so when none answers, and leaves nothing behind", async () => {
        const gone = make(path.join(folder, "gone"));

        await expect(gone.watch()).rejects.toThrow("does not start");
        expect(() => gone.stop()).not.toThrow();

        // One that runs and never answers: `adb` would start another beside it, which nobody would end.
        const silent = new AdbServer(
            () => path.join(folder, "adb"),
            async () => false,
            { everyMs: 20, tries: 20 },
        );

        await expect(silent.watch()).rejects.toThrow("does not start");

        const [line] = log();

        await vi.waitFor(() => expect(isAlive(pidOf(line))).toBe(false));
    });

    it("is waited for however slow it is, by the next who asks too", async () => {
        const answers = [false, false, false, false, false, true];
        const slow = new AdbServer(
            () => path.join(folder, "adb"),
            async () => answers.shift() ?? true,
            { everyMs: 20, tries: 20 },
        );

        servers.push(slow);
        await Promise.all([slow.watch(), slow.watch()]);
        expect(answers).toStrictEqual([]);
    });
});
