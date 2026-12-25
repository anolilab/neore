import type { EventEmitter } from "node:events";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { PREVIEW_REASON } from "./controller";
import type { PreviewWindowOptions } from "./window";
import { openPreviewWindow, previewTitle } from "./window";

interface FakeContents extends EventEmitter {
    loads: string[];
    openHandler?: () => { action: string };
    rtcPolicy?: string;
}

interface FakeWindow extends EventEmitter {
    destroyed: boolean;
    options: { title: string; webPreferences: Record<string, unknown> };
    setTitle: ReturnType<typeof vi.fn>;
    shown: number;
    webContents: FakeContents;
}

interface FakeSession extends EventEmitter {
    cleared: string[];
    displayMedia?: (request: unknown, callback: (streams: unknown) => void) => void;
    permissionCheck?: () => boolean;
    permissionRequest?: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void;
    requestFilter?: (details: { resourceType?: string; url: string }, callback: (response: { cancel: boolean }) => void) => void;
    requestHeaders?: (details: { requestHeaders: Record<string, string> }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void;
}

const fake = vi.hoisted(() => {
    return { sessions: new Map<string, unknown>(), windows: [] as unknown[] };
});

vi.mock("electron", async () => {
    const { EventEmitter: Emitter } = await import("node:events");
    const BrowserWindow = function (this: unknown, options: { webPreferences: { partition: string } }) {
        const contents = Object.assign(new Emitter(), {
            loads: [] as string[],
            setWebRTCIPHandlingPolicy(policy: string) {
                contents.rtcPolicy = policy;
            },
            setWindowOpenHandler(handler: () => { action: string }) {
                contents.openHandler = handler;
            },
        }) as unknown as FakeContents;
        const win = Object.assign(new Emitter(), {
            destroy() {
                win.destroyed = true;
                win.emit("closed");
            },
            destroyed: false,
            focus: vi.fn(),
            isDestroyed: () => win.destroyed,
            isMinimized: () => false,
            loadURL: async (url: string) => {
                contents.loads.push(url);
                await Promise.resolve();
            },
            options,
            restore: vi.fn(),
            setTitle: vi.fn(),
            show() {
                win.shown += 1;
            },
            shown: 0,
            webContents: contents,
        }) as unknown as FakeWindow;

        fake.windows.push(win);

        return win;
    };
    const fromPartition = (name: string) => {
        const ses = Object.assign(new Emitter(), {
            clearCache: async () => {
                ses.cleared.push("cache");
                await Promise.resolve();
            },
            cleared: [] as string[],
            clearStorageData: async () => {
                ses.cleared.push("storage");
                await Promise.resolve();
            },
            closeAllConnections: async () => {
                ses.cleared.push("connections");
                await Promise.resolve();
            },
            setDevicePermissionHandler: vi.fn(),
            setDisplayMediaRequestHandler(handler: FakeSession["displayMedia"]) {
                ses.displayMedia = handler;
            },
            setPermissionCheckHandler(handler: () => boolean) {
                ses.permissionCheck = handler;
            },
            setPermissionRequestHandler(handler: FakeSession["permissionRequest"]) {
                ses.permissionRequest = handler;
            },
            setSpellCheckerEnabled: vi.fn(),
            webRequest: {
                onBeforeRequest(filter: FakeSession["requestFilter"]) {
                    ses.requestFilter = filter;
                },
                onBeforeSendHeaders(handler: FakeSession["requestHeaders"]) {
                    ses.requestHeaders = handler;
                },
            },
        }) as unknown as FakeSession;

        fake.sessions.set(name, ses);

        return ses;
    };

    return { BrowserWindow, session: { fromPartition } };
});

const TARGET = { address: "127.0.0.1", host: "127.0.0.1:5173", ok: true as const, origin: "http://127.0.0.1:5173", port: 5173, url: "http://127.0.0.1:5173/" };

const open = (options?: PreviewWindowOptions) => {
    const handle = openPreviewWindow(TARGET, options);
    const win = fake.windows.at(-1) as FakeWindow;
    const ses = fake.sessions.get(win.options.webPreferences.partition as string) as FakeSession;

    return { handle, ses, win };
};

const PARTITION_NAME = /^neore-preview-[0-9a-f]{24}$/u;
const PERSISTENT_PARTITION = /^persist:/u;

/** Whether the filter cancelled a request, as the session's hook answers it. */
const cancelled = (ses: FakeSession, url: string, resourceType = "xhr"): boolean => {
    let result: boolean | undefined;

    ses.requestFilter?.({ resourceType, url }, (response) => {
        result = response.cancel;
    });

    return result === true;
};

const prevented = (emitter: EventEmitter, event: string, ...args: unknown[]): boolean => {
    const spy = vi.fn();

    emitter.emit(event, { preventDefault: spy, ...(args[0] as object) }, ...args.slice(1));

    return spy.mock.calls.length > 0;
};

beforeEach(() => {
    fake.windows.length = 0;
    fake.sessions.clear();
});

describe("the preview window", () => {
    it("is sandboxed and isolated, with no preload, no Node and its own in-memory session", () => {
        const { win } = open();

        expect(win.options.webPreferences).toEqual({
            allowRunningInsecureContent: false,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            partition: expect.stringMatching(PARTITION_NAME),
            sandbox: true,
            spellcheck: false,
            webSecurity: true,
            webviewTag: false,
        });
        expect(win.options.webPreferences).not.toHaveProperty("preload");
        expect(win.options.webPreferences.partition).not.toMatch(PERSISTENT_PARTITION);
        expect(win.webContents.loads).toEqual([TARGET.url]);
        expect(win.webContents.rtcPolicy).toBe("disable_non_proxied_udp");
    });

    it("says in its title while other devices see the page, and not once it is gone", () => {
        const { handle, win } = open();

        handle.setShared(true);
        expect(win.setTitle).toHaveBeenLastCalledWith(previewTitle(TARGET.host, true));
        expect(previewTitle(TARGET.host, true).startsWith("Shared: ")).toBe(true);
        handle.setShared(false);
        expect(win.setTitle).toHaveBeenLastCalledWith(previewTitle(TARGET.host));
        handle.close();
        handle.setShared(true);
        expect(win.setTitle).toHaveBeenCalledTimes(2);
    });

    it("gives each window a partition of its own", () => {
        const first = open();
        const second = open();

        expect(first.win.options.webPreferences.partition).not.toBe(second.win.options.webPreferences.partition);
    });

    it("keeps the title the main process set: a page cannot rename the window", () => {
        const { win } = open();

        expect(win.options.title).toBe("Preview: 127.0.0.1:5173 (a server the agent started)");
        expect(previewTitle("[::1]:3000")).toBe("Preview: [::1]:3000 (a server the agent started)");
        // A page that sets `document.title = "Shared: x"` raises this event; it is cancelled, and the title is never set.
        expect(prevented(win.webContents, "page-title-updated", {}, "Shared: x")).toBe(true);
        expect(win.setTitle).not.toHaveBeenCalled();
    });

    it("puts a word into what a page from another computer asks for, and shows how it is reached", () => {
        const { handle, ses, win } = open({ header: { name: "x-word", value: "secret" }, title: "Port 5173 on your other computer" });
        const answered = vi.fn();

        expect(win.options.title).toBe("Port 5173 on your other computer");
        // Whatever the page itself writes there is replaced.
        ses.requestHeaders?.({ requestHeaders: { accept: "*/*", "x-word": "guess" } }, answered);
        expect(answered).toHaveBeenCalledWith({ requestHeaders: { accept: "*/*", "x-word": "secret" } });
        handle.setTitle("elsewhere");
        expect(win.setTitle).toHaveBeenLastCalledWith("elsewhere");
        // A server of this computer needs none.
        expect(open().ses.requestHeaders).toBeUndefined();
    });

    it("does not let the page's unload guard keep the window, or the app, from closing", () => {
        const { win } = open();

        expect(prevented(win.webContents, "will-prevent-unload")).toBe(true);
    });

    it("denies new windows and webviews, and shows itself only when it is ready", () => {
        const { win } = open();

        expect(win.webContents.openHandler?.()).toEqual({ action: "deny" });
        expect(prevented(win.webContents, "will-attach-webview", {})).toBe(true);
        expect(win.shown).toBe(0);

        win.emit("ready-to-show");

        expect(win.shown).toBe(1);
    });

    it.each(["will-navigate", "will-redirect", "will-frame-navigate"])("cancels a %s that leaves the preview's origin", (event) => {
        const { win } = open();

        // The rule itself is tested in `request-filter.test.ts`: this is the wiring of each guard to it.
        expect(prevented(win.webContents, event, { url: "http://127.0.0.1:5173/dashboard" })).toBe(false);
        expect(prevented(win.webContents, event, { url: "https://example.com/" })).toBe(true);
    });

    it("cancels every request that leaves its origin and lets its own HTTP and WebSocket through", () => {
        const { ses } = open();

        expect(cancelled(ses, "http://127.0.0.1:5173/src/main.ts")).toBe(false);
        expect(cancelled(ses, "ws://127.0.0.1:5173/?token=x", "webSocket")).toBe(false);
        expect(cancelled(ses, "http://127.0.0.1:5174/", "xhr")).toBe(true);
        expect(cancelled(ses, "https://example.com/x.js", "script")).toBe(true);
        // The resource type reaches the rule: the same data: URL is a subresource or a document.
        expect(cancelled(ses, "data:image/png;base64,AAAA", "image")).toBe(false);
        expect(cancelled(ses, "data:text/html,<p>x</p>", "mainFrame")).toBe(true);
        // A cross-origin redirect is a new request to the other address, so it meets the same rule.
        expect(cancelled(ses, "https://accounts.example.com/login", "mainFrame")).toBe(true);
    });

    it("denies every permission, device, screen share and download", () => {
        const { ses } = open();
        const granted = vi.fn();
        const stream = vi.fn();
        const download = { preventDefault: vi.fn() };

        ses.permissionRequest?.({}, "geolocation", granted);
        ses.displayMedia?.({}, stream);
        ses.emit("will-download", download);

        expect(ses.permissionCheck?.()).toBe(false);
        expect(granted).toHaveBeenCalledWith(false);
        expect(stream).toHaveBeenCalledWith(null);
        expect(download.preventDefault).toHaveBeenCalled();
    });

    it("empties its session when it closes, however it closed", async () => {
        const { handle, ses, win } = open();
        const closed = vi.fn();

        handle.onClosed(closed);
        handle.close();
        handle.close();
        await vi.waitFor(() => expect(ses.cleared.toSorted((a, b) => a.localeCompare(b))).toEqual(["cache", "connections", "storage"]));

        expect(win.destroyed).toBe(true);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(closed).toHaveBeenCalledWith(undefined);
    });

    it("closes itself, with the reason, when the page cannot load or crashes", () => {
        const failed = open();
        const failedListener = vi.fn();

        failed.handle.onClosed(failedListener);
        // A subframe, and a navigation a loaded page started and the guards cancelled, are not a failed load.
        failed.win.webContents.emit("did-fail-load", {}, -105, "", "", false);
        failed.win.webContents.emit("did-navigate", {}, TARGET.url);
        failed.win.webContents.emit("did-fail-load", {}, -3, "", "", true);

        expect(failed.win.destroyed).toBe(false);

        failed.win.webContents.emit("did-fail-load", {}, -102, "", "", true);

        expect(failedListener).toHaveBeenCalledWith(PREVIEW_REASON.loadFailed);

        // The first load itself cancelled (`/` redirects to another origin): nothing will show, so the window ends.
        const redirected = open();
        const redirectedListener = vi.fn();

        redirected.handle.onClosed(redirectedListener);
        redirected.win.webContents.emit("did-fail-load", {}, -3, "", "", true);

        expect(redirectedListener).toHaveBeenCalledWith(PREVIEW_REASON.loadFailed);

        const crashed = open();
        const crashedListener = vi.fn();

        crashed.handle.onClosed(crashedListener);
        crashed.win.webContents.emit("render-process-gone");

        expect(crashedListener).toHaveBeenCalledWith(PREVIEW_REASON.crashed);
    });

    it("brings itself forward on focus, and does nothing once it is gone", () => {
        const { handle, win } = open();

        handle.focus();
        expect(win.shown).toBe(1);

        handle.close();
        handle.focus();
        expect(win.shown).toBe(1);
    });
});
