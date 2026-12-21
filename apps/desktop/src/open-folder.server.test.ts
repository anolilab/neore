/**
 * A paired server's folder in an editor's remote mode. What these pin: the arguments are exactly `--remote ssh-remote+<alias> <path>`, the
 * alias and path come from the shell's own data, `files` and Zed are never accepted or listed for a server, an unpaired server or one with
 * no usable ssh host gets nothing, an approval withdrawn before the launch does not launch, and nothing of the server reaches the log.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { SshHost } from "./device/ssh-config.js";
import type { FolderIo, LocalFolders, ServerHost } from "./open-folder.js";
import { createOpenFolderHandlers, OPEN_THROTTLE_MS, resolveServerFolder } from "./open-folder.js";
import type { OpenEnvironment } from "./open-targets.js";
import { launchRemoteEditor, remoteArguments, usableRemoteAlias, usableServerPath } from "./open-targets.js";

const OWN = "k57own-device-id";
const SERVER = "k57a-paired-server";
const FOLDER_ID = "a1".repeat(8);
const OTHER_FOLDER_ID = "b2".repeat(8);
const SERVER_PATH = "/srv/work/billing app";
const ALIAS = "build-box";
const ADDRESS = "203.0.113.7";

const sshHost = (overrides: Partial<SshHost> = {}): SshHost => {
    return { alias: ALIAS, disabledReason: null, hostName: ADDRESS, identityFile: null, port: 22, user: "dev", ...overrides };
};

const serverHost = (overrides: Partial<ServerHost> = {}): ServerHost => {
    return {
        acpConsents: [{ folderId: FOLDER_ID, folderPath: SERVER_PATH }],
        address: ADDRESS,
        deviceId: SERVER,
        identityFile: null,
        port: 22,
        user: "dev",
        ...overrides,
    };
};

describe("remoteArguments", () => {
    it("builds exactly the documented remote launch", () => {
        expect(remoteArguments(ALIAS, SERVER_PATH)).toStrictEqual(["--remote", `ssh-remote+${ALIAS}`, SERVER_PATH]);
    });

    it.each(["-oProxyCommand=x", "-", "--remote"])("refuses the alias %j that a launcher could read as an option", (alias) => {
        expect(usableRemoteAlias(alias)).toBe(false);
        expect(remoteArguments(alias, SERVER_PATH)).toBeUndefined();
    });

    it.each(["", "!negated", "two words", "wild*", "tab\there"])("refuses the alias %j that the device window's alias check refuses", (alias) => {
        expect(remoteArguments(alias, SERVER_PATH)).toBeUndefined();
    });

    // A path with a leading `-` is also refused by the absolute-path rule: the `/` check subsumes it, so there is one rule, not two.
    it.each(["-rf", "relative/dir", "", "./here", String.raw`C:\work`, "/with\0nul"])("refuses the server path %j", (serverPath) => {
        expect(usableServerPath(serverPath)).toBe(false);
        expect(remoteArguments(ALIAS, serverPath)).toBeUndefined();
    });

    it("keeps an alias inside one `ssh-remote+` element and a path with spaces as one element", () => {
        expect(remoteArguments("Prod.Box", "/home/a b/c#d?e%20")).toStrictEqual(["--remote", "ssh-remote+Prod.Box", "/home/a b/c#d?e%20"]);
    });
});

const linux = (installed: string[]): OpenEnvironment => {
    return { exists: (candidate) => installed.includes(candidate), home: "/home/me", pathDirs: ["/usr/bin"], platform: "linux" };
};

describe("launchRemoteEditor", () => {
    it("starts VS Code with the launcher and the remote arguments and nothing else", async () => {
        const spawned: { args: ReadonlyArray<string>; command: string }[] = [];
        const result = await launchRemoteEditor({
            alias: ALIAS,
            editorId: "vscode",
            env: linux(["/usr/bin/code"]),
            serverPath: SERVER_PATH,
            spawner: async (command, args) => {
                spawned.push({ args, command });

                return true;
            },
        });

        expect(result).toBe("ok");
        expect(spawned).toStrictEqual([{ args: ["--remote", `ssh-remote+${ALIAS}`, SERVER_PATH], command: "/usr/bin/code" }]);
    });

    it("has no remote row for Zed, and answers missing when VS Code is not installed", async () => {
        const never = async (): Promise<boolean> => {
            throw new Error("must not start");
        };

        expect(await launchRemoteEditor({ alias: ALIAS, editorId: "zed", env: linux(["/usr/bin/zed"]), serverPath: SERVER_PATH, spawner: never })).toBe("missing");
        expect(await launchRemoteEditor({ alias: ALIAS, editorId: "vscode", env: linux([]), serverPath: SERVER_PATH, spawner: never })).toBe("missing");
    });

    it("does not start for an alias or a path it refuses", async () => {
        const never = async (): Promise<boolean> => {
            throw new Error("must not start");
        };

        expect(await launchRemoteEditor({ alias: "-x", editorId: "vscode", env: linux(["/usr/bin/code"]), serverPath: SERVER_PATH, spawner: never })).toBe("failed");
        expect(await launchRemoteEditor({ alias: ALIAS, editorId: "vscode", env: linux(["/usr/bin/code"]), serverPath: "-x", spawner: never })).toBe("failed");
    });
});

describe("resolveServerFolder", () => {
    const directory = (hosts: ServerHost[], ssh: SshHost[]) => {
        return { hosts: () => hosts, sshHosts: () => ssh, username: () => "dev" };
    };

    const resolve = (overrides: Partial<Parameters<typeof resolveServerFolder>[0]> = {}) =>
        resolveServerFolder({ deviceId: SERVER, folderId: FOLDER_ID, servers: directory([serverHost()], [sshHost()]), ...overrides });

    /** The answer for the one server against these ssh hosts. */
    const against = (ssh: SshHost[], host: ServerHost = serverHost()) => resolve({ servers: directory([host], ssh) });

    const REFUSED = { refusal: "foreign-device" };

    it("answers the alias of the ssh host and the consent's path on the server", () => {
        expect(resolve()).toStrictEqual({ alias: ALIAS, path: SERVER_PATH });
    });

    it("takes the first usable ssh host in config order when several stand for the server", () => {
        const hosts = [
            sshHost({ alias: "first-but-disabled", disabledReason: "ProxyJump" }),
            sshHost({ alias: "-dash" }),
            sshHost({ alias: "second" }),
            sshHost({ alias: "third" }),
        ];

        expect(against(hosts)).toStrictEqual({ alias: "second", path: SERVER_PATH });
    });

    it("matches the ssh host to the server by address, port, user and key, and falls back to the local user", () => {
        expect(against([sshHost({ port: 2222 })])).toStrictEqual(REFUSED);
        expect(against([sshHost({ hostName: "198.51.100.1" })])).toStrictEqual(REFUSED);
        expect(against([sshHost({ identityFile: "/home/me/.ssh/other" })])).toStrictEqual(REFUSED);
        expect(against([sshHost({ user: null })])).toStrictEqual({ alias: ALIAS, path: SERVER_PATH });
        expect(against([sshHost({ user: null })], serverHost({ user: "other" }))).toStrictEqual(REFUSED);
    });

    it("refuses an unpaired server, a server with no usable ssh host and no directory at all", () => {
        expect(resolve({ deviceId: "k57unpaired" })).toStrictEqual(REFUSED);
        expect(against([])).toStrictEqual(REFUSED);
        expect(against([sshHost({ disabledReason: "ProxyJump" })])).toStrictEqual(REFUSED);
        expect(against([sshHost({ alias: "-x" })])).toStrictEqual(REFUSED);
        expect(resolve({ servers: undefined })).toStrictEqual(REFUSED);
    });

    it("finds the folder only in that server's own approvals, by a well-formed id", () => {
        expect(resolve({ folderId: OTHER_FOLDER_ID })).toStrictEqual({ refusal: "no-consent" });
        expect(resolve({ folderId: "../etc" })).toStrictEqual({ refusal: "invalid-id" });
        expect(against([sshHost()], serverHost({ acpConsents: [] }))).toStrictEqual({ refusal: "no-consent" });
    });

    it("refuses a consent path that is relative or starts with a dash", () => {
        for (const folderPath of ["srv/work", "-rf"]) {
            const consents = [{ folderId: FOLDER_ID, folderPath }];

            expect(against([sshHost()], serverHost({ acpConsents: consents }))).toStrictEqual({ refusal: "invalid-path" });
        }
    });
});

let pickCount = 0;
const scratch = mkdtempSync(path.join(os.tmpdir(), "neore-open-folder-server-"));

afterAll(() => rmSync(scratch, { force: true, recursive: true }));

interface FakeEvent {
    sender: { id: number };
    senderFrame: { url: string };
    trusted: boolean;
}

const eventFrom = (id = 1): FakeEvent => {
    return { sender: { id }, senderFrame: { url: "https://site.test/chat" }, trusted: true };
};

describe("the open-folder handlers for a server", () => {
    let clock = 10_000;
    let servers: LocalFolders["servers"];
    let env: OpenEnvironment;
    let logged: string[];
    let opened: string[];
    let spawned: { args: ReadonlyArray<string>; command: string }[];
    let pickFile: string;
    // Counts reads of the server list: the launch re-reads it, and a test answers differently the second time.
    let hostReads = 0;
    let hostsAnswer: () => ServerHost[];

    const unreachableDisk: FolderIo = {
        isDirectory: async () => {
            throw new Error("a server's folder is never read from this disk");
        },
        realpath: async () => {
            throw new Error("a server's folder is never read from this disk");
        },
    };

    const handlers = () =>
        createOpenFolderHandlers<FakeEvent>({
            env,
            folders: () => {
                return { consents: () => [], ownDeviceId: () => OWN, servers };
            },
            io: unreachableDisk,
            isTrusted: (event) => event.trusted,
            log: (message) => {
                logged.push(message);
            },
            now: () => clock,
            openPath: async (folder) => {
                opened.push(folder);

                return "";
            },
            pickFile,
            spawner: async (command, args) => {
                spawned.push({ args, command });

                return true;
            },
        });

    beforeEach(() => {
        pickCount += 1;
        clock = 10_000;
        hostReads = 0;
        hostsAnswer = () => [serverHost()];
        servers = {
            hosts: () => {
                hostReads += 1;

                return hostsAnswer();
            },
            sshHosts: () => [sshHost()],
            username: () => "dev",
        };
        env = linux(["/usr/bin/code", "/usr/bin/zed"]);
        logged = [];
        opened = [];
        spawned = [];
        pickFile = path.join(scratch, `pick-${String(pickCount)}.json`);
    });

    const request = (target: string, overrides: Record<string, unknown> = {}) => {
        return { deviceId: SERVER, folderId: FOLDER_ID, target, ...overrides };
    };

    it("opens the server's folder in VS Code's remote mode with exactly the documented arguments", async () => {
        const result = await handlers().open(eventFrom(), { ...request("vscode"), alias: "evil", args: ["--user-data-dir=/tmp/x"], path: "/etc" });

        expect(result).toStrictEqual({ ok: true });
        expect(spawned).toStrictEqual([{ args: ["--remote", `ssh-remote+${ALIAS}`, SERVER_PATH], command: "/usr/bin/code" }]);
        expect(opened).toStrictEqual([]);
    });

    it("never accepts the file manager for a server, and never opens a same-named local folder", async () => {
        expect(await handlers().open(eventFrom(), request("files"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(opened).toStrictEqual([]);
        expect(spawned).toStrictEqual([]);
    });

    it("never accepts Zed for a server", async () => {
        expect(await handlers().open(eventFrom(), request("zed"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
    });

    it("lists only the editors with a remote row for a server: no file manager, no Zed", async () => {
        expect(await handlers().list(eventFrom(), { deviceId: SERVER })).toStrictEqual([{ id: "vscode", label: "Visual Studio Code" }]);

        env = linux(["/usr/bin/zed"]);
        expect(await handlers().list(eventFrom(), { deviceId: SERVER })).toStrictEqual([]);
    });

    it("lists nothing for an unpaired server, a server with no usable ssh host, or a shell with no server list", async () => {
        expect(await handlers().list(eventFrom(), { deviceId: "k57unpaired" })).toStrictEqual([]);

        servers = { hosts: () => [serverHost()], sshHosts: () => [sshHost({ disabledReason: "ProxyJump" })], username: () => "dev" };
        expect(await handlers().list(eventFrom(), { deviceId: SERVER })).toStrictEqual([]);

        servers = undefined;
        expect(await handlers().list(eventFrom(), { deviceId: SERVER })).toStrictEqual([]);
    });

    it("keeps the last pick ordering for a server, and the pick is an id only", async () => {
        const handler = handlers();

        await handler.open(eventFrom(), request("vscode"));

        expect(await handler.list(eventFrom(), { deviceId: SERVER })).toStrictEqual([{ id: "vscode", label: "Visual Studio Code" }]);
        const own = await handler.list(eventFrom(), { deviceId: OWN });

        expect(own.map((target) => target.id)).toStrictEqual(["vscode", "files", "zed"]);
        expect(JSON.parse(readFileSync(pickFile, "utf8"))).toStrictEqual({ last: "vscode" });
    });

    it("never lists the file manager for a server, even when it was the last pick", async () => {
        writeFileSync(pickFile, JSON.stringify({ last: "files" }));

        expect(await handlers().list(eventFrom(), { deviceId: SERVER })).toStrictEqual([{ id: "vscode", label: "Visual Studio Code" }]);
    });

    it("refuses an unpaired server, a server with no usable ssh host, and a folder it holds no approval for, without a start", async () => {
        const handler = handlers();

        expect(await handler.open(eventFrom(1), request("vscode", { deviceId: "k57unpaired" }))).toStrictEqual({ ok: false, reason: "failed" });

        clock += OPEN_THROTTLE_MS;
        const unknownFolder = request("vscode", { folderId: OTHER_FOLDER_ID });

        expect(await handler.open(eventFrom(1), unknownFolder)).toStrictEqual({ ok: false, reason: "failed" });

        clock += OPEN_THROTTLE_MS;
        servers = { hosts: () => [serverHost()], sshHosts: () => [], username: () => "dev" };
        expect(await handler.open(eventFrom(1), request("vscode"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
    });

    it("refuses an ssh host whose alias starts with a dash, so it is never an argument", async () => {
        servers = { hosts: () => [serverHost()], sshHosts: () => [sshHost({ alias: "-oProxyCommand=x" })], username: () => "dev" };

        expect(await handlers().open(eventFrom(), request("vscode"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
    });

    it("does not launch when the approval is withdrawn between the lookup and the launch", async () => {
        hostsAnswer = () => (hostReads > 1 ? [serverHost({ acpConsents: [] })] : [serverHost()]);

        expect(await handlers().open(eventFrom(), request("vscode"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
        expect(logged.at(-1)).toBe("open-folder: refused (approval withdrawn)");
    });

    it("does not launch when the pairing is removed between the lookup and the launch", async () => {
        hostsAnswer = () => (hostReads > 1 ? [] : [serverHost()]);

        expect(await handlers().open(eventFrom(), request("vscode"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
    });

    it("does not launch when the folder's path on the server changes between the lookup and the launch", async () => {
        hostsAnswer = () => [serverHost({ acpConsents: [{ folderId: FOLDER_ID, folderPath: hostReads > 1 ? "/srv/other" : SERVER_PATH }] })];

        expect(await handlers().open(eventFrom(), request("vscode"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(spawned).toStrictEqual([]);
    });

    it("answers editor-missing for VS Code that is not installed, and never reads the local disk", async () => {
        env = linux([]);

        expect(await handlers().open(eventFrom(), request("vscode"))).toStrictEqual({ ok: false, reason: "editor-missing" });
        // The one line it logs holds the editor id and the outcome: nothing of the server.
        expect(logged).toStrictEqual(["open-folder: vscode missing"]);
    });

    it("logs nothing of the server: not the alias, the address or the path", async () => {
        const handler = handlers();

        await handler.open(eventFrom(1), request("vscode"));
        clock += OPEN_THROTTLE_MS;
        await handler.open(eventFrom(1), request("files"));
        clock += OPEN_THROTTLE_MS;
        await handler.open(eventFrom(1), request("zed"));
        clock += OPEN_THROTTLE_MS;
        await handler.open(eventFrom(1), request("vscode", { folderId: OTHER_FOLDER_ID }));
        clock += OPEN_THROTTLE_MS;
        hostsAnswer = () => (hostReads > 0 ? [serverHost({ acpConsents: [] })] : [serverHost()]);
        hostReads = 0;
        env = linux([]);
        await handler.open(eventFrom(1), request("vscode"));

        const text = JSON.stringify(logged);

        expect(logged.length).toBeGreaterThan(0);

        for (const secret of [ALIAS, ADDRESS, SERVER_PATH, "/srv", SERVER, "dev"]) {
            expect(text).not.toContain(secret);
        }
    });

    it("keeps this computer's own folders on their own branch: a server id never reaches the local launch", async () => {
        const handler = createOpenFolderHandlers<FakeEvent>({
            env,
            folders: () => {
                return { consents: () => [{ folderId: FOLDER_ID, folderPath: "/home/me/work/billing" }], ownDeviceId: () => OWN, servers };
            },
            io: unreachableDisk,
            isTrusted: () => true,
            log: (message) => {
                logged.push(message);
            },
            now: () => clock,
            openPath: async (folder) => {
                opened.push(folder);

                return "";
            },
            pickFile,
            spawner: async (command, args) => {
                spawned.push({ args, command });

                return true;
            },
        });

        // The same folder id exists locally, but the server's id must not open it.
        expect(await handler.open(eventFrom(), request("files"))).toStrictEqual({ ok: false, reason: "failed" });
        expect(opened).toStrictEqual([]);
        expect(spawned).toStrictEqual([]);
    });
});
