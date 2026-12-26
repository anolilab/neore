/**
 * The local terminal in the Electron main process: one window per folder, one shell per window.
 *
 * A terminal is a shell running as the user, outside the device sandbox, so it is reachable from one
 * place only: the terminal window's own page. The site's preload has no terminal channel, and every
 * handler here checks that the sender is a terminal window's main frame on our own page. The window
 * runs in an in-memory session that cancels every request but `file:`, so nothing a shell prints can
 * leave the machine from here, and nothing is written to disk.
 */
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BrowserWindow as BrowserWindowInstance, IpcMainInvokeEvent, Session, WebContents } from "electron";
import { app, BrowserWindow, clipboard, dialog, ipcMain, session as electronSession, utilityProcess } from "electron";

import { reportLoadFailure } from "../load-failure";
import { anyShellBusy } from "./busy";
import { TERMINAL_CHANNEL, TERMINAL_EVENT } from "./channels";
import { createBrowserScript } from "./open-page";
import { isOwnComputer, pagePort, parsePageAddress } from "./page-request";
import type { HostEvent, HostRequest } from "./protocol";
import type { HostHandle, TerminalSession } from "./session";
import { startSession } from "./session";
import type { Availability } from "./shell";
import { readFolder, resolveShell, resolveSsh, shellEnvironment, sshEnvironment, sshTerminalAvailability, systemLang, terminalAvailability } from "./shell";
import { readAck, readCopy, readInput, readSize } from "./validate";

const WINDOW_DIR = path.join(__dirname, "terminal-window");
const TERMINAL_PAGE = path.join(WINDOW_DIR, "terminal.html");
const TERMINAL_PRELOAD = path.join(WINDOW_DIR, "preload.cjs");
const HOST_PATH = path.join(__dirname, "terminal-host.cjs");
/** No `persist:` prefix: the session lives in memory and is gone when the app quits. */
const PARTITION = "neore-terminal";

/** A shell on a server: the local `ssh` on the pseudo-terminal, through the connection the device module holds open. */
interface SshEntry {
    /** The arguments for a restart: only a connection that is still up, never a new one. */
    attach: () => Promise<string[]>;
    closeForwards: () => Promise<void>;
    /** The arguments for the next start, as `args` returned them when the window opened. Used once. */
    first?: string[];
    forward: (port: number) => Promise<number>;
    label: string;
}

/** What runs on the pseudo-terminal. */
interface Launch {
    args: string[];
    env: Record<string, string>;
    file: string;
    name: string;
}

/**
 * An agent's own login command, run in a terminal window of its own in place of a shell (`openLogin`). The sign-in code that
 * opens it gets back `LoginTerminal` and nothing else: what the command prints goes to the window only, and what the person
 * types goes from the window to the command only.
 */
export interface LoginLaunch {
    args: string[];
    /** The program to run, as the agent's spawn plan names it. */
    command: string;
    cwd: string;
    env: Record<string, string>;
    /** Names the window: one sign-in terminal per agent. */
    key: string;
    title: string;
}

/** What the sign-in code can do with a login terminal: wait for it to end, and end it. No output to read, no input to write. */
export interface LoginTerminal {
    close: () => void;
    ended: Promise<void>;
}

/** The login a window runs: once, never a shell, and never again after it ended or its page reloaded. */
interface LoginEntry {
    end: () => void;
    launch: Launch;
    /** The login ended (its command, its window, or a start that failed): a window left open is only to read. */
    over: boolean;
    started: boolean;
}

interface Entry {
    /** Held in memory only: the shell the user allowed to write the clipboard (OSC 52). It counts only while it is the running `session`, so it ends with that shell. */
    clipboardGrant?: TerminalSession;
    closed: boolean;
    /** The folder of a local shell; the home folder, which ssh starts in, for one on a server. */
    cwd: string;
    /** Counts the page loads this window has had; a shell belongs to the load it was started for. */
    epoch: number;
    /** Set for a sign-in terminal: its window runs this login and no shell. */
    login?: LoginEntry;
    session?: TerminalSession;
    ssh?: SshEntry;
    starting: boolean;
    window: BrowserWindowInstance;
}

/** A server the device module has paired. */
export interface SshTerminal {
    /** The `ssh` arguments of a shell on it (`device-core`'s `hostTerminal`). Asks to trust the server's key when it must. */
    args: () => Promise<string[]>;
    /** The arguments for a new shell on the connection that is still up (`hostTerminalAttach`); rejects when it is not, and never connects. */
    attach: () => Promise<string[]>;
    /** Ends what `forward` opened (`hostForwardClose`). */
    closeForwards: () => Promise<void>;
    deviceId: string;
    /** Makes a port of the server's own reachable from this computer alone, over the connection that is up, and answers the port here (`hostForward`). */
    forward: (port: number) => Promise<number>;
    /** `user@address`, for the window's title and for saying which connection ended. */
    label: string;
}

/** What the device window and the tray ask for. */
export interface TerminalOpener {
    availability: Availability;
    /** Opens a terminal for the folder, or asks for one when it is `null`. Rejects with the reason it cannot. */
    open: (folder: string | null) => Promise<void>;
    /** Opens a terminal that runs an agent's login command and nothing else. Only the sign-in code calls it. Rejects when there is no terminal, or one of this agent is open. */
    openLogin: (login: LoginLaunch) => Promise<LoginTerminal>;
    /** Opens a terminal on a server. Rejects, and opens no window, when the server cannot be reached or trusted. */
    openSsh: (terminal: SshTerminal) => Promise<void>;
    /** Whether a terminal on a server is offered: not on Windows yet. */
    sshAvailability: Availability;
}

export interface TerminalController extends TerminalOpener {
    /** The process ids of the shells running now. */
    pids: () => number[];
    /** `undefined` when no shell is running, so there is nothing to ask the system about. */
    runningCommand: () => Promise<boolean> | undefined;
}

export interface TerminalOptions {
    /** Opens a web page the person asked for: in the browser panel when it is switched on, else in the system browser. */
    openPage?: (url: URL) => void;
    /** Starts a host process. The default is an Electron utility process; tests pass a fake. */
    startHost?: () => HostHandle;
}

/** Sends the signal and says whether the process was there to receive it (`0` only checks). */
const signalled = (pid: number, signal: 0 | "SIGKILL"): boolean => {
    try {
        process.kill(pid, signal);

        return true;
    } catch {
        return false;
    }
};

/** How long the shells get to act on the hangup (save their history) before what is left is killed. */
const QUIT_GRACE_MS = 500;
const QUIT_POLL_MS = 20;
/** After this long without the process ending, a quit that began is taken to have been cancelled. */
const QUIT_RESET_MS = 5000;

/** Blocks, for at most the grace period, until none of the pids is alive. The app is on its way out. */
const waitForHangups = (pids: ReadonlySet<number>): void => {
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + QUIT_GRACE_MS;

    while (Date.now() < deadline && [...pids].some((pid) => signalled(pid, 0))) {
        Atomics.wait(pause, 0, 0, QUIT_POLL_MS);
    }
};

const forkHost = (): HostHandle => {
    const child = utilityProcess.fork(HOST_PATH, [], { serviceName: "Neore terminal host", stdio: "ignore" });

    return {
        kill: () => {
            child.kill();
        },
        onExit: (listener) => {
            child.once("exit", listener);
        },
        onMessage: (listener) => {
            child.on("message", (message: HostEvent) => listener(message));
        },
        post: (request: HostRequest) => {
            child.postMessage(request);
        },
    };
};

/** The terminal window may read its own files and nothing else; it asks for no permission and is given none. */
const lockDownSession = (ses: Session): void => {
    ses.webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: !details.url.startsWith("file://") });
    });
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
};

export const registerTerminalIpc = (options: TerminalOptions = {}): TerminalController => {
    const availability = terminalAvailability();
    const sshAvailability = availability.available ? sshTerminalAvailability() : availability;
    const startHost = options.startHost ?? forkHost;
    const browserScript = createBrowserScript();
    const entries = new Map<WebContents, Entry>();
    const byFolder = new Map<string, Entry>();
    /** Every host not yet gone, so one still starting its shell is ended at quit as well. */
    const hosts = new Set<HostHandle>();
    /** The shells hung up at quit, checked once more at the very end. */
    const quitPids = new Set<number>();
    const pageUrl = pathToFileURL(TERMINAL_PAGE).href;
    let lockedDown = false;
    let quitting = false;
    let quitReset: ReturnType<typeof setTimeout> | undefined;

    const trackedHost = (): HostHandle => {
        const host = startHost();

        hosts.add(host);
        host.onExit(() => hosts.delete(host));

        return host;
    };

    const send = (target: WebContents, channel: string, payload?: unknown): void => {
        if (!target.isDestroyed()) {
            target.send(channel, payload);
        }
    };

    /** The page went away (a reload, a crash): its shell goes with it, and nothing it prints reaches the next page. */
    const endShell = (entry: Entry): void => {
        /* eslint-disable no-param-reassign -- an entry is this window's mutable record */
        entry.epoch += 1;
        entry.starting = false;
        entry.session?.kill();
        entry.session = undefined;

        /* eslint-enable no-param-reassign */
        // A login that lost its page after it started is over. The first load of the window is not that: its page has yet to start the login.
        if (entry.login?.started === true) {
            entry.login.end();
        }
    };

    /** Brings the window that already has this key to the front. */
    const focusExisting = (key: string): boolean => {
        const existing = byFolder.get(key);

        if (existing === undefined || existing.closed) {
            return false;
        }

        if (existing.window.isMinimized()) {
            existing.window.restore();
        }

        existing.window.show();
        existing.window.focus();

        return true;
    };

    /** `key` names the window: a folder, a server, or an agent's login. A window already open for the key is brought forward and returned. */
    const openWindow = (key: string, cwd: string, title: string, ssh?: SshEntry, login?: LoginEntry): BrowserWindowInstance => {
        const existing = byFolder.get(key);

        if (existing !== undefined && focusExisting(key)) {
            return existing.window;
        }

        if (!lockedDown) {
            lockDownSession(electronSession.fromPartition(PARTITION));
            lockedDown = true;
        }

        const window = new BrowserWindow({
            backgroundColor: "#1e1e1e",
            height: 520,
            minHeight: 240,
            minWidth: 360,
            // The title says which folder, or which server, this shell is in.
            title: `Terminal — ${title}`,
            webPreferences: {
                // A minimized window still acknowledges output; throttled timers would leave a busy shell paused.
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                partition: PARTITION,
                preload: TERMINAL_PRELOAD,
                sandbox: true,
                webSecurity: true,
                webviewTag: false,
            },
            width: 780,
        });
        const { webContents } = window;
        const entry: Entry = { closed: false, cwd, epoch: 0, login, ssh, starting: false, window };

        entries.set(webContents, entry);
        byFolder.set(key, entry);

        webContents.setWindowOpenHandler(() => {
            return { action: "deny" };
        });
        // Same guards as every other local window: nothing moves it off its page.
        webContents.on("will-navigate", (event) => event.preventDefault());
        webContents.on("will-redirect", (event) => event.preventDefault());
        webContents.on("will-attach-webview", (event) => event.preventDefault());
        window.on("page-title-updated", (event) => event.preventDefault());
        // A reload (the default menu has one) does not pass through `will-navigate`, and the new page knows nothing of the old shell.
        webContents.on("did-start-loading", () => endShell(entry));
        webContents.on("render-process-gone", () => endShell(entry));
        window.on("closed", () => {
            // Closing the window ends its shell and drops everything it held.
            entry.closed = true;
            endShell(entry);
            // A window closed before its login started has no login to run.
            entry.login?.end();
            // eslint-disable-next-line unicorn/prefer-await -- best effort: the forwards end with the connection at the latest
            entry.ssh?.closeForwards().catch(() => {});
            entries.delete(webContents);

            if (byFolder.get(key) === entry) {
                byFolder.delete(key);
            }
        });
        reportLoadFailure(window.loadFile(TERMINAL_PAGE), "the terminal window");

        return window;
    };

    const open = async (folder: string | null): Promise<void> => {
        if (!availability.available) {
            throw new Error(availability.reason);
        }

        if (folder !== null) {
            const cwd = readFolder(folder);

            openWindow(cwd, cwd, cwd);

            return;
        }

        // Attached to the window the user clicked in: a parentless dialog can open behind an always-on-top one.
        const parent = BrowserWindow.getFocusedWindow();
        const pickerOptions = { properties: ["openDirectory" as const] };
        const result = parent === null ? await dialog.showOpenDialog(pickerOptions) : await dialog.showOpenDialog(parent, pickerOptions);
        const [picked] = result.filePaths;

        if (picked !== undefined && !result.canceled) {
            const cwd = readFolder(picked);

            openWindow(cwd, cwd, cwd);
        }
    };

    const openLogin = async (login: LoginLaunch): Promise<LoginTerminal> => {
        if (!availability.available) {
            throw new Error(availability.reason);
        }

        const key = `login:${login.key}`;

        const existing = byFolder.get(key);

        if (existing !== undefined && !existing.closed) {
            // A second login of one agent would share its account, so a running one is refused. A window whose login is over is only there to read: it is replaced.
            if (existing.login?.over !== true) {
                throw new Error("terminal: a sign-in terminal of this agent is already open");
            }

            existing.window.close();
            byFolder.delete(key);
        }

        let resolveEnded: () => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const ended = new Promise<void>((resolve) => {
            resolveEnded = resolve;
        });
        const entry: LoginEntry = {
            end: () => {
                entry.over = true;
                resolveEnded();
            },
            launch: {
                args: login.args,
                // The terminal type is the terminal's, as it is for a shell.
                env: { ...login.env, COLORTERM: "truecolor", TERM: "xterm-256color" },
                file: login.command,
                name: path.basename(login.command),
            },
            over: false,
            started: false,
        };
        const window = openWindow(key, login.cwd, login.title, undefined, entry);

        return {
            close: () => {
                if (!window.isDestroyed()) {
                    window.close();
                }
            },
            ended,
        };
    };

    /** A server whose connection is being made for a window that is not open yet, so a second click joins it. */
    const connecting = new Map<string, Promise<void>>();

    const openSsh = async (terminal: SshTerminal): Promise<void> => {
        if (!sshAvailability.available) {
            throw new Error(sshAvailability.reason);
        }

        const key = `ssh:${terminal.deviceId}`;

        if (focusExisting(key)) {
            return;
        }

        const pending = connecting.get(key);

        if (pending !== undefined) {
            await pending;

            return;
        }

        // Before any window: connecting is what asks to trust the server's key, and a server that is not trusted gets no shell.
        const opening = (async () => {
            const first = await terminal.args();

            openWindow(key, homedir(), terminal.label, {
                attach: terminal.attach,
                closeForwards: terminal.closeForwards,
                first,
                forward: terminal.forward,
                label: terminal.label,
            });
        })();

        connecting.set(key, opening);

        try {
            await opening;
        } finally {
            connecting.delete(key);
        }
    };

    /** What to run on the pseudo-terminal: the user's login shell, or `ssh` to a server. */
    const localLaunch = (): Launch => {
        const shell = resolveShell();
        const lang = process.platform === "darwin" ? systemLang(app.getSystemLocale()) : undefined;

        return { args: shell.args, env: shellEnvironment(process.env, browserScript.path(), lang), file: shell.file, name: path.basename(shell.file) };
    };

    const sshLaunch = async (ssh: SshEntry): Promise<Launch> => {
        // A restart rides the connection if it is still up and otherwise fails: bringing a server back (and its trust prompt) is the device window's.
        const args = ssh.first ?? await ssh.attach();

        // eslint-disable-next-line no-param-reassign -- an entry is this window's mutable record
        ssh.first = undefined;

        return { args, env: sshEnvironment(), file: resolveSsh(), name: "ssh" };
    };

    const startedLogin = (login: LoginEntry): Launch => {
        if (login.started) {
            throw new Error("terminal: this window ran its login once. Close it and sign in again from the device window");
        }

        // eslint-disable-next-line no-param-reassign -- an entry is this window's mutable record
        login.started = true;

        return login.launch;
    };

    /** The sender is a terminal window's own main frame, on our page. Returns its entry. */
    const entryOf = (event: IpcMainInvokeEvent): Entry => {
        const entry = entries.get(event.sender);

        if (
            entry === undefined
            || entry.closed
            || event.senderFrame === null
            || event.senderFrame !== event.sender.mainFrame
            || event.senderFrame.url !== pageUrl
        ) {
            throw new Error("terminal: not a terminal window");
        }

        return entry;
    };

    const handle = <Result>(channel: string, handler: (entry: Entry, ...args: unknown[]) => Result): void => {
        ipcMain.handle(channel, (event, ...args) => handler(entryOf(event), ...args));
    };

    const liveSession = (entry: Entry): TerminalSession => {
        if (entry.session === undefined) {
            throw new Error("terminal: no shell is running");
        }

        return entry.session;
    };

    /* eslint-disable no-param-reassign -- an entry is this window's mutable record; the handlers below are its only writers */
    handle(TERMINAL_CHANNEL.start, async (entry, size) => {
        const { cols, rows } = readSize(size);

        if (entry.session !== undefined || entry.starting) {
            throw new Error("terminal: a shell is already running");
        }

        const { epoch } = entry;
        let exited = false;

        entry.starting = true;

        try {
            // A local shell starts at once: awaiting first would let a quit or a reload slip in before its host exists.
            // A sign-in window never falls back to a shell, and runs its login once: a restart would sign in again unasked.
            let launch: Launch;

            if (entry.login === undefined) {
                launch = entry.ssh === undefined ? localLaunch() : await sshLaunch(entry.ssh);
            } else {
                launch = startedLogin(entry.login);
            }

            // Connecting can wait on a prompt for minutes; a window that went away meanwhile gets no login on the server.
            if (entry.closed || entry.epoch !== epoch) {
                throw new Error("terminal: the window went away");
            }

            const target = entry.window.webContents;
            const started = await startSession({
                onData: (data) => {
                    if (entry.epoch === epoch) {
                        send(target, TERMINAL_EVENT.data, data);
                    }
                },
                onExit: (info) => {
                    if (entry.epoch !== epoch) {
                        return;
                    }

                    exited = true;
                    entry.session = undefined;
                    send(target, TERMINAL_EVENT.exit, entry.ssh === undefined ? info : { ...info, host: entry.ssh.label });
                    // The sign-in code is told only that it ended, never how: its exit code is not what decides success.
                    entry.login?.end();
                },
                spawn: { args: launch.args, cols, cwd: entry.cwd, env: launch.env, file: launch.file, rows },
                startHost: trackedHost,
            });

            if (quitting) {
                quitPids.add(started.pid);
                started.killNow();
            } else if (entry.closed || entry.epoch !== epoch) {
                started.kill();
            } else if (!exited) {
                // A shell that ended while the host was still reporting its start has already told the page.
                entry.session = started;
            }

            return { cwd: entry.cwd, shell: launch.name };
        } catch (error) {
            // A login that never started is over, so the sign-in does not wait out its deadline for it.
            entry.login?.end();

            throw error;
        } finally {
            if (entry.epoch === epoch) {
                entry.starting = false;
            }
        }
    });
    /* eslint-enable no-param-reassign */

    handle(TERMINAL_CHANNEL.input, (entry, data) => liveSession(entry).write(readInput(data)));

    handle(TERMINAL_CHANNEL.resize, (entry, size) => {
        const { cols, rows } = readSize(size);

        liveSession(entry).resize(cols, rows);
    });

    handle(TERMINAL_CHANNEL.ack, (entry, chars) => entry.session?.ack(readAck(chars)));

    // The view draws its text for the eye only; with a screen reader running it also keeps the rows as readable, announced text.
    handle(TERMINAL_CHANNEL.screenReader, () => app.accessibilitySupportEnabled);
    app.on("accessibility-support-changed", (_event, active) => {
        for (const contents of entries.keys()) {
            send(contents, TERMINAL_EVENT.screenReader, active);
        }
    });

    // The page has no clipboard of its own (no permission, no `clipboard` module in a sandboxed preload).
    handle(TERMINAL_CHANNEL.copy, (_entry, text) => clipboard.writeText(readCopy(text)));

    // A program's copy (OSC 52) is the one write nobody at the keyboard asked for, and anything a shell prints can send it
    // (a remote host through `ssh`, `cat` of a downloaded file). So every shell, local or on a server, needs the user's grant.
    handle(TERMINAL_CHANNEL.programCopy, async (entry, text) => {
        if (entry.session === undefined || entry.clipboardGrant !== entry.session) {
            return false;
        }

        // Awaited: a copy that failed must not be answered as written.
        await clipboard.writeText(readCopy(text));

        return true;
    });

    handle(TERMINAL_CHANNEL.allowProgramCopy, (entry) => {
        if (entry.session === undefined) {
            throw new Error("terminal: there is no running shell to allow");
        }

        // eslint-disable-next-line no-param-reassign -- an entry is this window's mutable record
        entry.clipboardGrant = entry.session;
    });

    // A link the person clicked, or a program's request they allowed. In a shell on a server, "localhost" is the server: its port is brought here first.
    handle(TERMINAL_CHANNEL.openPage, async (entry, address) => {
        const url = parsePageAddress(address);

        if (url === undefined) {
            return "Only web pages can be opened from here.";
        }

        if (isOwnComputer(url)) {
            if (entry.ssh !== undefined) {
                try {
                    url.port = String(await entry.ssh.forward(pagePort(url)));
                } catch {
                    return `Nothing answers on port ${String(pagePort(url))} of ${entry.ssh.label}, or it may not be brought here.`;
                }

                // Never as `localhost`: a server's page would get what the person's own projects there keep in the browser.
                url.hostname = "127.0.0.1";
            } else if (url.hostname === "0.0.0.0" || url.hostname === "[::]") {
                // An address to listen on, not one to go to.
                url.hostname = "localhost";
            }
        }

        // The window can go while a server is asked, and then what was brought here goes too.
        if (entry.closed) {
            await entry.ssh?.closeForwards();
        } else {
            options.openPage?.(url);
        }

        return undefined;
    });

    handle(TERMINAL_CHANNEL.paste, () => clipboard.readText());

    // Quitting ends every shell the app started, before the app is gone. Electron closes the windows between
    // `before-quit` and `will-quit`, and a closing window forgets its entry, so the hangup goes out at `before-quit`.
    const hangUpAll = (): void => {
        quitting = true;
        // The page can still refuse to close (an unload guard), which cancels the quit without telling us:
        // a quit that has not ended the process by now was cancelled, and shells may start again.
        clearTimeout(quitReset);
        quitReset = setTimeout(() => {
            quitting = false;
            quitPids.clear();
        }, QUIT_RESET_MS);
        quitReset.unref();

        for (const { session } of entries.values()) {
            if (session === undefined) {
                continue;
            }

            quitPids.add(session.pid);

            session.killNow();
        }

        // A host still starting its shell has no session yet.
        for (const host of hosts) {
            host.kill();
        }
    };

    // A shell can ignore the hangup (`trap '' HUP`) and would outlive the app, so what is left at the end is killed.
    const finishQuit = (): void => {
        hangUpAll();
        waitForHangups(quitPids);

        for (const pid of quitPids) {
            if (signalled(pid, 0)) {
                signalled(pid, "SIGKILL");
            }
        }
    };

    app.on("before-quit", (event) => {
        // The quit is waiting for the person's answer (`quit-guard.ts`): the shells stay until it is given.
        if (event.defaultPrevented) {
            return;
        }

        // Only the shells of this attempt are signalled at the end: an id left from a cancelled one may be someone else's now.
        quitPids.clear();
        hangUpAll();
    });
    app.on("will-quit", () => {
        finishQuit();
        browserScript.dispose();
    });

    /** Whether quitting now would stop a command: see `busy.ts`. A shell on a server and a running login count while they are open. */
    const runningCommand = (): Promise<boolean> | undefined => {
        const pids: number[] = [];

        for (const { login, session, ssh } of entries.values()) {
            if (session === undefined) {
                continue;
            }

            // A server's commands cannot be seen from here, and a login waits at a prompt of its own, which looks idle to `anyShellBusy`.
            if (ssh !== undefined || login !== undefined) {
                return Promise.resolve(true);
            }

            pids.push(session.pid);
        }

        return pids.length === 0 ? undefined : anyShellBusy(pids);
    };

    return {
        availability,
        open,
        openLogin,
        openSsh,
        pids: () => {
            const pids: number[] = [];

            for (const entry of entries.values()) {
                if (entry.session !== undefined) {
                    pids.push(entry.session.pid);
                }
            }

            return pids;
        },
        runningCommand,
        sshAvailability,
    };
};
