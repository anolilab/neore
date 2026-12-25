import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readBuild, readListed, withBuildCopy } from "./build-copy.js";

let folder = "";
let copies = "";

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-build-"));
    copies = path.join(folder, "copies");
    mkdirSync(path.join(folder, "Demo.app", "Frameworks"), { recursive: true });
    writeFileSync(path.join(folder, "Demo.app", "Info.plist"), "plist");
    writeFileSync(path.join(folder, "Demo.app", "Demo"), "program", { mode: 0o755 });
    writeFileSync(path.join(folder, "demo.apk"), "apk");
});
afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

describe.skipIf(process.platform === "win32")("the build an agent asks to install", () => {
    it("is installed from a copy of the app's own, which is gone after", async () => {
        const build = await readBuild(path.join(folder, "Demo.app"));
        let seen = "";

        await withBuildCopy(build, copies, async (copy) => {
            seen = copy;
            expect(path.basename(copy)).toBe("Demo.app");
            expect(readFileSync(path.join(copy, "Demo"), "utf8")).toBe("program");
            // eslint-disable-next-line no-bitwise -- the owner's bits
            expect(statSync(path.join(copy, "Demo")).mode & 0o777).toBe(0o700);
            expect(existsSync(path.join(copy, "Frameworks"))).toBe(true);
        });

        expect(seen.startsWith(copies)).toBe(true);
        expect(readdirSync(copies)).toStrictEqual([]);
    });

    it("is not installed when it is no longer what the person was shown", async () => {
        const apk = path.join(folder, "demo.apk");
        const refuse = async (change: () => void): Promise<void> => {
            const build = await readBuild(apk);

            change();
            await expect(
                withBuildCopy(build, copies, () => {
                    throw new Error("installed");
                }),
            ).rejects.toThrow("changed after the user was asked");
            expect(readdirSync(copies)).toStrictEqual([]);
        };

        // The same size and time, other bytes.
        await refuse(() => {
            const { atime, mtime } = statSync(apk);

            writeFileSync(apk, "bad");
            utimesSync(apk, atime, mtime);
        });
        await refuse(() => {
            renameSync(apk, `${apk}.old`);
            symlinkSync(`${apk}.old`, apk);
        });
    });

    it("is read as it was listed, also when its folder is swapped for that moment", async () => {
        const project = path.join(folder, "project");
        const swapped = path.join(folder, "swapped");

        for (const [parent, text] of [
            [project, "real"],
            [swapped, "fake"],
        ] as const) {
            mkdirSync(parent);
            writeFileSync(path.join(parent, "demo.apk"), text);
        }

        const build = await readBuild(path.join(project, "demo.apk"));
        const read = async (): Promise<string> => await readListed(build, "", async (file) => await file.readFile("utf8"));

        await expect(read()).resolves.toBe("real");
        renameSync(project, `${project}.old`);
        renameSync(swapped, project);
        await expect(read()).rejects.toThrow("changed after the user was asked");
    });

    it("has no link in it, which could lead out of the shared folder", async () => {
        symlinkSync("/etc/hosts", path.join(folder, "Demo.app", "Frameworks", "x"));
        await expect(readBuild(path.join(folder, "Demo.app"))).rejects.toThrow("a link");
    });
});
