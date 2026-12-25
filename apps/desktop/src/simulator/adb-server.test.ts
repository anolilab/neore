import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AdbServer } from "./adb-server.js";

let folder = "";

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-adb-server-"));
    writeFileSync(path.join(folder, "adb"), `#!/bin/sh\necho "$*" >> "${folder}/log"\n`, { mode: 0o755 });
});
afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

describe.skipIf(process.platform === "win32")("the server adb leaves behind", () => {
    const log = (): string => (existsSync(path.join(folder, "log")) ? readFileSync(path.join(folder, "log"), "utf8") : "");
    const server = (isThere: () => boolean): AdbServer =>
        new AdbServer(
            () => path.join(folder, "adb"),
            async () => isThere(),
        );

    it("goes with the app when the app's adb started it, and once", async () => {
        let isThere = false;
        const ours = server(() => isThere);

        await ours.watch();
        isThere = true;
        await ours.watch();
        ours.stop();
        ours.stop();
        expect(log()).toBe("kill-server\n");
    });

    it("stays when it was there before, or when adb was never used", async () => {
        const theirs = server(() => true);

        await theirs.watch();
        theirs.stop();
        server(() => false).stop();
        expect(log()).toBe("");
    });
});
