/**
 * The window a dictation is captured in: a LOCAL page with its own sandboxed preload and its own in-memory session, which loads nothing but its own
 * files. One at a time; what an earlier one still sends is ignored.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BrowserWindow as BrowserWindowInstance, Event as ElectronEvent, Input, IpcMainEvent, Session } from "electron";
import { app, BrowserWindow, powerSaveBlocker, session } from "electron";

import { createSleepLock } from "../keep-awake.js";
import { reportLoadFailure } from "../load-failure.js";
import type { LockedView } from "./channels.js";
import { DICTATION_EVENT } from "./channels.js";
import type { CaptureWindow, DictationController } from "./controller.js";
import { DICTATION_SHORTCUT_LABEL, isCancel, isChordPressedAgain, isChordRelease } from "./hold.js";
import type { PermissionPolicy } from "./permissions.js";
import { isDictationAsset } from "./permissions.js";

const WINDOW_DIR = path.join(__dirname, "dictation-window");
const PAGE = path.join(WINDOW_DIR, "dictation.html");
const PRELOAD = path.join(WINDOW_DIR, "preload.cjs");
/** An in-memory session (no `persist:` prefix): the page keeps nothing between dictations, and its rules are its own. */
const PARTITION = "dictation";
/** How long to wait for the page to hand over its last chunk after a stop. */
const STOP_TIMEOUT_MS = 1500;

export interface CaptureWindowOptions {
    /** Hears what the person and the system do to the window. It exists by the time one opens. */
    controller: () => DictationController | undefined;
    log: (message: string) => void;
    policy: PermissionPolicy;
}

export interface CaptureWindows {
    /** The page let go of its microphone and sent its last chunk. */
    ended: () => void;
    /** Does this message come from the current window's own page? */
    isFrom: (event: IpcMainEvent) => boolean;
    isWindow: (webContents: unknown, url: string | undefined) => boolean;
    open: () => CaptureWindow;
}

export const createCaptureWindows = ({ controller, log, policy }: CaptureWindowOptions): CaptureWindows => {
    const pageUrl = pathToFileURL(PAGE).href;
    const assetFolder = `${pathToFileURL(WINDOW_DIR).href}/`;
    /** While a locked recording runs the display stays on: nobody touches the computer, and a display that sleeps can lock the screen. */
    const awake = createSleepLock(powerSaveBlocker, "prevent-display-sleep", log);
    let current: BrowserWindowInstance | undefined;
    let ended: (() => void) | undefined;
    let secured: Session | undefined;

    const liveWindow = (): BrowserWindowInstance | undefined => current !== undefined && !current.isDestroyed() ? current : undefined;

    const isWindow = (webContents: unknown, url: string | undefined): boolean => {
        const win = liveWindow();

        return win !== undefined && webContents === win.webContents && url === pageUrl;
    };

    /** The frame behind an IPC call is the current window's own top frame, on its own page. */
    const isFrom = (event: IpcMainEvent): boolean => {
        const win = liveWindow();

        return win !== undefined && event.sender === win.webContents && event.senderFrame != null && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === pageUrl;
    };

    /** Locks the window's session: nothing loads but its own files, and the policy decides every permission. */
    const secureSession = (): Session => {
        if (secured !== undefined) {
            return secured;
        }

        const ses = session.fromPartition(PARTITION);

        ses.webRequest.onBeforeRequest((details, callback) => {
            callback({ cancel: !isDictationAsset(assetFolder, details.url) });
        });
        ses.setPermissionRequestHandler(policy.request);
        ses.setPermissionCheckHandler(policy.check);
        secured = ses;

        return ses;
    };

    const open = (): CaptureWindow => {
        secureSession();

        const startedAt = Date.now();
        let locked = false;
        const win = new BrowserWindow({
            // One click on a button is enough while another app has the focus.
            acceptFirstMouse: true,
            alwaysOnTop: true,
            center: true,
            frame: false,
            fullscreenable: false,
            // Room for a locked recording from the start: a window cannot be resized later on every Linux desktop.
            height: 152,
            maximizable: false,
            minimizable: false,
            resizable: false,
            skipTaskbar: true,
            title: "Neore dictation",
            // Only a panel is shown over another app's full-screen window, and on every Space.
            ...process.platform === "darwin" && { type: "panel" },
            webPreferences: {
                autoplayPolicy: "no-user-gesture-required",
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                partition: PARTITION,
                preload: PRELOAD,
                sandbox: true,
                spellcheck: false,
                webSecurity: true,
                webviewTag: false,
            },
            width: 300,
        });
        const { webContents } = win;

        /** An event of an earlier window is not the current dictation's. */
        const whileCurrent =
            <Args extends unknown[]>(handler: (...args: Args) => void) =>
            (...args: Args): void => {
                if (current === win) {
                    handler(...args);
                }
            };

        webContents.setWindowOpenHandler(() => {
            return { action: "deny" };
        });
        webContents.on("will-navigate", (event) => event.preventDefault());
        webContents.on("will-redirect", (event) => event.preventDefault());
        webContents.on("will-attach-webview", (event) => event.preventDefault());
        // The window has the keyboard focus, so it sees the key come up: that is the release (`globalShortcut` reports presses only).
        webContents.on(
            "before-input-event",
            whileCurrent((event: ElectronEvent, input: Input) => {
                if (isChordRelease(input)) {
                    controller()?.release();
                } else if (isChordPressedAgain(input)) {
                    controller()?.keysWereUp();
                } else if (isCancel(input)) {
                    event.preventDefault();
                    controller()?.cancel();
                }
            }),
        );
        const showLocked = (): void => {
            webContents.send(DICTATION_EVENT.locked, { shortcut: DICTATION_SHORTCUT_LABEL, startedAt } satisfies LockedView);
        };

        // The second tap can come before the page has loaded, which would lose the message.
        webContents.on("did-finish-load", () => {
            if (locked) {
                showLocked();
            }
        });
        webContents.on(
            "render-process-gone",
            whileCurrent(() => controller()?.captureFailed("lost")),
        );
        win.on(
            "blur",
            whileCurrent(() => controller()?.focusLost()),
        );
        // Hidden with the rest of the app (⌘H): a microphone that is on must be in sight.
        win.on("hide", () => {
            if (locked && !win.isDestroyed()) {
                win.showInactive();
            }
        });
        win.on("closed", () => {
            awake.report(win, false);
        });
        // Not for our own `close`, which has let go of the window first.
        win.on(
            "closed",
            whileCurrent(() => {
                current = undefined;
                controller()?.windowClosed();
            }),
        );
        reportLoadFailure(win.loadFile(PAGE), "the dictation window");

        if (process.platform === "darwin") {
            app.focus({ steal: true });
        }

        win.focus();
        current = win;

        return {
            close: () => {
                whileCurrent(() => {
                    current = undefined;
                })();

                if (!win.isDestroyed()) {
                    win.destroy();
                }
            },
            lock: () => {
                locked = true;
                awake.report(win, true);

                if (process.platform === "linux") {
                    win.setVisibleOnAllWorkspaces(true);
                }

                showLocked();
            },
            stop: () =>
                new Promise<boolean>((resolve) => {
                    const timer = setTimeout(resolve, STOP_TIMEOUT_MS, false);

                    awake.report(win, false);
                    ended = () => {
                        clearTimeout(timer);
                        resolve(true);
                    };

                    if (!win.isDestroyed()) {
                        webContents.send(DICTATION_EVENT.stop);
                    }
                }),
            transcribing: () => {
                if (!win.isDestroyed()) {
                    webContents.send(DICTATION_EVENT.transcribing);
                }
            },
        };
    };

    return { ended: () => ended?.(), isFrom, isWindow, open };
};
