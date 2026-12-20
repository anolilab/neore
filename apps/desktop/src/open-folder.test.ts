/**
 * The folder resolver and the two IPC handlers, with the disk, the file manager and the spawner injected. What these pin:
 * the page names ids only, the path always comes from the shell's own consent, and a folder that is no longer that folder is refused.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { FolderConsent, FolderIo, LocalFolders } from "./open-folder.js";
import { createOpenFolderHandlers, OPEN_THROTTLE_MS, resolveFolder } from "./open-folder.js";
import type { OpenEnvironment } from "./open-targets.js";

const DEVICE = "k57own-device-id";
const FOLDER_ID = "a1".repeat(8);
const OTHER_FOLDER_ID = "b2".repeat(8);
const FOLDER = "/home/me/work/billing";

const consent = (overrides: Partial<FolderConsent> = {}): FolderConsent => {
    return { folderId: FOLDER_ID, folderPath: FOLDER, ...overrides };
};

/** A disk where `real` maps a path to what `realpath` answers, and `directories` are the folders. */
const diskWith = (real: Record<string, string>, directories: string[]): FolderIo => {
    return {
        isDirectory: async (target) => directories.includes(target),
        realpath: async (target) => {
            const resolved = real[target];

            if (resolved === undefined) {
                throw new Error("ENOENT");
            }

            return resolved;
        },
    };
};

const healthy = diskWith({ [FOLDER]: FOLDER }, [FOLDER]);

describe("resolveFolder", () => {
    const resolve = (overrides: Partial<Parameters<typeof resolveFolder>[0]> = {}) =>
        resolveFolder({ consents: [consent()], deviceId: DEVICE, folderId: FOLDER_ID, io: healthy, ownDeviceId: DEVICE, platform: "linux", ...overrides });

    it("answers the consent's folder for this computer's own id", async () => {
        expect(await resolve()).toStrictEqual({ path: FOLDER });
    });

    it.each(["", "A1".repeat(8), "a1".repeat(7), `${FOLDER_ID}a`, "../../etc/passwd", "g".repeat(16)])("refuses the malformed folder id %j", async (folderId) => {
        expect(await resolve({ folderId })).toStrictEqual({ refusal: "invalid-id" });
    });

    it("refuses the id of another computer, and any id while this one has none", async () => {
        expect(await resolve({ deviceId: "k57a-paired-server" })).toStrictEqual({ refusal: "foreign-device" });
        expect(await resolve({ ownDeviceId: null })).toStrictEqual({ refusal: "foreign-device" });
    });

    it("refuses a folder id the shell holds no consent for", async () => {
        expect(await resolve({ folderId: OTHER_FOLDER_ID })).toStrictEqual({ refusal: "no-consent" });
        expect(await resolve({ consents: [] })).toStrictEqual({ refusal: "no-consent" });
    });

    it("refuses a folder that is gone, and one that is now a file", async () => {
        expect(await resolve({ io: diskWith({}, []) })).toStrictEqual({ refusal: "folder-gone" });
        expect(await resolve({ io: diskWith({ [FOLDER]: FOLDER }, []) })).toStrictEqual({ refusal: "folder-gone" });
    });

    it("refuses a path whose realpath differs from the consent's own: a link swapped in for the folder", async () => {
        const swapped = diskWith({ [FOLDER]: "/home/me/.ssh" }, ["/home/me/.ssh"]);

        expect(await resolve({ io: swapped })).toStrictEqual({ refusal: "folder-gone" });
    });

    it("keeps a trailing backslash as part of a POSIX name: a folder swapped for a link to its namesake is refused", async () => {
        const named = `/work/repo${path.win32.sep}`;
        const swapped = diskWith({ [named]: "/work/repo" }, ["/work/repo"]);

        expect(await resolve({ consents: [consent({ folderPath: named })], io: swapped, platform: "linux" })).toStrictEqual({ refusal: "folder-gone" });

        // On Windows the same trailing character is a separator, and the folder is the same one.
        const windows = path.win32.join("C:", "work", "repo");
        const withSeparator = `${windows}${path.win32.sep}`;
        const onWindows = diskWith({ [withSeparator]: windows }, [windows]);

        expect(await resolve({ consents: [consent({ folderPath: withSeparator })], io: onWindows, platform: "win32" })).toStrictEqual({ path: windows });
    });

    it("accepts a folder the core reported with the Windows verbatim prefix", async () => {
        const windows = diskWith({ "C:\\work\\billing": String.raw`C:\work\billing` }, [String.raw`C:\work\billing`]);

        expect(await resolve({ consents: [consent({ folderPath: String.raw`\\?\C:\work\billing` })], io: windows, platform: "win32" })).toStrictEqual({
            path: String.raw`C:\work\billing`,
        });
    });

    it("compares Windows paths without case", async () => {
        const windows = diskWith({ "C:\\Work\\Billing": String.raw`c:\work\billing` }, [String.raw`c:\work\billing`]);

        expect(await resolve({ consents: [consent({ folderPath: String.raw`C:\Work\Billing` })], io: windows, platform: "win32" })).toStrictEqual({ path: String.raw`c:\work\billing` });
    });

    it("refuses a consent path that is relative or starts with a dash", async () => {
        expect(await resolve({ consents: [consent({ folderPath: "work/billing" })] })).toStrictEqual({ refusal: "invalid-path" });
        expect(await resolve({ consents: [consent({ folderPath: "-rf" })] })).toStrictEqual({ refusal: "invalid-path" });
    });
});

const environment = (overrides: Partial<OpenEnvironment> = {}): OpenEnvironment => {
    return {
        exists: (candidate) => candidate === "/usr/bin/code",
        home: "/home/me",
        pathDirs: ["/usr/bin"],
        platform: "linux",
        ...overrides,
    };
};

interface FakeEvent {
    sender: { id: number };
    senderFrame: { url: string };
    trusted: boolean;
}

const eventFrom = (id = 1, trusted = true): FakeEvent => {
    return { sender: { id }, senderFrame: { url: "https://site.test/chat" }, trusted };
};

let pickCount = 0;
const scratch = mkdtempSync(path.join(os.tmpdir(), "neore-open-folder-"));

afterAll(() => rmSync(scratch, { force: true, recursive: true }));

describe("the open-folder handlers", () => {
    let clock = 10_000;
    let folders: LocalFolders | undefined;
    let io: FolderIo;
    let opened: string[];
    let openPathAnswer: string;
    let spawned: { args: ReadonlyArray<string>; command: string }[];
    let spawnAnswer: boolean;
    let logged: string[];
    let pickFile: string;
    let env: OpenEnvironment;

    const handlers = () =>
        createOpenFolderHandlers<FakeEvent>({
            env,
            folders: () => folders,
            io,
            isTrusted: (event) => event.trusted,
            log: (message) => {
                logged.push(message);
            },
            now: () => clock,
            openPath: async (folder) => {
                opened.push(folder);

                return openPathAnswer;
            },
            pickFile,
            spawner: async (command, args) => {
                spawned.push({ args, command });

                return spawnAnswer;
            },
        });

    beforeEach(() => {
        pickCount += 1;
        clock = 10_000;
        folders = { consents: () => [consent()], ownDeviceId: () => DEVICE };
        io = healthy;
        env = environment();
        opened = [];
        openPathAnswer = "";
        spawned = [];
        spawnAnswer = true;
        logged = [];
        pickFile = path.join(scratch, `pick-${String(pickCount)}.json`);
    });

    const request = (target: string, overrides: Record<string, unknown> = {}) => {
        return { deviceId: DEVICE, folderId: FOLDER_ID, target, ...overrides };
    };

    it("refuses an untrusted sender before it looks at the payload", async () => {
        await expect(handlers().open(eventFrom(1, false), request("files"))).rejects.toThrow("untrusted sender");
        await expect(handlers().list(eventFrom(1, false), { deviceId: DEVICE })).rejects.toThrow("untrusted sender");
        expect(opened).toStrictEqual([]);
    });

    it("opens the consent's folder in the file manager and never a path from the page", async () => {
        const result = await handlers().open(eventFrom(), { ...request("files"), path: "/etc", program: "calc.exe" });

        expect(result).toStrictEqual({ ok: true });
        expect(opened).toStrictEqual([FOLDER]);
    });

    it("reports a file manager that fails by a fixed reason, never the OS text that can carry the path", async () => {
        openPathAnswer = `Failed to open path ${FOLDER}`;

        const result = await handlers().open(eventFrom(), request("files"));

        expect(result).toStrictEqual({ ok: false, reason: "failed" });
        expect(JSON.stringify(logged)).not.toContain(FOLDER);
    });

    it("starts an editor with the launcher and the consent's folder and nothing else", async () => {
        const result = await handlers().open(eventFrom(), request("vscode", { args: ["--user-data-dir=/tmp/x"] }));

        expect(result).toStrictEqual({ ok: true });
        expect(spawned).toStrictEqual([{ args: [FOLDER], command: "/usr/bin/code" }]);
    });

    it("does not open a folder whose approval was withdrawn while the disk was being read", async () => {
        let withdrawn = false;

        folders = { consents: () => (withdrawn ? [] : [consent()]), ownDeviceId: () => DEVICE };
        io = {
            isDirectory: async () => true,
            realpath: async (target) => {
                withdrawn = true;

                return target;
            },
        };

        expect(await handlers().open(eventFrom(1), request("files"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(opened).toStrictEqual([]);

        withdrawn = false;
        clock += 3000;

        expect(await handlers().open(eventFrom(1), request("vscode"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
        expect(logged.at(-1)).toBe("open-folder: refused (approval withdrawn)");
    });

    it("refuses an editor that is not installed, and a target outside the table, without a start", async () => {
        env = environment({ exists: () => false });

        expect(await handlers().open(eventFrom(1), request("vscode"))).toStrictEqual({ ok: false, reason: "editor-missing" });

        clock += OPEN_THROTTLE_MS;
        expect(await handlers().open(eventFrom(1), request("rm -rf"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
    });

    it("refuses another computer's id, so a server's folder is never opened here", async () => {
        const result = await handlers().open(eventFrom(), request("files", { deviceId: "k57a-paired-server" }));

        expect(result).toStrictEqual({ ok: false, reason: "failed" });
        expect(opened).toStrictEqual([]);
    });

    it("tells the page a folder that is gone, without the path", async () => {
        io = diskWith({}, []);

        const result = await handlers().open(eventFrom(), request("files"));

        expect(result).toStrictEqual({ ok: false, reason: "folder-gone" });
        expect(opened).toStrictEqual([]);
        expect(JSON.stringify(logged)).not.toContain(FOLDER);
    });

    it("answers a malformed payload and a shell without folders with a refusal", async () => {
        const handler = handlers();

        expect(await handler.open(eventFrom(1), null)).toStrictEqual({ ok: false, reason: "failed" });

        clock += OPEN_THROTTLE_MS;
        expect(await handler.open(eventFrom(1), { deviceId: 1, folderId: FOLDER_ID, target: "files" })).toStrictEqual({ ok: false, reason: "failed" });

        clock += OPEN_THROTTLE_MS;
        folders = undefined;
        expect(await handler.open(eventFrom(1), request("files"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(opened).toStrictEqual([]);
    });

    it("drops a second call from the same window inside two seconds, and counts a refused call too", async () => {
        const handler = handlers();

        expect(await handler.open(eventFrom(1), request("files", { folderId: OTHER_FOLDER_ID }))).toStrictEqual({ ok: false, reason: "failed" });
        expect(await handler.open(eventFrom(1), request("files"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(opened).toStrictEqual([]);

        // Another window has its own slot.
        expect(await handler.open(eventFrom(2), request("files"))).toStrictEqual({ ok: true });

        clock += OPEN_THROTTLE_MS;
        expect(await handler.open(eventFrom(1), request("files"))).toStrictEqual({ ok: true });
        expect(opened).toStrictEqual([FOLDER, FOLDER]);
    });

    it("does not spend the open's slot on listing the targets", async () => {
        const handler = handlers();

        await handler.list(eventFrom(1), { deviceId: DEVICE });
        await handler.list(eventFrom(1), { deviceId: DEVICE });

        expect(await handler.open(eventFrom(1), request("files"))).toStrictEqual({ ok: true });
    });

    it("lists the file manager and the installed editors for this computer only", async () => {
        const handler = handlers();

        expect(await handler.list(eventFrom(), { deviceId: DEVICE })).toStrictEqual([
            { id: "files", label: "File manager" },
            { id: "vscode", label: "Visual Studio Code" },
        ]);
        expect(await handler.list(eventFrom(), { deviceId: "k57a-paired-server" })).toStrictEqual([]);
        expect(await handler.list(eventFrom(), {})).toStrictEqual([]);

        folders = undefined;
        expect(await handler.list(eventFrom(), { deviceId: DEVICE })).toStrictEqual([]);
    });

    it("keeps the last pick as an id and nothing else, and lists it first", async () => {
        const handler = handlers();

        await handler.open(eventFrom(), request("vscode"));

        expect(JSON.parse(readFileSync(pickFile, "utf8"))).toStrictEqual({ last: "vscode" });
        const listed = await handler.list(eventFrom(), { deviceId: DEVICE });

        expect(listed.map((target) => target.id)).toStrictEqual(["vscode", "files"]);
        expect(readFileSync(pickFile, "utf8")).not.toContain(FOLDER);
    });
});
