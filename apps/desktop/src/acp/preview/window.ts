/**
 * The preview window: a page the agent's server answers, shown in a window that shares nothing with Neore. No
 * preload (so no bridge), no Node, sandboxed, its own in-memory session that is emptied when the window closes, every
 * permission denied, and every request and navigation that leaves its one origin cancelled (`request-filter.ts`).
 *
 * The title is set here and kept: a page cannot change it, so it cannot pose as a Neore window.
 */
import { randomBytes } from "node:crypto";

import type { Session } from "electron";
import { BrowserWindow, session as electronSession } from "electron";

import type { PreviewWindowHandle } from "./controller";
import { PREVIEW_REASON } from "./controller";
import type { OpenablePreview } from "./eligibility";
import { allowsNavigation, allowsRequest } from "./request-filter";

/** An error code that is a navigation the page started elsewhere (ERR_ABORTED), not a failed load. */
const ABORTED = -3;

export const previewTitle = (host: string, isShared = false): string => `${isShared ? "Shared: " : ""}Preview: ${host} (a server the agent started)`;

export interface PreviewWindowOptions {
    /** Goes into every request to the page's own origin, out of the page's sight: the word of a page from another computer (`direct/door.ts`). */
    header?: { name: string; value: string };
    title?: string;
}

/** The session may reach its own origin and nothing else, and is given no permission, download or device. */
const lockDown = (ses: Session, origin: string, header: PreviewWindowOptions["header"]): void => {
    if (header !== undefined) {
        ses.webRequest.onBeforeSendHeaders((details, callback) => {
            // Only what the filter below lets through comes here.
            callback({ requestHeaders: { ...details.requestHeaders, [header.name]: header.value } });
        });
    }

    ses.webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: !allowsRequest(origin, details.url, details.resourceType) });
    });
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    ses.setSpellCheckerEnabled(false);
    ses.on("will-download", (event) => event.preventDefault());
};

export const openPreviewWindow = (target: Pick<OpenablePreview, "host" | "origin" | "url">, options: PreviewWindowOptions = {}): PreviewWindowHandle & { setTitle: (title: string) => void } => {
    // No `persist:` prefix: the session lives in memory. A fresh random name per window, so nothing is ever reused.
    const partition = `neore-preview-${randomBytes(12).toString("hex")}`;
    const ses = electronSession.fromPartition(partition);
    const { header, title = previewTitle(target.host) } = options;

    lockDown(ses, target.origin, header);

    const win = new BrowserWindow({
        height: 800,
        minHeight: 320,
        minWidth: 320,
        show: false,
        title,
        webPreferences: {
            allowRunningInsecureContent: false,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            partition,
            sandbox: true,
            spellcheck: false,
            webSecurity: true,
            webviewTag: false,
        },
        width: 1200,
    });
    const { webContents } = win;
    const closed: ((reason?: string) => void)[] = [];
    let reason: string | undefined;

    const guardNavigation = (event: { preventDefault: () => void }, url: string): void => {
        if (!allowsNavigation(target.origin, url)) {
            event.preventDefault();
        }
    };

    // The page decides its own title; the window keeps ours.
    webContents.on("page-title-updated", (event) => event.preventDefault());
    webContents.setWindowOpenHandler(() => {
        return { action: "deny" };
    });
    webContents.on("will-navigate", (event) => guardNavigation(event, event.url));
    webContents.on("will-redirect", (event) => guardNavigation(event, event.url));
    webContents.on("will-frame-navigate", (event) => guardNavigation(event, event.url));
    webContents.on("will-attach-webview", (event) => event.preventDefault());
    // A page's unload guard must not veto closing this window, or quitting the app: the preview is thrown away.
    webContents.on("will-prevent-unload", (event) => event.preventDefault());
    // Keeps WebRTC from learning or exposing the computer's addresses: `webRequest` does not see its traffic.
    webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");

    const endWith = (why: string): void => {
        reason ??= why;

        if (!win.isDestroyed()) {
            win.destroy();
        }
    };
    let committed = false;

    webContents.on("did-navigate", () => {
        committed = true;
    });
    // `ERR_ABORTED` on a loaded page is the page's own navigation being cancelled (the guards above), and the page stays. Before the
    // first page has committed it is the first load itself that was cancelled, e.g. `/` redirecting to another origin: nothing will
    // ever be shown, so the window closes instead of staying hidden.
    webContents.on("did-fail-load", (_event, errorCode, _description, _url, isMainFrame) => {
        if (isMainFrame && (errorCode !== ABORTED || !committed)) {
            endWith(PREVIEW_REASON.loadFailed);
        }
    });
    webContents.on("render-process-gone", () => endWith(PREVIEW_REASON.crashed));
    win.once("ready-to-show", () => win.show());
    win.on("closed", () => {
        // Nothing the page stored outlives the window, and a connection it left open does not either.
        // eslint-disable-next-line unicorn/prefer-await -- an event handler; `allSettled` never rejects
        Promise.allSettled([ses.clearStorageData(), ses.clearCache(), ses.closeAllConnections()]).catch(() => {});

        for (const listener of closed) {
            listener(reason);
        }

        closed.length = 0;
    });
    // A refused connection rejects this and also fires `did-fail-load`, which closes the window with the reason.
    // eslint-disable-next-line unicorn/prefer-await -- not awaited: the window is shown by `ready-to-show`, and a failure is handled by `did-fail-load`
    win.loadURL(target.url).catch(() => {});

    return {
        close: () => {
            if (!win.isDestroyed()) {
                win.destroy();
            }
        },
        focus: () => {
            if (win.isDestroyed()) {
                return;
            }

            if (win.isMinimized()) {
                win.restore();
            }

            win.show();
            win.focus();
        },
        onClosed: (listener) => {
            closed.push(listener);
        },
        setShared: (isShared) => {
            if (!win.isDestroyed()) {
                win.setTitle(previewTitle(target.host, isShared));
            }
        },
        setTitle: (next) => {
            if (!win.isDestroyed()) {
                win.setTitle(next);
            }
        },
    };
};
