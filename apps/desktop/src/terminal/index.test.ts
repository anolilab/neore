/**
 * The terminal IPC boundary, through the real `registerTerminalIpc` with `electron` mocked and a fake host.
 * The cases are the security decisions: nothing but a terminal window's own page can drive a shell, the
 * site origin has no way in, a window's shell dies with it, and no terminal text goes anywhere but the window.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isTrustedUrl } from "../trust.js";
import { hangUp } from "./hang-up";
import type { HostEvent, HostRequest } from "./protocol";
import type { HostHandle } from "./session";
import { resolveShell } from "./shell";

type Frame = { url: string };
type Contents = {
    isDestroyed: () => boolean;
    mainFrame: Frame;
    on: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
};
type FakeWindow = { close: () => void; focus: ReturnType<typeof vi.fn>; options: Record<string, unknown>; webContents: Contents };
type IpcEvent = { sender: Contents; senderFrame: Frame | null };

// Hanging a shell up is platform work (`hang-up.test.ts`); here only that every shell is asked to.
vi.mock("./hang-up", () => {
    return { hangUp: vi.fn() };
});

// The version of the system, which a test that stands on another platform names itself.
const system = vi.hoisted(() => {
    return { release: undefined as string | undefined };
});

vi.mock("node:os", async (importOriginal) => {
    const os = await importOriginal<typeof import("node:os")>();

    return { ...os, release: () => system.release ?? os.release() };
});

const fake = vi.hoisted(() => {
    return {
        appListeners: new Map<string, (event?: unknown, payload?: unknown) => void>(),
        clipboardText: "from-clipboard",
        copied: [] as string[],
        handlers: new Map<string, (...args: unknown[]) => unknown>(),
        requestFilter: undefined as undefined | ((details: { url: string }, callback: (response: { cancel: boolean }) => void) => void),
        windows: [] as unknown[],
    };
});

vi.mock("electron", async () => {
    const { pathToFileURL: toFileUrl } = await import("node:url");
    const urlOf = (file: string): string => toFileUrl(file).href;
    const BrowserWindow = function (options: Record<string, unknown>) {
        const listeners = new Map<string, (event?: unknown) => void>();
        const contents = {
            isDestroyed: () => false,
            mainFrame: { url: "" },
            on: vi.fn(),
            send: vi.fn(),
            setWindowOpenHandler: vi.fn(),
        };
        const win = {
            close() {
                listeners.get("closed")?.();
            },
            focus: vi.fn(),
            isDestroyed: () => false,
            isMinimized: () => false,
            // The page the window loads is the frame's URL, as in Electron.
            loadFile: async (file: string) => {
                contents.mainFrame.url = urlOf(file);
            },
            on: (event: string, listener: () => void) => listeners.set(event, listener),
            options,
            restore: vi.fn(),
            show: vi.fn(),
            webContents: contents,
        };

        fake.windows.push(win);

        return win;
    };

    BrowserWindow.getFocusedWindow = () => null;

    return {
        app: { accessibilitySupportEnabled: false, getSystemLocale: () => "en-US", on: (event: string, listener: (event?: unknown, payload?: unknown) => void) => fake.appListeners.set(event, listener) },
        BrowserWindow,
        clipboard: {
            readText: () => fake.clipboardText,
            writeText: async (text: string) => {
                fake.copied.push(text);
            },
        },
        dialog: { showOpenDialog: vi.fn(async () => { return { canceled: true, filePaths: [] }; }) },
        ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(channel, handler) },
        session: {
            fromPartition: () => {
                return {
                    setPermissionCheckHandler: vi.fn(),
                    setPermissionRequestHandler: vi.fn(),
                    webRequest: {
                        onBeforeRequest: (filter: NonNullable<typeof fake.requestFilter>) => {
                            fake.requestFilter = filter;
                        },
                    },
                };
            },
        },
        utilityProcess: { fork: () => { return {}; } },
    };
});

const { registerTerminalIpc } = await import("./index");
const { TERMINAL_CHANNEL, TERMINAL_EVENT } = await import("./channels");

const SITE_ORIGIN = new URL("https://neore.example");
const PAGE_URL = pathToFileURL(path.join(__dirname, "terminal-window", "terminal.html")).href;

/** A host that records what it is sent and lets a test play the shell's side. */
const hosts: { emit: (event: HostEvent) => void; handle: HostHandle; posted: HostRequest[] }[] = [];
/** What a server's ports are brought to. */
const forward = vi.fn(async (_port: number) => 40_000);
const closeForwards = vi.fn(async () => {});
const openPage = vi.fn<(url: URL) => void>();
/** A host that cannot start its shell, for the next spawn. */
let failSpawn = false;

const startHost = (): HostHandle => {
    const posted: HostRequest[] = [];
    let message: (event: HostEvent) => void = () => {};
    const handle: HostHandle = {
        kill: vi.fn(),
        onExit: () => {},
        onMessage: (listener) => {
            message = listener;
        },
        post: (request) => {
            posted.push(request);

            if (request.type === "spawn") {
                queueMicrotask(() => message(failSpawn ? { message: "spawn failed", type: "error" } : { pid: 8999 + hosts.length, type: "started" }));
            }
        },
    };

    hosts.push({ emit: (event) => message(event), handle, posted });

    return handle;
};

const folder = realpathSync(path.resolve(__dirname));
const invoke = (channel: string, event: IpcEvent, ...args: unknown[]): unknown => {
    const handler = fake.handlers.get(channel);

    if (handler === undefined) {
        throw new Error(`no handler for ${channel}`);
    }

    return handler(event, ...args);
};

const lastWindow = (): FakeWindow => fake.windows.at(-1) as FakeWindow;
const pageEvent = (win: FakeWindow = lastWindow()): IpcEvent => {
    return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
};
const siteEvent = (): IpcEvent => {
    const sender: Contents = { isDestroyed: () => false, mainFrame: { url: "https://neore.example/chat" }, on: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn() };

    return { sender, senderFrame: sender.mainFrame };
};

let terminals: ReturnType<typeof registerTerminalIpc>;

beforeEach(() => {
    fake.handlers.clear();
    fake.windows.length = 0;
    fake.appListeners.clear();
    fake.copied.length = 0;
    hosts.length = 0;
    failSpawn = false;
    openPage.mockReset();
    forward.mockReset().mockResolvedValue(40_000);
    closeForwards.mockClear();
    terminals = registerTerminalIpc({ openPage, startHost });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(hangUp).mockClear();
});

const startShell = async (win: FakeWindow = lastWindow()) => invoke(TERMINAL_CHANNEL.start, pageEvent(win), { cols: 80, rows: 24 });

describe("who may drive a terminal", () => {
    it("refuses every channel from the site origin, and starts nothing", async () => {
        await terminals.open(folder);

        // The site's frame passes the shell's own origin check, and still gets nothing here.
        expect(isTrustedUrl(SITE_ORIGIN, siteEvent().senderFrame?.url)).toBe(true);

        for (const channel of Object.values(TERMINAL_CHANNEL)) {
            expect(() => invoke(channel, siteEvent(), { cols: 80, rows: 24 })).toThrow("terminal: not a terminal window");
        }

        expect(hosts).toHaveLength(0);
        expect(fake.copied).toHaveLength(0);
    });

    it("refuses a terminal window's subframe, another page, and a window that is not ours", async () => {
        await terminals.open(folder);

        const win = lastWindow();
        const otherPage: IpcEvent = { sender: win.webContents, senderFrame: { url: "file:///elsewhere.html" } };
        const subframe: IpcEvent = { sender: win.webContents, senderFrame: { url: PAGE_URL } };

        for (const event of [otherPage, subframe, siteEvent()]) {
            expect(() => invoke(TERMINAL_CHANNEL.start, event, { cols: 80, rows: 24 })).toThrow("terminal: not a terminal window");
        }

        expect(hosts).toHaveLength(0);
    });

    it("has no way for the page to choose the folder or the shell", async () => {
        await terminals.open(folder);
        await invoke(TERMINAL_CHANNEL.start, pageEvent(), { cols: 80, cwd: "/etc", file: "/bin/evil", rows: 24 });

        const spawn = hosts[0]?.posted[0];

        expect(spawn).toMatchObject({ cwd: folder, type: "spawn" });
        expect(spawn?.type === "spawn" && spawn.file).not.toBe("/bin/evil");
    });
});

describe("opening", () => {
    it("opens one window per folder, titled with the path, and focuses it the second time", async () => {
        await terminals.open(folder);
        await terminals.open(folder);

        expect(fake.windows).toHaveLength(1);
        expect(lastWindow().options.title).toBe(`Terminal — ${folder}`);
        expect(lastWindow().focus).toHaveBeenCalled();
    });

    it("refuses a folder that does not exist, and opens nothing", async () => {
        await expect(terminals.open(path.join(folder, "missing"))).rejects.toThrow("does not exist");
        await expect(terminals.open("relative")).rejects.toThrow("invalid");
        expect(fake.windows).toHaveLength(0);
    });

    it("runs the window sandboxed in an in-memory session that cancels everything but local files", async () => {
        await terminals.open(folder);

        const preferences = lastWindow().options.webPreferences as Record<string, unknown>;

        expect(preferences).toMatchObject({ contextIsolation: true, nodeIntegration: false, partition: "neore-terminal", sandbox: true });
        expect(String(preferences.partition).startsWith("persist:")).toBe(false);

        const answers: boolean[] = [];

        for (const url of ["https://neore.example/api/x", "wss://neore.example/socket", "http://127.0.0.1:8788/chat", pathToFileURL(path.join(folder, "terminal.js")).href]) {
            fake.requestFilter?.({ url }, ({ cancel }) => {
                answers.push(cancel);
            });
        }

        expect(answers).toEqual([true, true, true, false]);
    });
});

describe("pages opened from a terminal", () => {
    const openFrom = async (address: unknown): Promise<unknown> => await invoke(TERMINAL_CHANNEL.openPage, pageEvent(), address);
    const opened = (): string[] => openPage.mock.calls.map(([url]) => url.href);

    it("opens a page of the web, and an address to listen on as the one to go to", async () => {
        await terminals.open(folder);
        await expect(openFrom("https://example.com/a?b=1")).resolves.toBeUndefined();
        await openFrom("http://localhost:5173/x");
        // eslint-disable-next-line sonarjs/no-clear-text-protocols -- what a dev server prints
        await openFrom("http://0.0.0.0:5173/x");
        // Another address of this computer can be another program's.
        await openFrom("http://127.0.0.2:5173/x");
        expect(opened()).toEqual(["https://example.com/a?b=1", "http://localhost:5173/x", "http://localhost:5173/x", "http://127.0.0.2:5173/x"]);
    });

    it("opens nothing else, whoever printed it", async () => {
        const withName = Object.assign(new URL("https://evil.example/"), { username: "example.com" });

        await terminals.open(folder);

        for (const address of ["file:///etc/passwd", "neore://auth/callback?code=1", withName.href, undefined, {}]) {
            // eslint-disable-next-line no-await-in-loop -- one after another, as a person clicks
            await expect(openFrom(address)).resolves.toContain("Only web pages");
        }

        expect(openPage).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")("brings a server's own port here first, names the server when that fails, and lets go of it with the window", async () => {
        await terminals.openSsh(server());
        await openFrom("https://example.com/");
        expect(forward).not.toHaveBeenCalled();
        await openFrom("http://localhost:5173/a#b");
        await openFrom("http://127.0.0.1/");
        expect(forward.mock.calls).toEqual([[5173], [80]]);
        expect(opened()).toEqual(["https://example.com/", "http://127.0.0.1:40000/a#b", "http://127.0.0.1:40000/"]);

        forward.mockRejectedValue(new Error("no"));
        await expect(openFrom("http://localhost:3000/")).resolves.toContain("deploy@build.example.com");
        expect(opened()).toHaveLength(3);
        lastWindow().close();
        expect(closeForwards).toHaveBeenCalledTimes(1);
    });

    it.skipIf(process.platform === "win32")("lets go of a port that arrives after its window closed, and opens nothing", async () => {
        await terminals.openSsh(server());

        const win = lastWindow();

        forward.mockImplementation(async () => {
            win.close();

            return 40_000;
        });
        await openFrom("http://localhost:5173/");
        expect(openPage).not.toHaveBeenCalled();
        expect(closeForwards).toHaveBeenCalledTimes(2);
    });
});

describe("a terminal on a server, on a Windows desktop", () => {
    afterEach(() => {
        system.release = undefined;
    });

    it.each([
        ["10.0.26100", "A terminal on a server is not available on Windows yet."],
        // Too old for any terminal: said first, since nothing else would help.
        ["10.0.17763", "The terminal needs Windows 10 version 1903 or later."],
    ])("is not offered on %s: nothing is asked of the server and no window opens", async (release, reason) => {
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");

        system.release = release;
        fake.handlers.clear();

        const windows = registerTerminalIpc({ startHost });
        const args = vi.fn(async () => ["-t", "--", "build.example.com"]);

        platform.mockRestore();

        expect(windows.sshAvailability.available).toBe(false);
        await expect(windows.openSsh({ args, attach: args, closeForwards, deviceId: "host-1", forward, label: "deploy@build.example.com" })).rejects.toThrow(reason);
        expect(args).not.toHaveBeenCalled();
        expect(fake.windows).toHaveLength(0);
    });
});

const SSH_ARGS = ["-o", "StrictHostKeyChecking=yes", "-t", "--", "build.example.com"];
const server = (args: () => Promise<string[]> = async () => SSH_ARGS, attach: () => Promise<string[]> = async () => SSH_ARGS) => {
    return { args, attach, closeForwards, deviceId: "host-1", forward, label: "deploy@build.example.com" };
};

describe.skipIf(process.platform === "win32")("a terminal on a server", () => {
    it("asks for the shell's arguments before it opens a window, and a server that is not trusted gets none", async () => {
        const refused = vi.fn(async () => {
            throw new Error("the server's host key was not trusted");
        });

        await expect(terminals.openSsh(server(refused))).rejects.toThrow("not trusted");
        expect(refused).toHaveBeenCalledTimes(1);
        expect(fake.windows).toHaveLength(0);
        expect(hosts).toHaveLength(0);
    });

    it("runs ssh with those arguments and the environment ssh needs, and nothing the app runs under", async () => {
        vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
        vi.stubEnv("NEORE_SITE_URL", "https://neore.example");
        vi.stubEnv("AWS_SECRET_ACCESS_KEY", "do-not-hand-on");
        vi.stubEnv("SSH_AUTH_SOCK", "/run/user/1000/agent.sock");

        await terminals.openSsh(server());

        expect(lastWindow().options.title).toBe("Terminal — deploy@build.example.com");

        const result = await startShell();
        const spawn = hosts[0]?.posted[0];

        expect(result).toMatchObject({ shell: "ssh" });
        expect(spawn).toMatchObject({ args: SSH_ARGS, type: "spawn" });
        expect(spawn?.type === "spawn" && path.basename(spawn.file)).toBe("ssh");
        expect(spawn?.type === "spawn" && path.isAbsolute(spawn.file)).toBe(true);

        const names = spawn?.type === "spawn" ? Object.keys(spawn.env) : [];

        expect(names).not.toContain("SSH_AUTH_SOCK");
        expect(names).not.toContain("ELECTRON_RUN_AS_NODE");
        expect(names).not.toContain("NEORE_SITE_URL");
        expect(names).not.toContain("AWS_SECRET_ACCESS_KEY");
        vi.unstubAllEnvs();
    });

    it("opens one window per server and focuses it the second time, without connecting again", async () => {
        const args = vi.fn(async () => SSH_ARGS);

        await terminals.openSsh(server(args));
        await terminals.openSsh(server(args));

        expect(fake.windows).toHaveLength(1);
        expect(args).toHaveBeenCalledTimes(1);
        expect(lastWindow().focus).toHaveBeenCalled();
    });

    it("opens the window once when the same server is clicked twice while it connects", async () => {
        let answer: (value: string[]) => void = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the project's TypeScript lib does not have it yet
        const pending = new Promise<string[]>((resolve) => {
            answer = resolve;
        });
        const args = vi.fn(() => pending);

        const first = terminals.openSsh(server(args));
        const second = terminals.openSsh(server(args));

        answer(SSH_ARGS);
        await Promise.all([first, second]);

        expect(args).toHaveBeenCalledTimes(1);
        expect(fake.windows).toHaveLength(1);
    });

    it("lets a refused connection be tried again by the next click", async () => {
        const args = vi.fn(async () => SSH_ARGS);

        args.mockRejectedValueOnce(new Error("the server's host key was not trusted"));

        await expect(terminals.openSsh(server(args))).rejects.toThrow("not trusted");
        await terminals.openSsh(server(args));

        expect(args).toHaveBeenCalledTimes(2);
        expect(fake.windows).toHaveLength(1);
    });

    it("rides the connection that is still up for a new shell, and never connects again", async () => {
        const args = vi.fn(async () => SSH_ARGS);
        const attach = vi.fn(async () => SSH_ARGS);

        await terminals.openSsh(server(args, attach));
        await startShell();
        // The first start used what opening the window got.
        expect(attach).not.toHaveBeenCalled();

        hosts[0]?.emit({ exitCode: 255, signal: 0, type: "exit" });
        await startShell();

        expect(args).toHaveBeenCalledTimes(1);
        expect(attach).toHaveBeenCalledTimes(1);
        expect(hosts).toHaveLength(2);
    });

    it("starts no shell when the connection is gone, and says why", async () => {
        const attach = vi.fn(async () => SSH_ARGS);

        await terminals.openSsh(server(undefined, attach));
        await startShell();
        hosts[0]?.emit({ exitCode: 255, signal: 0, type: "exit" });
        attach.mockRejectedValueOnce(new Error("the connection to deploy@build.example.com is not up; connect it in the device window first"));

        await expect(startShell()).rejects.toThrow("connect it in the device window");
        expect(hosts).toHaveLength(1);
    });

    it("starts nothing for a window that closed while the restart looked up the connection", async () => {
        const attach = vi.fn(async () => SSH_ARGS);

        await terminals.openSsh(server(undefined, attach));
        await startShell();
        hosts[0]?.emit({ exitCode: 255, signal: 0, type: "exit" });

        let answer: (value: string[]) => void = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the project's TypeScript lib does not have it yet
        const pending = new Promise<string[]>((resolve) => {
            answer = resolve;
        });

        attach.mockImplementationOnce(() => pending);

        const restarting = startShell();

        lastWindow().close();
        answer(SSH_ARGS);

        await expect(restarting).rejects.toThrow("went away");
        expect(hosts).toHaveLength(1);
    });

    it("names the server in the exit report, so the page can say the connection ended", async () => {
        await terminals.openSsh(server());
        await startShell();
        hosts[0]?.emit({ exitCode: 255, signal: 0, type: "exit" });

        expect(lastWindow().webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.exit, { crashed: false, exitCode: 255, host: "deploy@build.example.com" });
    });

    it("keeps the channels the local terminal has: the site cannot drive it, and a local shell reports no host", async () => {
        await terminals.openSsh(server());

        for (const channel of Object.values(TERMINAL_CHANNEL)) {
            expect(() => invoke(channel, siteEvent(), { cols: 80, rows: 24 })).toThrow("terminal: not a terminal window");
        }

        await terminals.open(folder);
        await startShell();
        hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" });

        expect(lastWindow().webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.exit, { crashed: false, exitCode: 0 });
    });

    it("is refused where no terminal is offered", async () => {
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");

        fake.handlers.clear();

        const windows = registerTerminalIpc({ startHost });
        const args = vi.fn(async () => SSH_ARGS);

        platform.mockRestore();

        await expect(windows.openSsh(server(args))).rejects.toThrow("not available");
        expect(args).not.toHaveBeenCalled();
        expect(fake.windows).toHaveLength(0);
    });

    it("hangs up a server's shell with the app, as it does a local one", async () => {
        await terminals.openSsh(server());
        await startShell();

        fake.appListeners.get("before-quit")?.({ defaultPrevented: false });

        expect(hangUp).toHaveBeenCalledWith(9000);
    });
});

describe("unavailable platforms", () => {
    it("refuses cleanly where there is no pseudo-terminal: nothing is opened or started", async () => {
        const platform = vi.spyOn(process, "platform", "get").mockReturnValue("freebsd");

        fake.handlers.clear();

        const windows = registerTerminalIpc({ startHost });

        platform.mockRestore();

        expect(windows.availability.available).toBe(false);
        await expect(windows.open(folder)).rejects.toThrow("not available");
        await expect(windows.open(null)).rejects.toThrow("not available");
        expect(fake.windows).toHaveLength(0);
        expect(hosts).toHaveLength(0);
    });
});

describe("a session", () => {
    beforeEach(async () => {
        await terminals.open(folder);
    });

    it("starts the user's shell in the folder with no Neore-only variables", async () => {
        vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
        vi.stubEnv("NEORE_SITE_URL", "https://neore.example");

        const result = await startShell();
        const spawn = hosts[0]?.posted[0];

        expect(result).toMatchObject({ cwd: folder });
        expect(spawn).toMatchObject({ args: resolveShell().args, cols: 80, cwd: folder, rows: 24, type: "spawn" });
        expect(spawn?.type === "spawn" && Object.keys(spawn.env)).not.toContain("ELECTRON_RUN_AS_NODE");
        expect(spawn?.type === "spawn" && Object.keys(spawn.env)).not.toContain("NEORE_SITE_URL");
        expect(terminals.pids()).toEqual([9000]);
        vi.unstubAllEnvs();
    });

    it("refuses a second shell in the same window while one runs", async () => {
        await startShell();
        await expect(startShell()).rejects.toThrow("already running");
    });

    it("passes input, resizes and acknowledgements to the shell, validated", async () => {
        await startShell();
        await invoke(TERMINAL_CHANNEL.input, pageEvent(), "ls\n");
        await invoke(TERMINAL_CHANNEL.resize, pageEvent(), { cols: 100, rows: 30 });

        expect(hosts[0]?.posted).toContainEqual({ data: "ls\n", type: "input" });
        expect(hosts[0]?.posted).toContainEqual({ cols: 100, rows: 30, type: "resize" });
        expect(() => invoke(TERMINAL_CHANNEL.input, pageEvent(), "")).toThrow("input is invalid");
        expect(() => invoke(TERMINAL_CHANNEL.resize, pageEvent(), { cols: 0, rows: 1 })).toThrow("cols is invalid");
    });

    it("sends the shell's output to its own window, not to another terminal or the clipboard", async () => {
        const first = lastWindow();

        await terminals.open(path.dirname(folder));
        await startShell(first);
        hosts[0]?.emit({ data: "secret-token-123", type: "data" });

        expect(first.webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.data, "secret-token-123");
        expect(lastWindow().webContents.send).not.toHaveBeenCalled();
        expect(fake.copied).toEqual([]);
    });

    it("tells the window when the shell exits, and lets it start a new one", async () => {
        await startShell();
        hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" });

        expect(lastWindow().webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.exit, { crashed: false, exitCode: 0 });
        expect(terminals.pids()).toEqual([]);

        await startShell();
        expect(hosts).toHaveLength(2);
    });

    it("keeps no session for a shell that exited while its start was being reported", async () => {
        const starting = startShell();

        queueMicrotask(() => hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" }));
        await starting;

        expect(terminals.pids()).toEqual([]);

        await startShell();
        expect(hosts).toHaveLength(2);
    });

    it("tells every open window when a screen reader starts or stops, and no window that closed", async () => {
        await terminals.open(folder);
        await terminals.open(path.dirname(folder));

        const [first, second] = fake.windows as FakeWindow[];

        expect(invoke(TERMINAL_CHANNEL.screenReader, pageEvent(first))).toBe(false);

        first?.close();
        fake.appListeners.get("accessibility-support-changed")?.({}, true);

        expect(second?.webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.screenReader, true);
        expect(first?.webContents.send).not.toHaveBeenCalledWith(TERMINAL_EVENT.screenReader, true);
    });

    it("copies to and pastes from the clipboard for the window only", async () => {
        await invoke(TERMINAL_CHANNEL.copy, pageEvent(), "selected text");

        expect(fake.copied).toEqual(["selected text"]);
        expect(await invoke(TERMINAL_CHANNEL.paste, pageEvent())).toBe("from-clipboard");
    });
});

// A program's copy needs the user's grant in every kind of window: anything a shell prints can send it, `ssh` output included.
describe.each([
    { kind: "a local shell", open: async () => terminals.open(folder) },
    ...(process.platform === "win32" ? [] : [{ kind: "a shell on a server", open: async () => terminals.openSsh(server()) }]),
])("a copy the program asks for (OSC 52) in $kind", ({ open }) => {
    const programCopy = (text = "from the program") => invoke(TERMINAL_CHANNEL.programCopy, pageEvent(), text);

    beforeEach(async () => {
        await open();
        await startShell();
    });

    it("is refused without a grant, and copies nothing", async () => {
        expect(await programCopy()).toBe(false);
        expect(fake.copied).toEqual([]);
    });

    it("goes through once the user allowed this shell", async () => {
        await invoke(TERMINAL_CHANNEL.allowProgramCopy, pageEvent());

        expect(await programCopy()).toBe(true);
        expect(fake.copied).toEqual(["from the program"]);
    });

    it("still validates the text once allowed", async () => {
        await invoke(TERMINAL_CHANNEL.allowProgramCopy, pageEvent());

        await expect(programCopy(42 as unknown as string)).rejects.toThrow("invalid");
    });

    it("is revoked when the shell ends, so a new shell must be allowed again", async () => {
        await invoke(TERMINAL_CHANNEL.allowProgramCopy, pageEvent());
        hosts[0]?.emit({ exitCode: 255, signal: 0, type: "exit" });

        // Before the next start: starting a shell must not be what takes the grant away.
        expect(await programCopy()).toBe(false);

        await startShell();

        expect(await programCopy()).toBe(false);
        expect(fake.copied).toEqual([]);
    });

    it("is refused once the shell has ended, even if it was never allowed", async () => {
        hosts[0]?.emit({ exitCode: 255, signal: 0, type: "exit" });

        expect(await programCopy()).toBe(false);
        expect(fake.copied).toEqual([]);
    });

    it("is revoked when the page reloads", async () => {
        await invoke(TERMINAL_CHANNEL.allowProgramCopy, pageEvent());
        loadEvent(lastWindow(), "did-start-loading");

        expect(await programCopy()).toBe(false);

        await startShell();

        expect(await programCopy()).toBe(false);
        expect(fake.copied).toEqual([]);
    });

    it("is gone with the window, and a reopened window starts without it", async () => {
        const win = lastWindow();

        await invoke(TERMINAL_CHANNEL.allowProgramCopy, pageEvent());
        win.close();

        expect(() => invoke(TERMINAL_CHANNEL.programCopy, pageEvent(win), "x")).toThrow("not a terminal window");

        await open();
        await startShell();

        expect(await programCopy()).toBe(false);
        expect(fake.copied).toEqual([]);
    });

    it("cannot be granted before a shell runs", async () => {
        hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" });

        expect(() => invoke(TERMINAL_CHANNEL.allowProgramCopy, pageEvent())).toThrow("no running shell");
    });

    it("leaves the user's own copy alone: it works without a grant", async () => {
        await invoke(TERMINAL_CHANNEL.copy, pageEvent(), "selected text");

        expect(fake.copied).toEqual(["selected text"]);
    });

    it("is refused for the site, which has no such channel", () => {
        expect(() => invoke(TERMINAL_CHANNEL.programCopy, siteEvent(), "x")).toThrow("not a terminal window");
        expect(() => invoke(TERMINAL_CHANNEL.allowProgramCopy, siteEvent())).toThrow("not a terminal window");
    });
});

const loadEvent = (win: FakeWindow, event: string): void => {
    const call = win.webContents.on.mock.calls.find(([name]) => name === event);

    (call?.[1] as () => void)();
};

describe("a page that goes away", () => {
    beforeEach(async () => {
        await terminals.open(folder);
    });

    it("ends its shell on a reload, so the new page starts a fresh one", async () => {
        await startShell();
        loadEvent(lastWindow(), "did-start-loading");

        expect(hosts[0]?.posted).toContainEqual({ type: "kill" });
        expect(terminals.pids()).toEqual([]);

        await startShell();
        expect(hosts).toHaveLength(2);
        expect(terminals.pids()).toEqual([9001]);
    });

    it("ends its shell when the renderer crashes", async () => {
        await startShell();
        loadEvent(lastWindow(), "render-process-gone");

        expect(hosts[0]?.posted).toContainEqual({ type: "kill" });
        expect(terminals.pids()).toEqual([]);
    });

    it("hears nothing from the old shell once the new page has its own", async () => {
        await startShell();
        loadEvent(lastWindow(), "did-start-loading");
        await startShell();
        lastWindow().webContents.send.mockClear();

        hosts[0]?.emit({ data: "old output", type: "data" });
        hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" });

        expect(lastWindow().webContents.send).not.toHaveBeenCalled();
        expect(terminals.pids()).toEqual([9001]);
    });

    it("ends a shell that was still starting when the page reloaded", async () => {
        const starting = startShell();

        loadEvent(lastWindow(), "did-start-loading");
        await starting;

        expect(hosts[0]?.posted).toContainEqual({ type: "kill" });
        expect(terminals.pids()).toEqual([]);
        await startShell();
        expect(terminals.pids()).toEqual([9001]);
    });
});

describe("ending a terminal", () => {
    it("hangs up the shell when its window closes, and forgets the window", async () => {
        await terminals.open(folder);
        await startShell();

        const win = lastWindow();

        win.close();

        expect(hosts[0]?.posted).toContainEqual({ type: "kill" });
        expect(terminals.pids()).toEqual([]);
        expect(() => invoke(TERMINAL_CHANNEL.input, pageEvent(win), "x")).toThrow("not a terminal window");
    });

    it("a reopened terminal is a new window and a new shell, with nothing carried over", async () => {
        await terminals.open(folder);
        await startShell();
        lastWindow().close();
        await terminals.open(folder);
        await startShell();

        expect(fake.windows).toHaveLength(2);
        expect(hosts).toHaveLength(2);
        expect(hosts[1]?.posted[0]).toMatchObject({ type: "spawn" });
    });

    it("leaves the shells alone while a quit waits for the person's answer", async () => {
        await terminals.open(folder);
        await startShell();

        fake.appListeners.get("before-quit")?.({ defaultPrevented: true });

        expect(hangUp).not.toHaveBeenCalled();
        expect(terminals.pids()).toEqual([9000]);
    });

    it("kills every shell when the app quits", async () => {
        vi.spyOn(process, "kill").mockImplementation(() => true);

        await terminals.open(folder);
        await startShell();
        await terminals.open(path.dirname(folder));
        await startShell();

        // Electron's order: `before-quit`, then the windows close, then `will-quit`.
        fake.appListeners.get("before-quit")?.({ defaultPrevented: false });

        expect(hangUp).toHaveBeenCalledWith(9000);
        expect(hangUp).toHaveBeenCalledWith(9001);
        expect(hosts.every((host) => vi.mocked(host.handle.kill).mock.calls.length > 0)).toBe(true);

        for (const window of fake.windows as FakeWindow[]) {
            window.close();
        }

        expect(() => fake.appListeners.get("will-quit")?.()).not.toThrow();
    });

    it("kills a shell that ignored the hangup, and leaves one that is gone", async () => {
        const alive = new Set([9000, 9001]);
        const signal = vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
            if (!alive.has(pid)) {
                throw new Error("ESRCH");
            }

            if (sig === "SIGKILL") {
                alive.delete(pid);
            }

            return true;
        });

        await terminals.open(folder);
        await startShell();
        await terminals.open(path.dirname(folder));
        await startShell();

        fake.appListeners.get("before-quit")?.({ defaultPrevented: false });
        // The first shell exits on the hangup; the second one traps it.
        alive.delete(9000);

        for (const window of fake.windows as FakeWindow[]) {
            window.close();
        }

        fake.appListeners.get("will-quit")?.();

        expect(signal).toHaveBeenCalledWith(9001, "SIGKILL");
        expect(signal).not.toHaveBeenCalledWith(9000, "SIGKILL");
    });

    it("lets shells start again when a quit was cancelled", async () => {
        vi.useFakeTimers();
        vi.spyOn(process, "kill").mockImplementation(() => true);

        try {
            await terminals.open(folder);
            fake.appListeners.get("before-quit")?.({ defaultPrevented: false });
            vi.advanceTimersByTime(6000);
            await startShell();

            expect(terminals.pids()).toEqual([9000]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not signal the shells of a cancelled quit when the next quit ends", async () => {
        vi.useFakeTimers();

        const signal = vi.spyOn(process, "kill").mockImplementation(() => true);

        try {
            await terminals.open(folder);
            await startShell();
            fake.appListeners.get("before-quit")?.({ defaultPrevented: false });
            vi.advanceTimersByTime(6000);
            lastWindow().close();
            signal.mockClear();

            fake.appListeners.get("will-quit")?.();

            expect(signal).not.toHaveBeenCalledWith(9000, "SIGKILL");
        } finally {
            vi.useRealTimers();
        }
    });

    it("ends the host of a shell that is still starting", async () => {
        await terminals.open(folder);

        const starting = startShell();

        fake.appListeners.get("before-quit")?.({ defaultPrevented: false });

        // No session exists yet, so only the host itself can be ended.
        expect(hosts[0]?.handle.kill).toHaveBeenCalled();

        await starting;
    });

    it("keeps nothing of the output after the window closes", async () => {
        // Exposes the collector to this test only.
        setFlagsFromString("--expose-gc");

        const collect = runInNewContext("gc") as () => void;
        const settle = async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 0);
            });
            collect();
        };

        await terminals.open(folder);
        await startShell();
        await settle();

        const before = process.memoryUsage().heapUsed;

        // 64 MB of distinct text through the shell's window; the window's own copy is the mock's record of the send.
        // Strings stay under V8's external-string size, which would not count toward the heap.
        for (let index = 0; index < 128; index += 1) {
            // A flat string, not a rope: `padEnd`/`repeat` would cost almost no memory and prove nothing.
            hosts[0]?.emit({ data: Buffer.alloc(512 * 1024, index + 1).toString("latin1"), type: "data" });
        }

        lastWindow().close();
        lastWindow().webContents.send.mockClear();
        await settle();

        // Nothing in the controller or the session still points at the text.
        expect(process.memoryUsage().heapUsed - before).toBeLessThan(16 * 1024 * 1024);
    });
});

describe.skipIf(process.platform === "win32")("a sign-in terminal", () => {
    const login = { args: ["--cli", "auth", "login"], command: "/opt/agent/bin/agent", cwd: folder, env: { REGION: "global", TERM: "xterm-256color" }, key: "fake", title: "Sign in to Fake" };

    it("runs the login command it was given in a window of its own, whatever the page asks for", async () => {
        await terminals.openLogin(login);

        expect(lastWindow().options.title).toBe("Terminal — Sign in to Fake");
        expect(await invoke(TERMINAL_CHANNEL.start, pageEvent(), { cols: 80, cwd: "/etc", file: "/bin/evil", rows: 24 })).toMatchObject({ shell: "agent" });
        expect(hosts[0]?.posted[0]).toMatchObject({ args: login.args, cwd: folder, env: login.env, file: login.command, type: "spawn" });
        // The terminal type is the terminal's own, added here for the login as it is for a shell.
        expect(hosts[0]?.posted[0]).toMatchObject({ env: { COLORTERM: "truecolor", REGION: "global", TERM: "xterm-256color" } });
    });

    it("is reachable from its own page only", async () => {
        await terminals.openLogin(login);

        expect(() => invoke(TERMINAL_CHANNEL.start, siteEvent(), { cols: 80, rows: 24 })).toThrow("terminal: not a terminal window");
        expect(hosts).toHaveLength(0);
    });

    it("hands the caller nothing but the end of the command, and the output goes to the window alone", async () => {
        const handle = await terminals.openLogin(login);

        expect(Object.keys(handle).toSorted((left, right) => left.localeCompare(right))).toEqual(["close", "ended"]);
        await startShell();
        hosts[0]?.emit({ data: "Paste code here if prompted > ", type: "data" });
        expect(lastWindow().webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.data, "Paste code here if prompted > ");
    });

    it("tells the caller when the command ended, and keeps the window for the person to read", async () => {
        const handle = await terminals.openLogin(login);
        const watched = { ended: false };
        const watching = (async () => {
            await handle.ended;
            watched.ended = true;
        })();

        await startShell();
        await Promise.resolve();
        expect(watched.ended).toBe(false);

        hosts[0]?.emit({ exitCode: 1, signal: 0, type: "exit" });
        await watching;
        expect(lastWindow().webContents.send).toHaveBeenCalledWith(TERMINAL_EVENT.exit, { crashed: false, exitCode: 1 });
        expect(fake.windows).toHaveLength(1);
    });

    it("runs the login once: a restart is refused, so it never signs in again unasked", async () => {
        await terminals.openLogin(login);
        await startShell();
        hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" });

        await expect(startShell()).rejects.toThrow("ran its login once");
        expect(hosts).toHaveLength(1);
    });

    it("is not over when its window first loads its page: the page has yet to start the login", async () => {
        const handle = await terminals.openLogin(login);
        const watched = { ended: false };
        const watching = (async () => {
            await handle.ended;
            watched.ended = true;
        })();

        // Electron reports the first load of the page as `did-start-loading` too.
        loadEvent(lastWindow(), "did-start-loading");
        await Promise.resolve();
        expect(watched.ended).toBe(false);
        await expect(startShell()).resolves.toMatchObject({ shell: "agent" });

        hosts[0]?.emit({ exitCode: 0, signal: 0, type: "exit" });
        await watching;
        expect(watched.ended).toBe(true);
    });

    it("is over when its page reloads, when its window closes, and when the command cannot start", async () => {
        const reloaded = await terminals.openLogin(login);

        await startShell();
        loadEvent(lastWindow(), "did-start-loading");
        await reloaded.ended;
        expect(hosts[0]?.posted).toContainEqual({ type: "kill" });
        await expect(startShell()).rejects.toThrow("ran its login once");

        const closedWindow = await terminals.openLogin({ ...login, key: "other" });

        await startShell();
        closedWindow.close();
        await closedWindow.ended;
        expect(hosts[1]?.posted).toContainEqual({ type: "kill" });

        const broken = await terminals.openLogin({ ...login, key: "broken" });

        failSpawn = true;
        await expect(startShell()).rejects.toThrow("spawn failed");
        await broken.ended;
    });

    it("opens one window per agent: a running login of the same agent is refused, and another agent's is not", async () => {
        await terminals.openLogin(login);
        await startShell();

        await expect(terminals.openLogin(login)).rejects.toThrow("already open");
        await terminals.openLogin({ ...login, key: "other" });
        expect(fake.windows).toHaveLength(2);
    });

    it("replaces the window of a login that is over, left open only to be read", async () => {
        await terminals.openLogin(login);
        await startShell();
        hosts[0]?.emit({ exitCode: 1, signal: 0, type: "exit" });

        const again = await terminals.openLogin(login);

        expect(fake.windows).toHaveLength(2);
        await expect(startShell()).resolves.toMatchObject({ shell: "agent" });
        hosts[1]?.emit({ exitCode: 0, signal: 0, type: "exit" });
        await again.ended;
    });

    it("counts a running login as work a quit would stop, though it only waits at a prompt", async () => {
        await terminals.openLogin(login);
        expect(terminals.runningCommand()).toBeUndefined();

        await startShell();
        await expect(terminals.runningCommand()).resolves.toBe(true);
    });
});
