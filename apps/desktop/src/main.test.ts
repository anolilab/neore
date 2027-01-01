/**
 * Exercises the main process through its real handlers, with `electron` mocked.
 * The real-binary suite (`e2e/`) covers the same paths against Electron 45; these
 * cases pin the security decisions and the handoffs. Mocking `electron` is the
 * only way to reach IPC handlers without launching it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { APPEARANCE_FILE, SHOW_FALLBACK_MS } from "./appearance.js";
import { CAPABILITIES_ARG } from "./channels.js";
import { DICTATION_SHORTCUT } from "./dictation/hold.js";
import type { DictationOptions } from "./dictation/index.js";
import { MENU_READY_GRACE_MS } from "./menu-delivery.js";
import { WINDOW_STATE_FILE } from "./window-state.js";

type Listener = (event: { preventDefault: () => void }, url: string) => void;

interface FakeWindow {
    /** `maximize`, `show` and `showInactive`, in the order the main process called them. */
    calls: string[];
    /** `isDestroyed()` of the window and its webContents. */
    destroyed: boolean;
    focused: boolean;
    handlers: Map<string, Listener>;
    id: number;
    loaded: string[];
    maximized: boolean;
    options: Record<string, unknown>;
    sent: string[];
    shown: boolean;
    webContents: {
        executeJavaScript: (code: string) => Promise<unknown>;
        getURL: () => string;
        handlers: Map<string, Listener>;
        id: number;
        isDestroyed: () => boolean;
        isLoading: () => boolean;
        /** What `isLoading()` answers: a navigation is still in progress. */
        loading: boolean;
        loadURL: (url: string) => Promise<void>;
        mainFrame: { url: string };
        on: (event: string, listener: Listener) => void;
        once: (event: string, listener: Listener) => void;
        send: (channel: string, payload?: unknown) => void;
        setWindowOpenHandler: (listener: (details: { url: string }) => { action: string }) => void;
        windowOpen?: (details: { url: string }) => { action: string };
    };
}

interface Fake {
    /** `systemPreferences.on("accent-color-changed")`: Windows and Linux. */
    accentChangedListeners: (() => void)[];
    accentColor: string;
    appHandlers: Map<string, (...args: unknown[]) => void>;
    applicationMenu?: { template: { label?: string; role?: string; submenu?: { click?: () => void; label?: string }[] }[] };
    copied: string[];
    focusedWindow: FakeWindow | null;
    ipc: Map<string, (event: unknown, payload?: unknown) => unknown>;
    /** What a window's `loadURL` rejects with, while set. */
    loadRejection?: Error;
    /** Another process holds the single-instance lock: this start is a second launch. */
    lockHeldElsewhere: boolean;
    /** `systemPreferences.subscribeNotification`: macOS distributed notifications, by name. */
    macNotifications: { callback: () => void; name: string | null }[];
    notificationFails: boolean;
    /** The `click` / `close` listeners of each notification shown, by index in `notifications`. */
    notificationHandlers: Map<string, () => void>[];
    notifications: { body?: string; title: string }[];
    opened: string[];
    /** What a site page answers to `executeJavaScript` (whether it is dark). */
    pageDark: boolean;
    payloads: { channel: string; payload: unknown; window: number }[];
    permissionCheck?: (wc: unknown, permission: string, requestingOrigin: string, details?: unknown) => boolean;
    permissionRequest?: (wc: unknown, permission: string, callback: (isAllowed: boolean) => void, details: { mediaTypes?: string[]; requestingUrl: string }) => void;
    /** The templates of the context menus popped up, and the text copied to the clipboard. */
    popped: { click?: () => void; label?: string; role?: string }[][];
    /** `powerMonitor.on`, in the order the main process registered them. */
    powerListeners: { event: string; listener: () => void }[];
    /** The native questions shown: the window each is on, and its options. */
    questions: { detail?: string; on: unknown }[];
    /** Every `before-quit` listener, in order. */
    quitHandlers: ((event: { defaultPrevented: boolean; preventDefault: () => void }) => void)[];
    shortcuts: Map<string, () => void>;
    /** `nativeTheme.shouldUseDarkColors`. */
    systemDark: boolean;
    /** `nativeTheme.on(...)`, by event name. */
    themeListeners: string[];
    /** Each theme watch a page was given (`pageThemeChangeScript`), unsettled until a case settles it. */
    themeWatches: { reject: (error: Error) => void; resolve: (dark: boolean) => void; window: number }[];
    /** The tray's icon file and menu, as they are now. */
    tray: { icon?: string; menu?: { click?: () => void; label?: string }[] };
    trayFails: boolean;
    trays: number;
    userData: string;
    windows: FakeWindow[];
}

/** What `main.ts` gave the dictation, which stays the real one but for its orders and what it says of itself. */
const dictation = vi.hoisted(() => {
    return { cancel: vi.fn(), finish: vi.fn(), isRecording: false, options: undefined as DictationOptions | undefined, window: undefined as unknown };
});

vi.mock("./dictation/index.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("./dictation/index.js")>();

    return {
        ...original,
        createDictation: (options: DictationOptions) => {
            dictation.options = options;

            return {
                ...original.createDictation(options),
                cancel: dictation.cancel,
                finish: dictation.finish,
                isRecording: () => dictation.isRecording,
                isWindow: (contents: unknown) => contents === dictation.window,
            };
        },
    };
});

/** No unit test asks the machine's systemd for scopes. */
vi.mock("./acp/agent-scope", () => {
    return { agentScopes: { current: () => undefined, start: async () => {} } };
});

vi.mock("electron", () => {
    const fakeElectron: Fake = {
        accentChangedListeners: [],
        accentColor: "0a84ffff",
        appHandlers: new Map(),
        copied: [],
        focusedWindow: null,
        ipc: new Map(),
        lockHeldElsewhere: false,
        macNotifications: [],
        notificationFails: false,
        notificationHandlers: [],
        notifications: [],
        opened: [],
        pageDark: true,
        payloads: [],
        popped: [],
        powerListeners: [],
        questions: [],
        quitHandlers: [],
        shortcuts: new Map(),
        systemDark: true,
        themeListeners: [],
        themeWatches: [],
        tray: {},
        trayFails: false,
        trays: 0,
        // This worker's own: the app writes into it, and the teardown removes it.
        userData: path.join(os.tmpdir(), `neore-desktop-test-${process.pid}`),
        windows: [],
    };

    /** A window record: its state and the methods `main.ts` calls, all on one object. */
    const createWindow = (options: Record<string, unknown> = {}): FakeWindow => {
        const id = fakeElectron.windows.length + 1;
        const handlers = new Map<string, Listener>();
        const webHandlers = new Map<string, Listener>();
        const window = {
            calls: [] as string[],
            center: () => {},
            // Like Electron's: the window goes at once, with `closed` and without `close`.
            destroy: () => {
                window.destroyed = true;
                handlers.get("closed")?.({ preventDefault: () => {} }, "");
            },
            destroyed: false,
            focus: () => {},
            focused: true,
            getNormalBounds: () => {
                return { height: 820, width: 1200, x: 0, y: 0 };
            },
            handlers,
            hide: () => {
                window.shown = false;
            },
            id,
            isDestroyed: () => window.destroyed,
            isFocused: () => window.focused,
            isMaximized: () => window.maximized,
            isMinimized: () => false,
            isVisible: () => window.shown,
            loaded: [] as string[],
            loadURL: (url: string) => {
                window.loaded.push(url);

                return fakeElectron.loadRejection === undefined ? Promise.resolve() : Promise.reject(fakeElectron.loadRejection);
            },
            maximize: () => {
                window.calls.push("maximize");
                window.maximized = true;
            },
            maximized: false,
            on: (event: string, listener: Listener) => {
                handlers.set(event, listener);

                return window;
            },
            once: (event: string, listener: Listener) => {
                handlers.set(event, listener);

                return window;
            },
            options,
            restore: () => {},
            sent: [] as string[],
            show: () => {
                window.calls.push("show");
                window.shown = true;
            },
            showInactive: () => {
                window.calls.push("showInactive");
                window.shown = true;
            },
            shown: false,
            webContents: {
                executeJavaScript: async (code: string) => {
                    if (!code.includes("MutationObserver")) {
                        return fakeElectron.pageDark;
                    }

                    // A theme watch answers only when the page's theme changes: never, unless a case says so.
                    return new Promise((resolve, reject) => {
                        fakeElectron.themeWatches.push({ reject, resolve, window: id });
                    });
                },
                getURL: () => window.loaded.at(-1) ?? "",
                handlers: webHandlers,
                id,
                isDestroyed: () => window.destroyed,
                isLoading: () => window.webContents.loading,
                loading: false,
                loadURL: (url: string) => {
                    window.loaded.push(url);

                    return Promise.resolve();
                },
                mainFrame: { url: "" },
                on: (event: string, listener: Listener) => {
                    webHandlers.set(event, listener);
                },
                // The device relay remembers each page that called it, until the page is gone.
                once: () => {},
                send: (channel: string, payload?: unknown) => {
                    window.sent.push(channel);
                    fakeElectron.payloads.push({ channel, payload, window: id });
                },
                setWindowOpenHandler: (listener: (details: { url: string }) => { action: string }) => {
                    window.webContents.windowOpen = listener;
                },
                windowOpen: undefined as FakeWindow["webContents"]["windowOpen"],
            },
        };

        fakeElectron.windows.push(window as unknown as FakeWindow);

        return window as unknown as FakeWindow;
    };

    // Plain functions, not `vi.fn`: `main.ts` calls them with `new`, and they return the record.
    const FakeBrowserWindow = function FakeBrowserWindow(options: Record<string, unknown>) {
        return createWindow(options);
    };

    FakeBrowserWindow.getFocusedWindow = (): FakeWindow | null => fakeElectron.focusedWindow;

    const FakeTray = function FakeTray() {
        if (fakeElectron.trayFails) {
            throw new Error("no system tray is available");
        }

        fakeElectron.trays += 1;

        return {
            on: () => {},
            setContextMenu: (menu: { template: Fake["tray"]["menu"] }) => {
                fakeElectron.tray.menu = menu.template;
            },
            setImage: (image: { file: string }) => {
                fakeElectron.tray.icon = path.basename(image.file);
            },
            setToolTip: () => {},
        };
    };

    const FakeNotification = function FakeNotification(options: { body?: string; title: string }) {
        if (fakeElectron.notificationFails) {
            throw new Error("notifications are unavailable");
        }

        fakeElectron.notifications.push(options);

        const handlers = new Map<string, () => void>();

        fakeElectron.notificationHandlers.push(handlers);

        return {
            on: (event: string, listener: () => void) => {
                handlers.set(event, listener);
            },
            show: () => {},
        };
    };

    return {
        app: {
            commandLine: { appendSwitch: () => {} },
            focus: () => {},
            getPath: () => fakeElectron.userData,
            getVersion: () => "0.0.0-test",
            isPackaged: false,
            isReady: () => true,
            name: "Neore",
            on: (event: string, listener: (...args: unknown[]) => void) => {
                fakeElectron.appHandlers.set(event, listener);

                if (event === "before-quit") {
                    fakeElectron.quitHandlers.push(listener);
                }
            },
            quit: () => {},
            requestSingleInstanceLock: () => !fakeElectron.lockHeldElsewhere,
            setAsDefaultProtocolClient: () => true,
        },
        BrowserWindow: FakeBrowserWindow,
        clipboard: {
            writeText: async (text: string) => {
                fakeElectron.copied.push(text);
            },
        },
        dialog: {
            // "Keep running", the default.
            showMessageBox: async (...args: unknown[]) => {
                fakeElectron.questions.push({ detail: (args.at(-1) as { detail?: string }).detail, on: args.length === 2 ? args[0] : undefined });

                return { response: 0 };
            },
        },
        fakeElectron,
        globalShortcut: {
            register: (accelerator: string, listener: () => void) => {
                fakeElectron.shortcuts.set(accelerator, listener);

                return true;
            },
        },
        ipcMain: {
            handle: (channel: string, listener: (event: unknown, payload?: unknown) => unknown) => fakeElectron.ipc.set(channel, listener),
            on: (channel: string, listener: (event: unknown, payload?: unknown) => unknown) => fakeElectron.ipc.set(channel, listener),
        },
        Menu: {
            buildFromTemplate: (template: Fake["popped"][number]) => {
                return {
                    popup: () => {
                        fakeElectron.popped.push(template);
                    },
                    template,
                };
            },
            setApplicationMenu: (menu: Fake["applicationMenu"]) => {
                fakeElectron.applicationMenu = menu;
            },
        },
        nativeImage: {
            createFromPath: (file: string) => {
                return {
                    resize: () => {
                        return { file };
                    },
                };
            },
        },
        nativeTheme: {
            on: (event: string) => {
                fakeElectron.themeListeners.push(event);
            },
            get shouldUseDarkColors() {
                return fakeElectron.systemDark;
            },
        },
        Notification: FakeNotification,
        powerMonitor: {
            on: (event: string, listener: () => void) => {
                fakeElectron.powerListeners.push({ event, listener });
            },
        },
        powerSaveBlocker: {},
        safeStorage: { isEncryptionAvailable: () => false },
        screen: {
            getAllDisplays: () => [{ workArea: { height: 1080, width: 1920, x: 0, y: 0 } }],
        },
        session: {
            defaultSession: {
                setPermissionCheckHandler: (listener: Fake["permissionCheck"]) => {
                    fakeElectron.permissionCheck = listener;
                },
                setPermissionRequestHandler: (listener: Fake["permissionRequest"]) => {
                    fakeElectron.permissionRequest = listener;
                },
            },
            // The browser panel's own session (`browser/index.ts`), locked down when the app starts.
            fromPartition: () => {
                return {
                    setPermissionCheckHandler: () => {},
                    setPermissionRequestHandler: () => {},
                    webRequest: { onBeforeRequest: () => {} },
                };
            },
        },
        shell: {
            openExternal: async (url: string) => {
                fakeElectron.opened.push(url);
            },
        },
        systemPreferences: {
            getAccentColor: () => fakeElectron.accentColor,
            on: (event: string, listener: () => void) => {
                if (event === "accent-color-changed") {
                    fakeElectron.accentChangedListeners.push(listener);
                }
            },
            subscribeNotification: (name: string | null, callback: () => void) => {
                fakeElectron.macNotifications.push({ callback, name });

                return fakeElectron.macNotifications.length;
            },
        },
        Tray: FakeTray,
    };
});

const fakeHandle: { state?: Fake } = {};

/** The mocked module's state, bound in `beforeAll`. */
const fake = (): Fake => fakeHandle.state as Fake;

const SITE = "http://localhost:5173";
const COMPOSER_SHORTCUT = "CommandOrControl+Shift+Space";
const WORDS = "x".repeat(400);
const SAFE_TOKEN_PATTERN = /^[\w-]{43}$/u;
const SITE_HTML_PATTERN = /^file:\/\/.*quick-composer\/index\.html$/u;
const TITLE_200 = "t".repeat(200);
const BLANK = " ".repeat(3);
const RECOVERY_PAGE_PATTERN = /^data:text\/html/u;
const sender = (url: string) => {
    const mainFrame = { url };

    return { sender: { id: -1, mainFrame }, senderFrame: mainFrame };
};
/** A sender whose frame is on `url` and is the top frame of `window`. */
const topFrameOf = (window: FakeWindow, url: string) => {
    Object.assign(window.webContents.mainFrame, { url });

    return { sender: window.webContents, senderFrame: window.webContents.mainFrame };
};
/** The main window is the only window the hand-offs are sent to, so only its frame may take them. */
const siteSender = () => topFrameOf(mainWindow(), `${SITE}/chat`);
const mainWindow = (): FakeWindow => fake().windows[0];
const isComposer = (window: FakeWindow): boolean => SITE_HTML_PATTERN.test(window.loaded[0] ?? "");
/** The Quick Composer windows still open: it exists only after its first use. */
const composerWindows = (): FakeWindow[] => fake().windows.filter((window) => isComposer(window) && !window.destroyed);
/** The composer the last `newComposer` made. */
const composer = (): FakeWindow => composerWindows().at(-1) as FakeWindow;
/** The shell probe's word on whether the composer window exists. */
const probeSaysComposer = (): boolean | undefined => (globalThis as { neoreShell?: { quickComposer: boolean } }).neoreShell?.quickComposer;
const pressComposerShortcut = (): void => fake().shortcuts.get(COMPOSER_SHORTCUT)?.();
const composerReady = (window: FakeWindow): void => window.handlers.get("ready-to-show")?.({ preventDefault: () => {} }, "");

/**
 * A composer of this case's own: an open one is closed (as at quit) so that the shortcut makes a new one, whatever
 * ran before. `ready` fires its first paint.
 */
const newComposer = ({ ready }: { ready: boolean }): FakeWindow => {
    for (const window of composerWindows()) {
        window.destroyed = true;
        window.handlers.get("closed")?.({ preventDefault: () => {} }, "");
    }

    pressComposerShortcut();

    const created = composer();

    if (ready) {
        composerReady(created);
    }

    return created;
};

/** The composer's own sender: its window's webContents, on its own file URL. */
const composerSender = () => topFrameOf(composer(), composer().loaded[0]);

const guardOf = (window: FakeWindow, event: string) => window.webContents.handlers.get(event);
/** What the start-up made, before any case ran: a case that restarts the shell adds its own. */
const startup: { composerShortcut: boolean; trays: number; windows: FakeWindow[] } = { composerShortcut: false, trays: 0, windows: [] };
const takeSignIn = () => fake().ipc.get("neore:take-pending-sign-in")?.(siteSender());

/** The start-up takes over the signals of this process; the worker gets its own back. */
const signalListeners = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((signal) => [signal, process.listeners(signal)] as const);

afterAll(() => {
    for (const [signal, before] of signalListeners) {
        for (const listener of process.listeners(signal)) {
            if (!before.includes(listener)) {
                process.removeListener(signal, listener);
            }
        }
    }
});

beforeAll(async () => {
    fakeHandle.state = ((await import("electron")) as unknown as { fakeElectron: Fake }).fakeElectron;

    await import("./main.js");

    // The `ready` event runs the start-up (windows, tray, IPC) once.
    fake().appHandlers.get("ready")?.();
    Object.assign(startup, { composerShortcut: fake().shortcuts.has(COMPOSER_SHORTCUT), trays: fake().trays, windows: [...fake().windows] });
});

describe("main window", () => {
    it("loads the chat page of the site", () => {
        expect(mainWindow().loaded).toContain(`${SITE}/chat`);
    });

    it("shows the recovery page when the site cannot load or its renderer dies, and ignores a cancelled load", () => {
        const failed = guardOf(mainWindow(), "did-fail-load") as unknown as (event: unknown, code: number, text: string, url: string, isMainFrame: boolean) => void;
        const gone = guardOf(mainWindow(), "render-process-gone") as unknown as (event: unknown, details: { reason: string }) => void;
        const recoveryPages = () => mainWindow().loaded.filter((url) => url.startsWith("data:text/html"));

        failed({}, -3, "ERR_ABORTED", `${SITE}/chat`, true);
        failed({}, -105, "ERR_NAME_NOT_RESOLVED", `${SITE}/chat`, false);
        gone({}, { reason: "clean-exit" });
        expect(recoveryPages()).toHaveLength(0);

        failed({}, -105, "ERR_NAME_NOT_RESOLVED", `${SITE}/chat`, true);
        expect(recoveryPages()).toHaveLength(1);
        expect(decodeURIComponent(recoveryPages()[0] ?? "")).toContain("Neore could not start");

        gone({}, { reason: "crashed" });
        expect(recoveryPages()).toHaveLength(2);
        expect(decodeURIComponent(recoveryPages()[1] ?? "")).toContain("Neore stopped responding");
    });

    it("hands a popup to another origin to the system browser and opens no window", async () => {
        const windowCount = fake().windows.length;
        const openedCount = fake().opened.length;
        const result = mainWindow().webContents.windowOpen?.({ url: "https://example.org/x" });

        expect(result).toStrictEqual({ action: "deny" });
        await vi.waitFor(() => expect(fake().opened.slice(openedCount)).toStrictEqual(["https://example.org/x"]));
        expect(fake().windows).toHaveLength(windowCount);
    });

    it("opens a same-origin popup in its own window and leaves the main window on its page", () => {
        const result = mainWindow().webContents.windowOpen?.({ url: `${SITE}/chat/thread-1` });

        expect(result).toStrictEqual({ action: "deny" });
        expect(mainWindow().loaded).not.toContain(`${SITE}/chat/thread-1`);
        expect(fake().windows.at(-1)?.loaded).toContain(`${SITE}/chat/thread-1`);
    });

    it("opens the artifact preview on a page of its own, never in a site window", () => {
        const result = mainWindow().webContents.windowOpen?.({ url: `${SITE}/artifact-preview#abc` });

        expect(result).toStrictEqual({ action: "deny" });
        expect(fake().windows.at(-1)?.loaded).toContain(`${SITE}/artifact-preview#abc`);
        expect(mainWindow().loaded).not.toContain(`${SITE}/artifact-preview#abc`);
    });

    it("cancels Google sign-in inside the window, with or without a redirect", () => {
        for (const kind of ["will-navigate", "will-redirect"]) {
            let isPrevented = false;

            guardOf(mainWindow(), kind)?.(
                {
                    preventDefault: () => {
                        isPrevented = true;
                    },
                },
                "https://accounts.google.com/o/oauth2",
            );
            expect(isPrevented, kind).toBe(true);
        }
    });

    it("keeps same-site navigation in the window and sends other web links to the system browser", () => {
        const isNavigationPrevented = (url: string): boolean => {
            let isPrevented = false;

            guardOf(mainWindow(), "will-navigate")?.(
                {
                    preventDefault: () => {
                        isPrevented = true;
                    },
                },
                url,
            );

            return isPrevented;
        };

        expect(isNavigationPrevented(`${SITE}/chat/thread-2`)).toBe(false);
        expect(isNavigationPrevented("https://example.org/")).toBe(true);
        expect(isNavigationPrevented("file:///etc/passwd")).toBe(true);
        expect(fake().opened).toContain("https://example.org/");
        expect(fake().opened.every((url) => url.startsWith("http"))).toBe(true);
    });
});

describe("tray and Quick Composer", () => {
    it("creates the tray and registers the shortcut, but no composer window, at start-up", () => {
        expect(startup.trays).toBe(1);
        expect(startup.composerShortcut).toBe(true);
        expect(startup.windows).toHaveLength(1);
        expect(startup.windows.filter((window) => isComposer(window))).toHaveLength(0);
    });

    it("creates the composer on its own local page at the first shortcut press, and shows it once it is ready", () => {
        const created = newComposer({ ready: false });

        expect(composerWindows()).toStrictEqual([created]);
        expect(created.loaded).toStrictEqual([expect.stringMatching(SITE_HTML_PATTERN)]);
        // Shown at its first paint, when its script is there to focus the prompt.
        expect(created.shown).toBe(false);

        composerReady(created);
        expect(created.calls).toStrictEqual(["show"]);
    });

    it("reuses the same composer window on later presses, toggling it", () => {
        const created = newComposer({ ready: true });

        pressComposerShortcut();
        expect(created.shown).toBe(false);
        pressComposerShortcut();
        expect(created.shown).toBe(true);
        pressComposerShortcut();
        expect(composerWindows()).toStrictEqual([created]);
        expect(created.loaded).toHaveLength(1);
    });

    it("keeps a composer closed by a second press before its first paint closed", () => {
        const created = newComposer({ ready: false });

        pressComposerShortcut();
        expect(created.calls).toStrictEqual([]);

        composerReady(created);
        expect(created.calls).toStrictEqual([]);
        expect(created.shown).toBe(false);

        // Ready now: the next press opens it as usual.
        pressComposerShortcut();
        expect(created.shown).toBe(true);
    });

    it("shows a composer pressed open, closed and open again before its first paint once, at that paint", () => {
        const created = newComposer({ ready: false });

        pressComposerShortcut();
        pressComposerShortcut();
        expect(created.calls).toStrictEqual([]);

        composerReady(created);
        expect(created.calls).toStrictEqual(["show"]);
        expect(composerWindows()).toStrictEqual([created]);
    });

    describe("a composer whose first load fails", () => {
        const failures: [string, (window: FakeWindow) => void][] = [
            [
                "its page fails to load",
                (window) => (window.webContents.handlers.get("did-fail-load") as unknown as (...args: unknown[]) => void)({}, -6, "ERR_FILE_NOT_FOUND", window.loaded[0], true),
            ],
            ["its renderer dies", (window) => (window.webContents.handlers.get("render-process-gone") as unknown as (...args: unknown[]) => void)({}, { reason: "crashed" })],
        ];

        it.each(failures)("is thrown away when %s, and the next press makes a new one that opens at its paint", (_name, fail) => {
            const failed = newComposer({ ready: false });

            expect(probeSaysComposer()).toBe(true);
            fail(failed);
            expect(failed.destroyed).toBe(true);
            expect(composerWindows()).toStrictEqual([]);
            expect(probeSaysComposer()).toBe(false);

            pressComposerShortcut();
            expect(probeSaysComposer()).toBe(true);

            const fresh = composer();

            expect(fresh).not.toBe(failed);
            expect(fresh.loaded).toStrictEqual([expect.stringMatching(SITE_HTML_PATTERN)]);

            // A late paint from the thrown-away window shows nothing and leaves the new one loading.
            composerReady(failed);
            expect(failed.calls).toStrictEqual([]);
            expect(fresh.calls).toStrictEqual([]);

            composerReady(fresh);
            expect(fresh.calls).toStrictEqual(["show"]);
        });

        it("logs a rejected load once, with its error, and the next press makes a new one", async () => {
            const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

            try {
                fake().loadRejection = new Error("ERR_FILE_NOT_FOUND (-6) loading 'file:///quick-composer/index.html'");

                const failed = newComposer({ ready: false });

                fake().loadRejection = undefined;
                await vi.waitFor(() => expect(failed.destroyed).toBe(true));
                // Electron also fires `did-fail-load` for the same failure: still one line.
                (failed.webContents.handlers.get("did-fail-load") as unknown as (...args: unknown[]) => void)({}, -6, "ERR_FILE_NOT_FOUND", failed.loaded[0], true);

                const lines = stderr.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.includes("Quick Composer"));

                expect(lines).toStrictEqual([expect.stringContaining("ERR_FILE_NOT_FOUND (-6)")]);
                expect(probeSaysComposer()).toBe(false);

                pressComposerShortcut();
                expect(composer()).not.toBe(failed);
                expect(probeSaysComposer()).toBe(true);
            } finally {
                fake().loadRejection = undefined;
                stderr.mockRestore();
            }
        });

        it("ignores a failed subframe load", () => {
            const created = newComposer({ ready: false });

            (created.webContents.handlers.get("did-fail-load") as unknown as (...args: unknown[]) => void)({}, -6, "ERR_FILE_NOT_FOUND", "file:///x", false);
            expect(created.destroyed).toBe(false);
            composerReady(created);
            expect(created.calls).toStrictEqual(["show"]);
        });
    });

    it("hands a composed text to the main window once, and hides the composer", () => {
        newComposer({ ready: true });
        expect(composer().shown).toBe(true);

        const quickCompose = fake().ipc.get("neore:quick-compose");

        expect(quickCompose?.(composerSender(), "  draft a plan  ")).toBeUndefined();
        expect(composer().shown).toBe(false);
        expect(mainWindow().sent).toContain("neore:compose");
        expect(fake().ipc.get("neore:take-pending-compose")?.(siteSender())).toBe("draft a plan");
    });

    it("refuses quick-compose from the site, from another local page, and from an empty text", () => {
        const quickCompose = fake().ipc.get("neore:quick-compose");

        newComposer({ ready: true });

        const otherPage = topFrameOf(composer(), "file:///elsewhere/index.html");

        expect(() => quickCompose?.(siteSender(), "hi")).toThrow("untrusted");
        expect(() => quickCompose?.(otherPage, "hi")).toThrow("untrusted");
        expect(() => quickCompose?.(composerSender(), BLANK)).toThrow("nothing to send");
    });

    it("closes the composer for its own page, and refuses the site", () => {
        const close = fake().ipc.get("neore:close-quick-composer");

        expect(() => close?.(siteSender())).toThrow("untrusted");

        newComposer({ ready: true });
        expect(composer().shown).toBe(true);
        close?.(composerSender());
        expect(composer().shown).toBe(false);
    });

    it("keeps the composer's page out of the site's channels", () => {
        const notify = fake().ipc.get("neore:notify");

        newComposer({ ready: true });
        expect(() => notify?.(composerSender(), { title: "hi" })).toThrow("untrusted");
    });
});

describe("permissions", () => {
    it("grants notifications to the site only", () => {
        const decide = (permission: string, requestingUrl: string) => {
            let isAllowed: boolean | undefined;

            fake().permissionRequest?.(
                {},
                permission,
                (value) => {
                    isAllowed = value;
                },
                { requestingUrl },
            );

            return isAllowed;
        };

        expect(decide("notifications", `${SITE}/chat`)).toBe(true);
        expect(decide("notifications", "https://example.org/")).toBe(false);
        expect(decide("geolocation", `${SITE}/chat`)).toBe(false);
        expect(fake().permissionCheck?.({}, "media", SITE)).toBe(true);
        expect(fake().permissionCheck?.({}, "media", "https://example.org")).toBe(false);
    });
});

describe("the microphone", () => {
    const askForAudio = (webContents: unknown, requestingUrl: string) => {
        let isAllowed: boolean | undefined;

        fake().permissionRequest?.(webContents, "media", (value) => {
            isAllowed = value;
        }, { mediaTypes: ["audio"], requestingUrl });

        return isAllowed;
    };

    it.each([
        ["the dictation window's page", "file:///app/dist/dictation-window/dictation.html"],
        ["the Quick Composer", "file:///app/dist/quick-composer/index.html"],
        ["the device window", "file:///app/dist/device-window/device.html"],
        ["a foreign origin", "https://example.org/"],
    ])("is refused to %s in the default session", (_name, url) => {
        expect(askForAudio({ id: 99 }, url)).toBe(false);
        expect(fake().permissionCheck?.({ id: 99 }, "media", "file:///", { mediaType: "audio", requestingUrl: url })).toBe(false);
    });

    it("is still granted to the site", () => {
        expect(askForAudio({ id: 99 }, `${SITE}/chat`)).toBe(true);
    });

    it("starts no dictation window or shortcut while the switch in settings is off, which is the default", () => {
        expect(fake().shortcuts.has(DICTATION_SHORTCUT)).toBe(false);
        expect(fake().windows.every((win) => win.loaded.every((url) => !url.includes("dictation")))).toBe(true);
    });

    it("shows a locked recording in the tray, with its controls, until it is over", () => {
        const labels = () => fake().tray.menu?.map(({ label }) => label);
        const click = (name: string) => fake().tray.menu?.find(({ label }) => label === name)?.click?.();

        dictation.options?.onActivity("recording");
        expect(fake().tray.icon).toBe("icon-recording.png");
        click("Finish and insert");
        click("Cancel dictation");
        expect([dictation.finish.mock.calls.length, dictation.cancel.mock.calls.length]).toStrictEqual([1, 1]);

        dictation.options?.onActivity("transcribing");
        expect(fake().tray.icon).toBe("icon.png");
        expect(labels()).toContain("Cancel dictation");
        expect(labels()).not.toContain("Finish and insert");

        dictation.options?.onActivity(undefined);
        expect(labels()?.[0]).toBe("Open Neore");
    });

    it("takes a person for typing in Neore by their keys in the main window, not by its focus", () => {
        const win = mainWindow();
        const type = win.webContents.handlers.get("before-input-event") as unknown as (event: unknown, input: { key: string; type: string }) => void;
        const since = Date.now();
        const isTyping = () => dictation.options?.isTypingInNeore(since);
        const wasFocused = win.focused;

        win.focused = true;
        expect(isTyping()).toBe(false);

        type({}, { key: "Shift", type: "keyDown" });
        expect(isTyping()).toBe(false);

        type({}, { key: "a", type: "keyDown" });
        expect(isTyping()).toBe(true);

        // They went on to another app.
        win.focused = false;
        expect(isTyping()).toBe(false);
        win.focused = wasFocused;
    });

    it("names it in the quit question, which goes on the main window and not on the dictation's own", async () => {
        const win = mainWindow();
        const wasShown = win.shown;
        const own = { webContents: { getURL: () => "file:///dictation.html" } };
        const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
        const preventDefault = vi.fn();

        win.shown = true;
        dictation.options?.onActivity("recording");
        dictation.isRecording = true;
        dictation.window = own.webContents;
        fake().focusedWindow = own as unknown as FakeWindow;
        fake().questions.length = 0;
        Object.defineProperty(process, "platform", { value: "darwin" });

        try {
            // The app's own, registered before every other.
            fake().quitHandlers[0]?.({ defaultPrevented: false, preventDefault });
            await vi.waitFor(() => expect(fake().questions).toHaveLength(1));
        } finally {
            Object.defineProperty(process, "platform", platform);
            dictation.options?.onActivity(undefined);
            Object.assign(dictation, { isRecording: false, window: undefined });
            win.shown = wasShown;
            fake().focusedWindow = null;
        }

        expect(preventDefault).toHaveBeenCalledOnce();
        expect(fake().questions[0]?.detail).toContain("A dictation is not finished yet.");
        expect(fake().questions[0]?.on).toBe(win);
    });

    it("puts a dictation in the main window without bringing it forward when told not to", () => {
        mainWindow().calls.length = 0;
        dictation.options?.handOffDraft("words", false);

        expect(mainWindow().sent.at(-1)).toBe("neore:draft");
        expect(mainWindow().calls).toStrictEqual([]);
        expect(fake().ipc.get("neore:take-pending-draft")?.(siteSender())).toBe("words");
    });

    describe("the dictation settings channels", () => {
        const CHANNELS = ["get", "update", "download", "remove"].map((name) => `neore:dictation-settings:${name}`);

        it("exist, and answer neither the site nor any other window", async () => {
            const fetchSpy = vi.spyOn(globalThis, "fetch");
            const senders = [
                siteSender(),
                composerSender(),
                sender("file:///app/dist/dictation-settings-window/settings.html"),
                sender(`${SITE}/dictation-settings-window/settings.html`),
            ];

            const calls = CHANNELS.flatMap((channel) =>
                senders.map(async (caller) => {
                    expect(fake().ipc.has(channel)).toBe(true);

                    return fake().ipc.get(channel)?.(caller, { enabled: true, id: "small" });
                }),
            );

            await Promise.all(calls.map(async (call) => expect(call).rejects.toThrow("not the settings window")));

            expect(fetchSpy).not.toHaveBeenCalled();
            fetchSpy.mockRestore();
        });
    });
});

describe("IPC", () => {
    it("refuses notify from an untrusted sender", () => {
        const notify = fake().ipc.get("neore:notify");

        expect(() => notify?.(sender("https://example.org/"), { title: "hi" })).toThrow("untrusted");
    });

    it("refuses a notification without a title, and clamps the title", () => {
        const notify = fake().ipc.get("neore:notify");

        expect(() => notify?.(siteSender(), { title: BLANK })).toThrow("title");
        notify?.(siteSender(), { body: WORDS, title: TITLE_200 });
        // Window is focused in the fake, so nothing is shown.
        expect(fake().notifications).toHaveLength(0);
    });

    it("shows a notification when the window is not focused, clamped", () => {
        const notify = fake().ipc.get("neore:notify");

        mainWindow().focused = false;
        notify?.(siteSender(), { body: WORDS, title: TITLE_200 });
        mainWindow().focused = true;

        expect(fake().notifications.at(-1)).toStrictEqual({ body: "x".repeat(300), title: "t".repeat(120) });
    });

    it("shows the main window and hands the page the path a clicked notification named, once", () => {
        const notify = fake().ipc.get("neore:notify");
        const take = fake().ipc.get("neore:take-pending-navigate");
        const sentBefore = mainWindow().sent.length;

        mainWindow().focused = false;
        notify?.(siteSender(), { body: "Chat", dedupeKey: "click-1", path: "/chat/abc", title: "A question is waiting for you" });
        mainWindow().focused = true;

        fake().notificationHandlers.at(-1)?.get("click")?.();

        expect(take?.(sender("https://example.org/"))).toBeUndefined();
        expect(take?.(siteSender())).toBe("/chat/abc");
        expect(take?.(siteSender())).toBeUndefined();
        expect(mainWindow().sent.slice(sentBefore)).toContain("neore:navigate");
    });

    it("shows the window but sends the page nowhere when the clicked notification named no usable path", () => {
        const notify = fake().ipc.get("neore:notify");
        const sentBefore = mainWindow().sent.length;

        mainWindow().focused = false;
        notify?.(siteSender(), { path: "//evil.example", title: "Reply ready" });
        mainWindow().focused = true;

        fake().notificationHandlers.at(-1)?.get("click")?.();

        expect(fake().ipc.get("neore:take-pending-navigate")?.(siteSender())).toBeUndefined();
        expect(mainWindow().sent.slice(sentBefore)).not.toContain("neore:navigate");
    });

    it("alerts over a focused window only when the page marks the chat as not the one on screen, and refuses an untrusted sender", () => {
        const notify = fake().ipc.get("neore:notify");
        const before = fake().notifications.length;

        mainWindow().focused = true;
        notify?.(siteSender(), { dedupeKey: "focus-1", title: "waiting" });
        expect(fake().notifications).toHaveLength(before);

        notify?.(siteSender(), { alwaysShow: true, dedupeKey: "focus-1", title: "waiting" });
        notify?.(siteSender(), { alwaysShow: true, dedupeKey: "focus-1", title: "waiting" });
        expect(fake().notifications).toHaveLength(before + 1);

        expect(() => notify?.(sender("https://example.org/"), { alwaysShow: true, title: "waiting" })).toThrow("untrusted sender");
    });

    it("hands a deep-linked text to the page as a draft, once, and only to the site", () => {
        const sentBefore = mainWindow().sent.length;

        fake().appHandlers.get("second-instance")?.({}, ["neore", "neore://new?text=hello%20there"]);

        const take = fake().ipc.get("neore:take-pending-draft");

        expect(take?.(sender("https://example.org/"))).toBeUndefined();
        expect(take?.(siteSender())).toBe("hello there");
        expect(take?.(siteSender())).toBeUndefined();
        expect(mainWindow().sent.slice(sentBefore)).toStrictEqual(["neore:draft"]);
    });

    it("accepts a deep link whose scheme is written in capitals", () => {
        fake().appHandlers.get("second-instance")?.({}, ["NEORE://new?text=hello"]);

        expect(fake().ipc.get("neore:take-pending-draft")?.(siteSender())).toBe("hello");
    });

    it("refuses a same-origin subframe of the main window, and a call with no sender frame", () => {
        fake().appHandlers.get("second-instance")?.({}, ["neore://new?text=hello"]);

        const subframe = { ...siteSender(), senderFrame: { url: `${SITE}/chat` } };
        const noFrame = { ...siteSender(), senderFrame: null };

        expect(fake().ipc.get("neore:take-pending-draft")?.(subframe)).toBeUndefined();
        expect(fake().ipc.get("neore:take-pending-draft")?.(noFrame)).toBeUndefined();
        expect(() => fake().ipc.get("neore:notify")?.(subframe, { title: "hi" })).toThrow("untrusted");
        expect(() => fake().ipc.get("neore:notify")?.(noFrame, { title: "hi" })).toThrow("untrusted");
        expect(fake().ipc.get("neore:take-pending-draft")?.(siteSender())).toBe("hello");
    });

    it("refuses a hand-off to a thread window, which is a site page but not the main window", () => {
        fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-1");

        const threadWindow = fake().windows.at(-1);
        const threadSender = topFrameOf(threadWindow as FakeWindow, `${SITE}/chat/thread-1`);

        fake().appHandlers.get("second-instance")?.({}, ["neore://new?text=hello"]);

        expect(fake().ipc.get("neore:take-pending-draft")?.(threadSender)).toBeUndefined();
        expect(fake().ipc.get("neore:take-pending-draft")?.(siteSender())).toBe("hello");
    });

    describe.each([
        ["the page's question about other agents' MCP servers", "neore:device:mcp-import", "import request is invalid"],
        ["the page's question about the files of an open thread", "neore:device:host-files", "files request is invalid"],
    ])("%s (the real main-window check)", (_name, channel, invalid) => {
        // Passes the sender check, then fails the request's own check: a refusal here names the request, never the sender.
        const refusedBySender = (event: unknown): boolean => {
            try {
                fake().ipc.get(channel)?.(event, { not: "a request" });
            } catch (error) {
                return String(error).includes("untrusted sender");
            }

            return false;
        };

        it("is registered, and reachable from the main window's top frame only", async () => {
            expect(fake().ipc.has(channel)).toBe(true);

            const handler = fake().ipc.get(channel);

            await expect(handler?.(siteSender(), { not: "a request" })).rejects.toThrow(invalid);
        });

        it("refuses a same-origin iframe of the main window and a call with no sender frame", () => {
            const subframe = { ...siteSender(), senderFrame: { url: `${SITE}/chat` } };
            const noFrame = { ...siteSender(), senderFrame: null };

            expect(refusedBySender(subframe)).toBe(true);
            expect(refusedBySender(noFrame)).toBe(true);
        });

        it("refuses a thread window, the artifact preview, another origin and a local page", () => {
            fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-1");

            const threadWindow = fake().windows.at(-1);

            expect(refusedBySender(topFrameOf(threadWindow as FakeWindow, `${SITE}/chat/thread-1`))).toBe(true);
            const preview = topFrameOf(mainWindow(), `${SITE}/artifact-preview`);

            expect(refusedBySender(preview)).toBe(true);
            expect(refusedBySender(sender("https://example.org/"))).toBe(true);
            expect(refusedBySender(sender("file:///app/dist/device-window/device.html"))).toBe(true);
        });
    });

    it("brings an open thread's window forward instead of opening a copy", () => {
        const openThread = fake().ipc.get("neore:open-thread-window");

        openThread?.(siteSender(), "thread-2");
        const opened = fake().windows.length;

        openThread?.(siteSender(), "thread-2");

        expect(fake().windows).toHaveLength(opened);
    });

    it("opens a page in its own window, refuses an untrusted sender or a bad id, and brings an open page forward", () => {
        const openPage = fake().ipc.get("neore:open-page-window");
        const untrusted = { ...siteSender(), senderFrame: null };

        expect(() => openPage?.(untrusted, "page-1")).toThrow("untrusted");
        expect(() => openPage?.(siteSender(), "../settings")).toThrow("invalid page id");

        const before = fake().windows.length;

        openPage?.(siteSender(), "page-1");
        expect(fake().windows).toHaveLength(before + 1);
        expect(topFrameOf(fake().windows.at(-1) as FakeWindow, `${SITE}/pages/page-1`)).toBeDefined();

        openPage?.(siteSender(), "page-1");
        expect(fake().windows).toHaveLength(before + 1);
    });

    it("refuses the folder opener and its target list from an untrusted sender, and answers nothing without the device core", async () => {
        const open = fake().ipc.get("neore:open-folder");
        const list = fake().ipc.get("neore:list-open-targets");
        const untrusted = { ...siteSender(), senderFrame: null };
        const request = { deviceId: "d1", folderId: "a1".repeat(8), target: "files" };

        await expect(open?.(untrusted, request)).rejects.toThrow("untrusted");
        await expect(list?.(untrusted, { deviceId: "d1" })).rejects.toThrow("untrusted");

        // The core does not load here, so the shell knows no folders: nothing opens and nothing is listed.
        expect(await open?.(siteSender(), request)).toStrictEqual({ ok: false, reason: "failed" });
        expect(await list?.(siteSender(), { deviceId: "d1" })).toStrictEqual([]);
    });

    it("brings forward a page window that navigated to the requested page, instead of opening a copy", () => {
        const openPage = fake().ipc.get("neore:open-page-window");

        openPage?.(siteSender(), "page-1");
        const win = fake().windows.at(-1) as FakeWindow;
        const before = fake().windows.length;

        win.webContents.loadURL(`${SITE}/pages/page-2`);
        openPage?.(siteSender(), "page-2");

        expect(fake().windows).toHaveLength(before);
    });
});

describe("look and application menu", () => {
    /** A committed main-frame navigation of `win` to `url`, as Electron reports it. */
    const navigate = (win: FakeWindow, url: string): void => {
        win.webContents.loadURL(url);
        guardOf(win, "did-navigate")?.({ preventDefault: () => {} }, url);
    };
    /** The page subscribed to menu commands (`onMenuCommand`), which the preload reports from its top frame. */
    const listening = (win: FakeWindow): unknown => fake().ipc.get("neore:menu-commands-ready")?.(topFrameOf(win, win.webContents.getURL()));
    const stoppedLoading = (win: FakeWindow): void => guardOf(win, "did-stop-loading")?.({ preventDefault: () => {} }, "");
    /** The page's last `onMenuCommand` subscriber left, reported from its top frame. */
    const stoppedListening = (win: FakeWindow): unknown => fake().ipc.get("neore:menu-commands-unready")?.(topFrameOf(win, win.webContents.getURL()));
    /** A main-frame navigation of `win` started, not committed yet: `did-start-navigation` as Electron 45 reports it. */
    const startNavigation = (win: FakeWindow, url: string, details: { isMainFrame?: boolean; isSameDocument?: boolean } = {}): void =>
        (guardOf(win, "did-start-navigation") as unknown as (details: object) => void)({
            frame: null,
            isMainFrame: details.isMainFrame ?? true,
            isSameDocument: details.isSameDocument ?? false,
            preventDefault: () => {},
            url,
        });
    /** The main window back on the site, its page listening: an earlier case left the recovery page in it. */
    const onSite = (): FakeWindow => {
        navigate(mainWindow(), `${SITE}/chat`);
        listening(mainWindow());

        return mainWindow();
    };
    /** Settings… sits in the app menu on macOS and in File elsewhere. */
    const menuItem = (label: string) =>
        fake()
            .applicationMenu
            ?.template
            .flatMap((entry) => entry.submenu ?? [])
            .find((item) => item.label === label);
    const menuPayloads = () => fake().payloads.filter((sent) => sent.channel === "neore:menu-command");

    it("creates the site windows hidden, on the dark background or clear for the macOS material, and shows one at its first paint", () => {
        const backgroundColor = process.platform === "darwin" ? "#00000000" : "#0e0f11";

        fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-ready");

        const win = fake().windows.at(-1) as FakeWindow;

        expect(mainWindow().options).toMatchObject({ backgroundColor, show: false });
        expect(win.options).toMatchObject({ backgroundColor, show: false });
        expect(win.shown).toBe(false);
        (win.handlers.get("ready-to-show") as unknown as () => void)();
        expect(win.shown).toBe(true);
    });

    describe("a window whose load fails", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        /** A thread window, opened and not painted yet, and its two load events. */
        const openFailing = (thread: string) => {
            fake().ipc.get("neore:open-thread-window")?.(siteSender(), thread);

            const win = fake().windows.at(-1) as FakeWindow;
            const failed = guardOf(win, "did-fail-load") as unknown as (event: unknown, code: number, text: string, url: string, isMainFrame: boolean) => void;

            return {
                fail: () => failed({}, -105, "ERR_NAME_NOT_RESOLVED", `${SITE}/chat/${thread}`, true),
                finished: () => guardOf(win, "did-finish-load")?.({ preventDefault: () => {} }, ""),
                win,
            };
        };

        it("is shown once the recovery page is drawn, not empty before it, not even at the show fallback", () => {
            vi.useFakeTimers();

            const { fail, finished, win } = openFailing("thread-paint");

            vi.advanceTimersByTime(SHOW_FALLBACK_MS - 1000);
            fail();
            expect(win.loaded.at(-1)).toMatch(RECOVERY_PAGE_PATTERN);
            expect(win.shown).toBe(false);
            vi.advanceTimersByTime(1000);
            expect(win.shown).toBe(false);

            finished();
            expect(win.calls).toStrictEqual(["show"]);
            vi.advanceTimersByTime(SHOW_FALLBACK_MS);
            expect(win.calls).toStrictEqual(["show"]);
        });

        it("is shown SHOW_FALLBACK_MS after the failure when the recovery page never finishes loading", () => {
            vi.useFakeTimers();

            const { fail, win } = openFailing("thread-recovery-hung");

            fail();
            vi.advanceTimersByTime(SHOW_FALLBACK_MS - 1);
            expect(win.shown).toBe(false);
            vi.advanceTimersByTime(1);
            expect(win.calls).toStrictEqual(["show"]);
        });

        it("is shown by the latest recovery load only, not by the fallback of an earlier failure", () => {
            vi.useFakeTimers();

            const { fail, finished, win } = openFailing("thread-twice");

            fail();
            vi.advanceTimersByTime(1000);
            fail();
            // The first failure's fallback would end here: the second recovery page is still loading.
            vi.advanceTimersByTime(SHOW_FALLBACK_MS - 1000);
            expect(win.shown).toBe(false);

            finished();
            expect(win.calls).toStrictEqual(["show"]);
            vi.advanceTimersByTime(SHOW_FALLBACK_MS);
            expect(win.calls).toStrictEqual(["show"]);
        });

        it("is shown by the latest failure's own fallback when its recovery page never finishes", () => {
            vi.useFakeTimers();

            const { fail, win } = openFailing("thread-twice-hung");

            fail();
            vi.advanceTimersByTime(1000);
            fail();
            vi.advanceTimersByTime(SHOW_FALLBACK_MS - 1);
            expect(win.shown).toBe(false);
            vi.advanceTimersByTime(1);
            expect(win.calls).toStrictEqual(["show"]);
        });

        it("leaves a window already shown as it is", () => {
            vi.useFakeTimers();

            const { fail, finished, win } = openFailing("thread-shown");

            (win.handlers.get("ready-to-show") as unknown as () => void)();
            fail();
            finished();
            vi.advanceTimersByTime(SHOW_FALLBACK_MS);
            expect(win.calls).toStrictEqual(["show"]);
            expect(win.loaded.at(-1)).toMatch(RECOVERY_PAGE_PATTERN);
        });
    });

    it("answers the accent colour as #rrggbb to the site only", () => {
        const get = fake().ipc.get("neore:get-system-accent-color");

        expect(get?.(siteSender())).toBe("#0a84ff");
        expect(() => get?.(sender("https://example.org/"))).toThrow("untrusted");
    });

    it("installs an application menu whose New Chat and Settings reach the site window in front", () => {
        const win = onSite();

        fake().payloads.length = 0;
        fake().focusedWindow = win;
        menuItem("New Chat")?.click?.();
        fake().focusedWindow = newComposer({ ready: true });
        menuItem("Settings…")?.click?.();
        fake().focusedWindow = null;

        expect(fake().payloads).toStrictEqual([
            { channel: "neore:menu-command", payload: "new-chat", window: win.id },
            { channel: "neore:menu-command", payload: "settings", window: win.id },
        ]);
    });

    it("sends a menu command to the main window when the focused thread window shows the recovery page", () => {
        const main = onSite();

        fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-recovery");

        const thread = fake().windows.at(-1) as FakeWindow;

        navigate(thread, `${SITE}/chat/thread-recovery`);
        listening(thread);
        navigate(thread, "data:text/html,recovery");
        fake().payloads.length = 0;
        fake().focusedWindow = thread;
        menuItem("New Chat")?.click?.();
        fake().focusedWindow = null;

        expect(fake().payloads).toStrictEqual([{ channel: "neore:menu-command", payload: "new-chat", window: main.id }]);
    });

    it("holds menu commands until the page listens, then sends each once", () => {
        const win = mainWindow();

        navigate(win, `${SITE}/chat`);
        fake().payloads.length = 0;
        menuItem("New Chat")?.click?.();
        menuItem("New Chat")?.click?.();
        menuItem("Settings…")?.click?.();
        expect(menuPayloads()).toStrictEqual([]);

        listening(win);
        expect(menuPayloads()).toStrictEqual([
            { channel: "neore:menu-command", payload: "new-chat", window: win.id },
            { channel: "neore:menu-command", payload: "settings", window: win.id },
        ]);
    });

    it("takes the readiness only from the top frame of a site window", () => {
        const win = mainWindow();
        const ready = fake().ipc.get("neore:menu-commands-ready");

        navigate(win, `${SITE}/chat`);
        fake().payloads.length = 0;
        menuItem("New Chat")?.click?.();
        ready?.({ sender: win.webContents, senderFrame: { url: `${SITE}/chat` } });
        ready?.(topFrameOf(win, "https://example.org/"));
        ready?.(composerSender());
        expect(menuPayloads()).toStrictEqual([]);

        listening(win);
        expect(menuPayloads()).toStrictEqual([{ channel: "neore:menu-command", payload: "new-chat", window: win.id }]);
    });

    it("drops held commands when the window turns to the recovery page", () => {
        const win = mainWindow();

        navigate(win, `${SITE}/chat`);
        fake().payloads.length = 0;
        menuItem("New Chat")?.click?.();
        navigate(win, "data:text/html,recovery");
        navigate(win, `${SITE}/chat`);
        listening(win);

        expect(menuPayloads()).toStrictEqual([]);
    });

    it("holds a command chosen between a navigation's start and its commit for the new page, whatever the old page says", () => {
        const win = onSite();

        fake().payloads.length = 0;
        startNavigation(win, `${SITE}/chat/thread-2`);
        menuItem("New Chat")?.click?.();
        // The departing document still answers to the window's top frame until the commit.
        listening(win);
        expect(menuPayloads()).toStrictEqual([]);

        navigate(win, `${SITE}/chat/thread-2`);
        expect(menuPayloads()).toStrictEqual([]);

        listening(win);
        expect(menuPayloads()).toStrictEqual([{ channel: "neore:menu-command", payload: "new-chat", window: win.id }]);
    });

    it("keeps sending to the page through a subframe's or an in-page navigation, and through one that never commits", () => {
        const win = onSite();
        const abandoned = guardOf(win, "did-fail-provisional-load") as unknown as (event: unknown, code: number, text: string, url: string, isMainFrame: boolean) => void;

        fake().payloads.length = 0;
        startNavigation(win, `${SITE}/embed`, { isMainFrame: false });
        startNavigation(win, `${SITE}/chat/thread-3`, { isSameDocument: true });
        menuItem("New Chat")?.click?.();
        expect(menuPayloads()).toHaveLength(1);

        startNavigation(win, `${SITE}/download.zip`);
        menuItem("Settings…")?.click?.();
        expect(menuPayloads()).toHaveLength(1);

        abandoned({}, -3, "ERR_ABORTED", `${SITE}/download.zip`, true);
        expect(menuPayloads()).toStrictEqual([
            { channel: "neore:menu-command", payload: "new-chat", window: win.id },
            { channel: "neore:menu-command", payload: "settings", window: win.id },
        ]);
    });

    describe("right-click menu", () => {
        beforeEach(() => {
            fake().popped.length = 0;
            fake().opened.length = 0;
            fake().copied.length = 0;
        });

        const rightClick = (win: FakeWindow, over: object, frameUrl: string | null = `${SITE}/chat`) =>
            (guardOf(win, "context-menu") as unknown as (event: object, params: object) => void)(
                { preventDefault: () => {} },
                {
                    dictionarySuggestions: [],
                    editFlags: { canCopy: true, canCut: true, canDelete: true, canEditRichly: true, canPaste: true, canRedo: false, canSelectAll: true, canUndo: true },
                    frame: frameUrl === null ? null : { url: frameUrl },
                    frameURL: "",
                    isEditable: false,
                    linkURL: "",
                    misspelledWord: "",
                    selectionText: "",
                    ...over,
                },
            );

        it("pops a menu up on the site: a link opens in the system browser and its address is copied", () => {
            const win = onSite();

            rightClick(win, { linkURL: "https://example.org/x" });
            expect(fake().popped).toHaveLength(1);

            const [menu] = fake().popped;

            menu.find((item) => item.label === "Copy Link Address")?.click?.();
            menu.find((item) => item.label === "Open Link in Browser")?.click?.();
            expect(fake().copied).toStrictEqual(["https://example.org/x"]);
            expect(fake().opened).toStrictEqual(["https://example.org/x"]);
        });

        it("hands a mailto: link to the system's mail app, and a page cannot reach that path", () => {
            const win = onSite();

            rightClick(win, { linkURL: "mailto:a@example.org?subject=Hi" });

            const [menu] = fake().popped;

            menu.find((item) => item.label === "Copy Email Address")?.click?.();
            menu.find((item) => item.label === "Open in Mail App")?.click?.();
            expect(fake().copied).toStrictEqual(["a@example.org"]);
            expect(fake().opened).toStrictEqual(["mailto:a@example.org?subject=Hi"]);

            // A navigation the page starts to a mailto: link is still not handed on: the web-link policy is unchanged.
            fake().opened.length = 0;
            guardOf(win, "will-navigate")?.({ preventDefault: () => {} }, "mailto:a@example.org");
            expect(fake().opened).toStrictEqual([]);
        });

        it.each([
            ["a sandboxed preview of the site", `${SITE}/artifact-preview#abc`, ""],
            ["a srcdoc frame", "about:srcdoc", ""],
            ["a frame with no URL", "", ""],
            ["a frame that is gone, with no URL either", null, ""],
            ["a frame of another origin", "https://example.org/embed", ""],
        ])("lets a link in %s be copied but never opens it", (_name, frameUrl, frameURL) => {
            const win = onSite();

            for (const linkURL of ["https://example.org/x", "mailto:a@example.org"]) {
                fake().popped.length = 0;
                rightClick(win, { frameURL, linkURL }, frameUrl);

                const [menu] = fake().popped;

                expect(menu.map((item) => item.label)).toStrictEqual([linkURL.startsWith("mailto") ? "Copy Email Address" : "Copy Link Address"]);
            }
        });

        it("falls back to the frame's URL when the frame object is gone", () => {
            const win = onSite();

            rightClick(win, { frameURL: `${SITE}/chat`, linkURL: "https://example.org/x" }, null);
            expect(fake().popped[0].map((item) => item.label)).toStrictEqual(["Open Link in Browser", "Copy Link Address"]);
        });

        it("pops nothing up when there is nothing to act on, and nothing on a local page", () => {
            const win = onSite();

            rightClick(win, {});
            expect(fake().popped).toStrictEqual([]);

            navigate(win, "file:///recovery.html");
            rightClick(win, { isEditable: true });
            expect(fake().popped).toStrictEqual([]);
        });
    });

    it("sends the commands held during a link click the shell cancelled to the page that stayed, once", () => {
        const win = onSite();
        const abandoned = guardOf(win, "did-fail-provisional-load") as unknown as (event: unknown, code: number, text: string, url: string, isMainFrame: boolean) => void;

        fake().payloads.length = 0;
        startNavigation(win, "https://example.org/");
        menuItem("New Chat")?.click?.();
        expect(menuPayloads()).toStrictEqual([]);

        guardOf(win, "will-navigate")?.({ preventDefault: () => {} }, "https://example.org/");
        expect(menuPayloads()).toStrictEqual([{ channel: "neore:menu-command", payload: "new-chat", window: win.id }]);

        // Its own failure, when Electron reports it, changes nothing.
        abandoned({}, -3, "ERR_ABORTED", "https://example.org/", true);
        stoppedLoading(win);
        menuItem("Settings…")?.click?.();
        expect(menuPayloads()).toStrictEqual([
            { channel: "neore:menu-command", payload: "new-chat", window: win.id },
            { channel: "neore:menu-command", payload: "settings", window: win.id },
        ]);
    });

    it("sends the commands held during a navigation that stopped loading without a commit to the page that stayed", () => {
        const win = onSite();

        fake().payloads.length = 0;
        startNavigation(win, `${SITE}/export.csv`);
        menuItem("Settings…")?.click?.();
        expect(menuPayloads()).toStrictEqual([]);

        stoppedLoading(win);
        menuItem("New Chat")?.click?.();
        expect(menuPayloads()).toStrictEqual([
            { channel: "neore:menu-command", payload: "settings", window: win.id },
            { channel: "neore:menu-command", payload: "new-chat", window: win.id },
        ]);
    });

    it("holds commands once the page stops listening, until it listens again, and only on its own word", () => {
        const win = onSite();
        const unready = fake().ipc.get("neore:menu-commands-unready");

        unready?.(topFrameOf(win, "https://example.org/"));
        unready?.(composerSender());
        fake().payloads.length = 0;
        menuItem("Settings…")?.click?.();
        expect(menuPayloads()).toHaveLength(1);

        stoppedListening(win);
        menuItem("New Chat")?.click?.();
        expect(menuPayloads()).toHaveLength(1);

        listening(win);
        expect(menuPayloads()).toStrictEqual([
            { channel: "neore:menu-command", payload: "settings", window: win.id },
            { channel: "neore:menu-command", payload: "new-chat", window: win.id },
        ]);
    });

    describe("a page that never listens", () => {
        afterEach(() => {
            vi.useRealTimers();
            onSite();
        });

        it("gets New Chat in a new window once its grace period ends, never over its own page, and Settings is dropped", () => {
            vi.useFakeTimers();

            const win = mainWindow();
            const windowCount = fake().windows.length;

            navigate(win, `${SITE}/chat/thread-1`);
            stoppedLoading(win);
            fake().payloads.length = 0;
            menuItem("New Chat")?.click?.();

            vi.advanceTimersByTime(MENU_READY_GRACE_MS - 1);
            expect(fake().windows).toHaveLength(windowCount);
            vi.advanceTimersByTime(1);
            // A reply may still be streaming on thread-1: that page is left alone.
            expect(win.loaded.at(-1)).toBe(`${SITE}/chat/thread-1`);
            expect(fake().windows).toHaveLength(windowCount + 1);
            expect(fake().windows.at(-1)?.loaded.at(-1)).toBe(`${SITE}/chat`);

            vi.advanceTimersByTime(MENU_READY_GRACE_MS);
            menuItem("Settings…")?.click?.();

            expect(win.loaded.at(-1)).toBe(`${SITE}/chat/thread-1`);
            expect(menuPayloads()).toStrictEqual([]);
        });

        it("gets New Chat in a fresh window even when the page is at the new-chat path with a linked draft", () => {
            vi.useFakeTimers();

            const win = mainWindow();
            const windowCount = fake().windows.length;

            navigate(win, `${SITE}/chat?prompt=draft`);
            stoppedLoading(win);
            vi.advanceTimersByTime(MENU_READY_GRACE_MS);
            menuItem("New Chat")?.click?.();

            expect(fake().windows).toHaveLength(windowCount + 1);
            expect(fake().windows.at(-1)?.loaded.at(-1)).toBe(`${SITE}/chat`);
            expect(win.loaded.at(-1)).toBe(`${SITE}/chat?prompt=draft`);
        });

        it("falls back once the grace period ends for a loaded page that stopped listening", () => {
            vi.useFakeTimers();

            const win = mainWindow();
            const windowCount = fake().windows.length;

            navigate(win, `${SITE}/chat/thread-1`);
            stoppedLoading(win);
            listening(win);
            stoppedListening(win);
            menuItem("New Chat")?.click?.();
            vi.advanceTimersByTime(MENU_READY_GRACE_MS - 1);
            expect(fake().windows).toHaveLength(windowCount);

            vi.advanceTimersByTime(1);
            expect(fake().windows).toHaveLength(windowCount + 1);
            expect(win.loaded.at(-1)).toBe(`${SITE}/chat/thread-1`);
        });

        it("gets the command itself when it starts listening within the grace period", () => {
            vi.useFakeTimers();

            const win = mainWindow();

            navigate(win, `${SITE}/chat/thread-1`);
            stoppedLoading(win);
            fake().payloads.length = 0;
            menuItem("New Chat")?.click?.();
            vi.advanceTimersByTime(MENU_READY_GRACE_MS - 1);
            listening(win);
            vi.advanceTimersByTime(MENU_READY_GRACE_MS);

            expect(win.loaded.at(-1)).toBe(`${SITE}/chat/thread-1`);
            expect(menuPayloads()).toStrictEqual([{ channel: "neore:menu-command", payload: "new-chat", window: win.id }]);
        });
    });

    it("sends neither a menu command nor the accent colour to a main window showing the recovery page", () => {
        navigate(mainWindow(), "data:text/html,recovery");
        fake().payloads.length = 0;
        fake().focusedWindow = mainWindow();
        menuItem("Settings…")?.click?.();
        fake().focusedWindow = null;
        fake().accentChangedListeners.forEach((listener) => listener());

        expect(fake().payloads.filter((sent) => sent.window === mainWindow().id)).toStrictEqual([]);
        onSite();
    });

    describe("when the computer wakes", () => {
        const wakePayloads = () => fake().payloads.filter((sent) => sent.channel === "neore:wake");
        /** The latest start's listener: earlier cases of this file started the main process before it, on the same fake. */
        const resume = (): void => {
            fake().powerListeners.findLast(({ event }) => event === "resume")?.listener();
        };

        it("tells every window that shows the site, with no payload, and no window that shows anything else", () => {
            onSite();
            fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-wake");

            const thread = fake().windows.at(-1) as FakeWindow;

            navigate(thread, `${SITE}/chat/thread-wake`);
            fake().payloads.length = 0;
            resume();

            expect(wakePayloads().filter((sent) => sent.window === mainWindow().id)).toStrictEqual([{ channel: "neore:wake", payload: undefined, window: mainWindow().id }]);
            expect(wakePayloads().filter((sent) => sent.window === thread.id)).toStrictEqual([{ channel: "neore:wake", payload: undefined, window: thread.id }]);

            navigate(thread, "data:text/html,recovery");
            fake().payloads.length = 0;
            resume();

            expect(wakePayloads().filter((sent) => sent.window === thread.id)).toStrictEqual([]);
        });

        it("tells a window that is hidden or minimised too, so a page nobody looks at is current when it is shown", () => {
            onSite();
            mainWindow().shown = false;
            fake().payloads.length = 0;
            resume();

            expect(wakePayloads().filter((sent) => sent.window === mainWindow().id)).toHaveLength(1);
        });

        it("advertises the event, so the page knows this shell sends it", () => {
            expect(capabilitiesOf(mainWindow())).toContain("wake");
        });
    });

    it("loads a new chat over the recovery page of the main window, and drops Settings", () => {
        const win = mainWindow();
        const windowCount = fake().windows.length;

        navigate(win, "data:text/html,recovery");
        fake().payloads.length = 0;
        menuItem("Settings…")?.click?.();
        expect(win.loaded.at(-1)).toBe("data:text/html,recovery");

        menuItem("New Chat")?.click?.();
        expect(win.loaded.at(-1)).toBe(`${SITE}/chat`);
        expect(fake().windows).toHaveLength(windowCount);
        expect(menuPayloads()).toStrictEqual([]);
        onSite();
    });

    describe("the show fallback", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it("shows a window that never paints after SHOW_FALLBACK_MS, and not again at a late first paint", () => {
            vi.useFakeTimers();
            fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-hung");

            const win = fake().windows.at(-1) as FakeWindow;

            vi.advanceTimersByTime(SHOW_FALLBACK_MS - 1);
            expect(win.shown).toBe(false);
            vi.advanceTimersByTime(1);
            expect(win.calls).toStrictEqual(["show"]);

            (win.handlers.get("ready-to-show") as unknown as () => void)();
            expect(win.calls).toStrictEqual(["show"]);
        });
    });

    it("reveals a thread window asked for again before its first paint once, through its reveal", () => {
        const openThread = fake().ipc.get("neore:open-thread-window");

        openThread?.(siteSender(), "thread-early");

        const win = fake().windows.at(-1) as FakeWindow;

        expect(win.shown).toBe(false);
        openThread?.(siteSender(), "thread-early");
        expect(win.calls).toStrictEqual(["show"]);

        (win.handlers.get("ready-to-show") as unknown as () => void)();
        expect(win.calls).toStrictEqual(["show"]);
    });

    it("opens the docs in the system browser from Help", () => {
        fake()
            .applicationMenu
            ?.template
            .find((entry) => entry.role === "help")
            ?.submenu?.[0]
            ?.click?.();

        expect(fake().opened.at(-1)).toBe(`${SITE}/docs`);
    });
});

describe("browser sign-in", () => {
    /** Starts the flow the way the window does: Google's page is requested and cancelled. */
    const startFlow = (): URL => {
        const before = fake().opened.length;

        guardOf(mainWindow(), "will-navigate")?.(
            {
                preventDefault: () => {},
            },
            "https://accounts.google.com/o/oauth2",
        );
        expect(fake().opened).toHaveLength(before + 1);

        return new URL(fake().opened.at(-1) ?? "");
    };

    it("opens the grant page in the system browser with a PKCE challenge", () => {
        const url = startFlow();

        expect(url.origin).toBe(SITE);
        expect(url.pathname).toBe("/auth/extension");
        expect(url.searchParams.get("client")).toBe("native");
        expect(url.searchParams.get("redirect_uri")).toBe("neore://auth/callback");
        expect(url.searchParams.get("code_challenge")).toMatch(SAFE_TOKEN_PATTERN);
    });

    it("hands the code and verifier to the site, once, when the callback matches the flow", () => {
        const url = startFlow();
        const state = url.searchParams.get("state") ?? "";
        const code = "c".repeat(43);

        fake().appHandlers.get("second-instance")?.({}, [`neore://auth/callback?code=${code}&state=${state}`]);

        const handoff = takeSignIn() as { code: string; codeVerifier: string; redirectUri: string };

        expect(handoff.code).toBe(code);
        expect(handoff.redirectUri).toBe("neore://auth/callback");
        // The verifier must be the one whose challenge the browser was given.
        expect(createHash("sha256").update(handoff.codeVerifier).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
        expect(mainWindow().sent).toContain("neore:sign-in");
        expect(takeSignIn()).toBeUndefined();
    });

    it("refuses a callback with a foreign state without ending the flow, so the real callback still completes it", () => {
        const url = startFlow();
        const state = url.searchParams.get("state") ?? "";
        const code = "c".repeat(43);

        fake().appHandlers.get("second-instance")?.({}, [`neore://auth/callback?code=${code}&state=${"x".repeat(22)}`]);
        expect(takeSignIn()).toBeUndefined();

        // The real state still completes the flow, once.
        fake().appHandlers.get("second-instance")?.({}, [`neore://auth/callback?code=${code}&state=${state}`]);
        expect(takeSignIn()).toMatchObject({ code });
        expect(takeSignIn()).toBeUndefined();
    });
});

/**
 * Starts the app again with the tray unable to be created, as `platform`, and returns the notice titles that start raised.
 * Re-importing `main.js` gives a fresh start; the electron mock is the same object, so its handlers are the new ones.
 */
const startWithoutTray = async (platform: NodeJS.Platform, notificationsFail = false): Promise<string[]> => {
    const before = fake().notifications.length;
    const original = Object.getOwnPropertyDescriptor(process, "platform");

    Object.defineProperty(process, "platform", { value: platform });
    fake().trayFails = true;
    fake().notificationFails = notificationsFail;

    try {
        vi.resetModules();
        await import("./main.js");
        fake().appHandlers.get("ready")?.();
    } finally {
        fake().trayFails = false;
        fake().notificationFails = false;

        if (original) {
            Object.defineProperty(process, "platform", original);
        }
    }

    return fake().notifications.slice(before).map((note) => note.title);
};

describe("tray failure", () => {
    it("tells the user on Linux that closing the window will quit Neore", async () => {
        expect(await startWithoutTray("linux")).toContain("Neore has no tray icon");
    });

    it("says nothing on macOS, where the window hides on close without a tray", async () => {
        expect(await startWithoutTray("darwin")).not.toContain("Neore has no tray icon");
    });

    it("still finishes starting when the notice itself cannot be shown", async () => {
        // The composer shortcut is registered after the tray, so a start that aborted at the tray leaves it unregistered.
        fake().shortcuts.delete(COMPOSER_SHORTCUT);

        await expect(startWithoutTray("linux", true)).resolves.toEqual([]);
        expect(fake().shortcuts.has(COMPOSER_SHORTCUT)).toBe(true);
    });
});

/** The `userData` folder of each restart: removed once every case has run, whether it passed or not. */
const temporaryDirectories: string[] = [];

afterAll(() => {
    for (const directory of [...temporaryDirectories, path.join(os.tmpdir(), `neore-desktop-test-${process.pid}`)]) {
        rmSync(directory, { force: true, recursive: true });
    }

    temporaryDirectories.length = 0;
});

/**
 * Starts the app again as `platform`, with `saved` as the window state on disk, and returns the new main window and the
 * state file. Like `startWithoutTray`, it re-imports `main.js`; the windows of the earlier start stay in the fake.
 */
const restart = async (
    platform: NodeJS.Platform,
    saved?: { maximized: boolean },
    appearance?: { dark: boolean },
): Promise<{ file: string; userData: string; win: FakeWindow }> => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    const userData = mkdtempSync(path.join(os.tmpdir(), "neore-desktop-test-"));

    temporaryDirectories.push(userData);
    const file = path.join(userData, WINDOW_STATE_FILE);
    const first = fake().windows.length;

    if (saved !== undefined) {
        writeFileSync(file, JSON.stringify({ bounds: { height: 700, width: 1000, x: 10, y: 10 }, maximized: saved.maximized }));
    }

    if (appearance !== undefined) {
        writeFileSync(path.join(userData, APPEARANCE_FILE), JSON.stringify(appearance));
    }

    fake().userData = userData;
    Object.defineProperty(process, "platform", { value: platform });

    try {
        vi.resetModules();
        await import("./main.js");
        fake().appHandlers.get("ready")?.();
    } finally {
        if (original) {
            Object.defineProperty(process, "platform", original);
        }
    }

    return { file, userData, win: fake().windows[first] as FakeWindow };
};

const readSaved = (file: string): { maximized: boolean } => JSON.parse(readFileSync(file, "utf8")) as { maximized: boolean };
const readyToShow = (win: FakeWindow): void => (win.handlers.get("ready-to-show") as unknown as () => void)();
const closeWindow = (win: FakeWindow): void => win.handlers.get("close")?.({ preventDefault: () => {} }, "");
const capabilitiesOf = (win: FakeWindow): string[] =>
    ((win.options.webPreferences as { additionalArguments: string[] }).additionalArguments.find((argument) => argument.startsWith(CAPABILITIES_ARG)) ?? "")
        .slice(CAPABILITIES_ARG.length)
        .split(",");

describe("main window reveal and saved state", () => {
    it("maximizes a window saved maximized at its reveal, not at creation, and before showing it", async () => {
        const { win } = await restart("linux", { maximized: true });

        expect(win.options).toMatchObject({ height: 700, show: false, width: 1000 });
        expect(win.calls).toStrictEqual([]);

        readyToShow(win);
        expect(win.calls).toStrictEqual(["maximize", "show"]);
    });

    it("does not maximize a window saved unmaximized", async () => {
        const { win } = await restart("linux", { maximized: false });

        readyToShow(win);
        expect(win.calls).toStrictEqual(["show"]);
    });

    it("keeps the saved maximized state when the window closes before its reveal", async () => {
        const { file, win } = await restart("linux", { maximized: true });

        closeWindow(win);
        expect(readSaved(file).maximized).toBe(true);

        // Once revealed, a close saves what the window is.
        fake().appHandlers.get("second-instance")?.({}, ["neore"]);
        win.maximized = false;
        closeWindow(win);
        expect(readSaved(file).maximized).toBe(false);
    });

    describe("closed before its first paint", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        it("stays hidden at its first paint and at the show fallback", async () => {
            vi.useFakeTimers();

            const { win } = await restart("linux", { maximized: true });

            closeWindow(win);
            readyToShow(win);
            vi.advanceTimersByTime(SHOW_FALLBACK_MS);

            expect(win.calls).toStrictEqual([]);
            expect(win.shown).toBe(false);
        });

        it("is revealed, maximized as saved, when it is brought forward", async () => {
            vi.useFakeTimers();

            const { win } = await restart("darwin", { maximized: true });

            closeWindow(win);
            vi.advanceTimersByTime(SHOW_FALLBACK_MS);
            fake().appHandlers.get("second-instance")?.({}, ["neore"]);
            expect(win.calls).toStrictEqual(["maximize", "show"]);

            readyToShow(win);
            expect(win.calls).toStrictEqual(["maximize", "show"]);
        });
    });

    describe("revealed while another window of ours has the focus", () => {
        afterEach(() => {
            fake().focusedWindow = null;
        });

        it("leaves the focus there, and maximizes as saved only when the user comes to the window", async () => {
            const { file, win } = await restart("win32", { maximized: true });

            // Another window of ours, as a dictation window would be: a lost focus ends a dictation.
            fake().focusedWindow = mainWindow();
            readyToShow(win);
            expect(win.calls).toStrictEqual(["showInactive"]);

            // A close before that still keeps the saved maximized state.
            closeWindow(win);
            expect(readSaved(file).maximized).toBe(true);

            win.handlers.get("focus")?.({ preventDefault: () => {} }, "");
            expect(win.calls).toStrictEqual(["showInactive", "maximize"]);
        });

        it("focuses a thread window the user opened from the focused main window", () => {
            fake().focusedWindow = mainWindow();
            fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-opened");

            const win = fake().windows.at(-1) as FakeWindow;

            readyToShow(win);
            expect(win.calls).toStrictEqual(["show"]);
        });

        it("focuses a same-origin popup and the artifact preview the user opened", () => {
            fake().focusedWindow = mainWindow();

            for (const url of [`${SITE}/settings`, `${SITE}/artifact-preview#focus`]) {
                mainWindow().webContents.windowOpen?.({ url });

                const win = fake().windows.at(-1) as FakeWindow;

                readyToShow(win);
                expect(win.calls).toStrictEqual(["show"]);
            }
        });

        it("focuses a thread window the user opened even when it is revealed by its recovery page", () => {
            vi.useFakeTimers();

            try {
                fake().focusedWindow = mainWindow();
                fake().ipc.get("neore:open-thread-window")?.(siteSender(), "thread-opened-failing");

                const win = fake().windows.at(-1) as FakeWindow;

                (guardOf(win, "did-fail-load") as unknown as (event: unknown, code: number, text: string, url: string, isMainFrame: boolean) => void)(
                    {},
                    -105,
                    "ERR_NAME_NOT_RESOLVED",
                    `${SITE}/chat/thread-opened-failing`,
                    true,
                );
                vi.advanceTimersByTime(SHOW_FALLBACK_MS);
                expect(win.calls).toStrictEqual(["show"]);
            } finally {
                vi.useRealTimers();
            }
        });

        it("still focuses a window brought forward", () => {
            fake().focusedWindow = mainWindow();

            const openThread = fake().ipc.get("neore:open-thread-window");

            openThread?.(siteSender(), "thread-forward");

            const win = fake().windows.at(-1) as FakeWindow;

            openThread?.(siteSender(), "thread-forward");
            expect(win.calls).toStrictEqual(["show"]);
        });
    });

    it("focuses a window revealed while no window of ours has the focus, as at a first launch", async () => {
        const { win } = await restart("win32", { maximized: true });

        readyToShow(win);
        expect(win.calls).toStrictEqual(["maximize", "show"]);
    });

    it("reveals a main window brought forward before its first paint once, maximized, with no second show later", async () => {
        const { win } = await restart("linux", { maximized: true });

        fake().appHandlers.get("second-instance")?.({}, ["neore"]);
        expect(win.calls).toStrictEqual(["maximize", "show"]);

        readyToShow(win);
        expect(win.calls).toStrictEqual(["maximize", "show"]);
    });

    it("draws no vibrancy off macOS", async () => {
        const { win } = await restart("linux");

        expect(win.options).not.toHaveProperty("vibrancy");
        expect(win.options).toMatchObject({ backgroundColor: "#0e0f11" });
        expect(capabilitiesOf(win)).not.toContain("vibrancy");
    });

    describe("the pre-paint fill on a light system", () => {
        afterEach(() => {
            fake().systemDark = true;
            fake().pageDark = true;
        });

        it("follows the theme the site last showed, not the system's", async () => {
            fake().systemDark = false;

            const { win } = await restart("linux", undefined, { dark: true });

            expect(win.options).toMatchObject({ backgroundColor: "#0e0f11" });
        });

        it("keeps the theme a loaded site page shows for the next window, and asks no other page", async () => {
            fake().systemDark = false;

            const { userData, win } = await restart("linux");
            const finished = (): void => guardOf(win, "did-finish-load")?.({ preventDefault: () => {} }, "");
            const appearanceFile = path.join(userData, APPEARANCE_FILE);

            expect(win.options).toMatchObject({ backgroundColor: "#f4f4f2" });

            win.webContents.loadURL("data:text/html,recovery");
            finished();
            // Whatever the page might have answered has been written by now.
            await new Promise((resolve) => {
                setImmediate(resolve);
            });
            expect(() => readFileSync(appearanceFile, "utf8")).toThrow("ENOENT");

            win.webContents.loadURL(`${SITE}/chat`);
            finished();
            await vi.waitFor(() => expect(JSON.parse(readFileSync(appearanceFile, "utf8"))).toStrictEqual({ dark: true }));

            fake().ipc.get("neore:open-thread-window")?.(topFrameOf(win, `${SITE}/chat`), "thread-theme");
            expect(fake().windows.at(-1)?.options).toMatchObject({ backgroundColor: "#0e0f11" });
        });

        it("follows a theme toggle without a reload, until the window leaves the site, loads another page or is destroyed", async () => {
            fake().systemDark = false;
            fake().pageDark = false;

            const { userData, win } = await restart("linux");
            const appearanceFile = path.join(userData, APPEARANCE_FILE);
            const saved = (): unknown => (JSON.parse(readFileSync(appearanceFile, "utf8")) as { dark: unknown }).dark;
            const watches = () => fake().themeWatches.filter((watch) => watch.window === win.id);
            const load = (url: string): void => {
                win.webContents.loadURL(url);
                guardOf(win, "did-navigate")?.({ preventDefault: () => {} }, url);
                guardOf(win, "did-finish-load")?.({ preventDefault: () => {} }, "");
            };
            /** Every answer the main process could act on has been acted on. */
            const settled = async (): Promise<void> =>
                new Promise((resolve) => {
                    setImmediate(resolve);
                });

            load(`${SITE}/chat`);
            await vi.waitFor(() => expect(watches()).toHaveLength(1));
            expect(saved()).toBe(false);

            // Each toggle is kept, and the page is watched again.
            watches()[0]?.resolve(true);
            await vi.waitFor(() => expect(watches()).toHaveLength(2));
            expect(saved()).toBe(true);
            watches()[1]?.resolve(false);
            await vi.waitFor(() => expect(watches()).toHaveLength(3));
            expect(saved()).toBe(false);

            // Another site document: the earlier one's late answer is neither kept nor watched again.
            load(`${SITE}/chat/other`);
            await vi.waitFor(() => expect(watches()).toHaveLength(4));
            watches()[2]?.resolve(true);
            await settled();
            expect(watches()).toHaveLength(4);
            expect(saved()).toBe(false);

            // Off the site (the recovery page): nothing is asked of it, and the pending watch ends with the document.
            load("data:text/html,recovery");
            watches()[3]?.resolve(true);
            await settled();
            expect(watches()).toHaveLength(4);
            expect(saved()).toBe(false);

            // A rejected watch (a navigation, a closing window) ends there, and a destroyed window's late answer starts nothing.
            load(`${SITE}/chat`);
            await vi.waitFor(() => expect(watches()).toHaveLength(5));
            watches()[4]?.reject(new Error("Script failed to execute"));
            await settled();
            expect(watches()).toHaveLength(5);
            load(`${SITE}/chat`);
            await vi.waitFor(() => expect(watches()).toHaveLength(6));
            win.destroyed = true;
            watches()[5]?.resolve(true);
            await settled();
            expect(watches()).toHaveLength(6);
            expect(saved()).toBe(false);
        });
    });

    it("advertises the thread and page windows its handlers open, so the site offers the buttons", async () => {
        const { win } = await restart("linux");

        expect(capabilitiesOf(win)).toStrictEqual(expect.arrayContaining(["thread-windows", "page-windows"]));
    });

    // The real `registerDeviceIpc` loads the native core when the addon is built (CI) and not when it is not (a bare checkout), so a test
    // that depends on the core being there or not must stand in for it, or it passes on one machine and fails on the other.
    const withCore = async (loaded: boolean): Promise<FakeWindow> => {
        vi.doMock("./device/index.js", () => {
            return {
                registerDeviceIpc: (options: { onFolders?: (folders: { consents: () => never[]; ownDeviceId: () => null }) => void }): boolean => {
                    if (loaded) {
                        options.onFolders?.({ consents: () => [], ownDeviceId: () => null });
                    }

                    return loaded;
                },
            };
        });

        try {
            const { win } = await restart("linux");

            return win;
        } finally {
            vi.doUnmock("./device/index.js");
        }
    };

    it("does not advertise open-folder without the device core, since the consents it reads come from the core", async () => {
        expect(capabilitiesOf(await withCore(false))).not.toContain("open-folder");
    });

    it("advertises open-folder once the device core has loaded and reported the computer's folders", async () => {
        expect(capabilitiesOf(await withCore(true))).toContain("open-folder");
    });

    it("on macOS draws the sidebar material through a transparent window and advertises it", async () => {
        const { win } = await restart("darwin");

        expect(win.options).toMatchObject({ backgroundColor: "#00000000", vibrancy: "sidebar", visualEffectState: "followWindow" });
        expect(capabilitiesOf(win)).toContain("vibrancy");
    });

    it("off macOS follows the accent through accent-color-changed, not the theme, and sends it to the site windows", async () => {
        const listenersBefore = fake().accentChangedListeners.length;
        const notificationsBefore = fake().macNotifications.length;
        const themeListenersBefore = fake().themeListeners.length;
        const { win } = await restart("linux");
        const added = fake().accentChangedListeners.slice(listenersBefore);

        expect(added).toHaveLength(1);
        expect(fake().macNotifications).toHaveLength(notificationsBefore);
        expect(fake().themeListeners).toHaveLength(themeListenersBefore);

        fake().payloads.length = 0;
        fake().accentColor = "FF0000FF";
        added[0]?.();
        fake().accentColor = "0a84ffff";

        expect(fake().payloads).toContainEqual({ channel: "neore:system-accent-color", payload: "#ff0000", window: win.id });
    });

    it("on macOS follows the accent through AppleColorPreferencesChangedNotification", async () => {
        const listenersBefore = fake().accentChangedListeners.length;
        const notificationsBefore = fake().macNotifications.length;
        const { win } = await restart("darwin");
        const subscribed = fake().macNotifications.slice(notificationsBefore);

        expect(fake().accentChangedListeners).toHaveLength(listenersBefore);
        expect(subscribed.map((entry) => entry.name)).toStrictEqual(["AppleColorPreferencesChangedNotification"]);

        fake().payloads.length = 0;
        fake().accentColor = "34c759ff";
        subscribed[0]?.callback();
        fake().accentColor = "0a84ffff";

        expect(fake().payloads).toContainEqual({ channel: "neore:system-accent-color", payload: "#34c759", window: win.id });
    });
});

describe("the copied files' folder", () => {
    /** A `userData` of its own that holds a copied file, as the app running on it would. */
    const seedCopiedFile = (): string => {
        const userData = mkdtempSync(path.join(os.tmpdir(), "neore-desktop-test-"));
        const file = path.join(userData, "copied-files", "copy-a", "report.pdf");

        temporaryDirectories.push(userData);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, "report");
        fake().userData = userData;

        return file;
    };

    const launch = async (): Promise<void> => {
        fake().appHandlers.delete("ready");
        vi.resetModules();
        await import("./main.js");
        fake().appHandlers.get("ready")?.();
    };

    it("is emptied when the app starts, so nothing outlives a crash", async () => {
        const file = seedCopiedFile();

        await launch();

        expect(existsSync(file)).toBe(false);
    });

    it("is left alone by a second launch, which quits without starting", async () => {
        const file = seedCopiedFile();
        const windowCount = fake().windows.length;

        fake().lockHeldElsewhere = true;

        try {
            await launch();
        } finally {
            fake().lockHeldElsewhere = false;
        }

        expect(existsSync(file)).toBe(true);
        expect(fake().windows).toHaveLength(windowCount);
    });
});
