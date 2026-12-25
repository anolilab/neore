/**
 * One tab's page: a `WebContentsView` in its profile's session. The page is hostile: sandboxed, no preload, no Node, and every
 * navigation it starts goes through `address.ts`. What it says about itself (title, address, an error) goes to the panel as text.
 */
import type { Certificate, Input, WebContents, WebPreferences } from "electron";
import { WebContentsView } from "electron";

import { allowsFrameNavigation, allowsNavigation } from "./address.js";
import type { GoAction } from "./channels.js";
import { PERSON_PROFILE } from "./profile.js";
import { profileSession } from "./session.js";

/** A load that another one replaced, or that a guard cancelled: the page that was there stays. */
const ABORTED = -3;

export interface PageState {
    canGoBack: boolean;
    canGoForward: boolean;
    /** Why the last load failed; absent while a page is shown. */
    error?: string;
    loading: boolean;
    title: string;
    url: string;
}

export type PageShortcut = "close-tab" | "focus-address" | "reload";

export interface PageEvents {
    mayOpen: () => boolean;
    onChange: () => void;
    /** The page closed itself (`window.close`), or its contents are gone. */
    onClosed: () => void;
    /** The page opened another one (`target=_blank`, `window.open`). */
    onOpened: (page: PageView) => void;
    onShortcut: (shortcut: PageShortcut) => void;
}

export interface PageView {
    close: () => void;
    contents: WebContents;
    focus: () => void;
    go: (action: GoAction) => void;
    listen: (events: PageEvents) => void;
    load: (url: URL) => Promise<void>;
    state: () => PageState;
    view: WebContentsView;
}

const SILENT: PageEvents = { mayOpen: () => false, onChange: () => {}, onClosed: () => {}, onOpened: (page) => page.close(), onShortcut: () => {} };

const SHORTCUTS: Readonly<Record<string, PageShortcut>> = { l: "focus-address", r: "reload", w: "close-tab" };

/** Whether only the platform's command key (⌘, or Ctrl elsewhere) is held with a key. */
export const isCommand = (input: Input): boolean => !input.alt && !input.shift && (process.platform === "darwin" ? input.meta : input.control);

const watch = (contents: WebContents, profile: string, events: () => PageEvents): (() => PageState) => {
    const error: { text?: string } = {};
    const state = (): PageState => {
        return {
            canGoBack: contents.navigationHistory.canGoBack(),
            canGoForward: contents.navigationHistory.canGoForward(),
            ...(error.text !== undefined && { error: error.text }),
            loading: contents.isLoadingMainFrame(),
            title: contents.getTitle(),
            // The page that is shown, never one still on its way: an address must not vouch for another page's content.
            url: contents.getURL(),
        };
    };
    const changed = (): void => {
        if (!contents.isDestroyed()) {
            events().onChange();
        }
    };
    const mayEnterLocal = profile === PERSON_PROFILE;

    contents.on("will-navigate", (event) => {
        if (!allowsNavigation(contents.getURL(), event.url, mayEnterLocal)) {
            event.preventDefault();
        }
    });
    contents.on("will-redirect", (event) => {
        const page = contents.getURL();
        const allowed = event.isMainFrame ? allowsNavigation(page, event.url, mayEnterLocal) : allowsFrameNavigation(page, event.url);

        if (!allowed) {
            event.preventDefault();
        }
    });
    contents.on("will-frame-navigate", (event) => {
        if (!event.isMainFrame && !allowsFrameNavigation(contents.getURL(), event.url)) {
            event.preventDefault();
        }
    });
    // Electron would hand the first certificate it finds to any site that asks for one.
    contents.on("select-client-certificate", (event, _url, _list, callback) => {
        event.preventDefault();
        // No certificate: Electron takes an answer without one as a refusal, which its types leave out.
        (callback as (certificate?: Certificate) => void)();
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    // A page's unload guard must not keep its tab, or the app, open.
    contents.on("will-prevent-unload", (event) => event.preventDefault());
    contents.on("did-navigate", () => {
        error.text = undefined;
        changed();
    });
    contents.on("did-navigate-in-page", changed);
    contents.on("page-title-updated", changed);
    contents.on("did-start-loading", changed);
    contents.on("did-stop-loading", changed);
    contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
        if (code === ABORTED || !isMainFrame) {
            return;
        }

        error.text = `The page could not be opened (${description === "" ? String(code) : description}).`;
        changed();
    });
    contents.on("render-process-gone", () => {
        error.text = "The page stopped working. Reload it to try again.";
        changed();
    });
    contents.on("destroyed", () => events().onClosed());
    contents.on("before-input-event", (event, input) => {
        const shortcut = isCommand(input) ? SHORTCUTS[input.key.toLowerCase()] : undefined;

        // Taken from the page and from the app menu, whose Close would hide the whole window.
        if (shortcut !== undefined && input.type === "keyDown") {
            event.preventDefault();
            events().onShortcut(shortcut);
        }
    });

    return state;
};

const pagePreferences = (profile: string): WebPreferences => {
    return {
        allowRunningInsecureContent: false,
        contextIsolation: true,
        // A shared worker's sockets pass the session's request hook unseen, and could read a server on this computer.
        disableBlinkFeatures: "SharedWorker",
        // The system draws a page's alert as a dialog of the main window with only the page's words in it: it would pass as ours.
        disableDialogs: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        sandbox: true,
        session: profileSession(profile),
        spellcheck: false,
        webSecurity: true,
        webviewTag: false,
    };
};

const wrap = (view: WebContentsView, profile: string): PageView => {
    const contents = view.webContents;
    let events: PageEvents = SILENT;
    const state = watch(contents, profile, () => events);

    // WebRTC would otherwise tell a page this computer's local addresses. The session's request hook does not see its traffic.
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.setWindowOpenHandler(({ url }) => {
        // `about:blank` is how a page opens a window it then sends somewhere; that navigation is judged like any other.
        const allowed = url === "" || url === "about:blank" || allowsNavigation(contents.getURL(), url, profile === PERSON_PROFILE);

        if (!allowed || !events.mayOpen()) {
            return { action: "deny" };
        }

        return {
            action: "allow",
            // The new page keeps its opener (sign-in windows report back through it) and becomes a tab of the same profile.
            createWindow: (options) => {
                // Electron hands the new page's contents over here; its types leave the field out.
                const { webContents } = options as { webContents?: WebContents };
                const child = wrap(new WebContentsView({ webContents, webPreferences: pagePreferences(profile) }), profile);

                events.onOpened(child);

                return child.contents;
            },
            // Closing a tab, or putting it away, must not take the tabs opened from it along.
            outlivesOpener: true,
        };
    });

    return {
        close: () => {
            if (!contents.isDestroyed()) {
                contents.close({ waitForBeforeUnload: false });
            }
        },
        contents,
        focus: () => contents.focus(),
        go: (action) => {
            switch (action) {
                case "back": {
                    contents.navigationHistory.goBack();
                    break;
                }
                case "forward": {
                    contents.navigationHistory.goForward();
                    break;
                }
                case "reload": {
                    contents.reload();
                    break;
                }
                default: {
                    contents.stop();
                    break;
                }
            }
        },
        listen: (next) => {
            events = next;
        },
        load: async (url) => {
            try {
                await contents.loadURL(url.href);
            } catch {
                // `did-fail-load` has said why; a load replaced by another one is no failure.
            }
        },
        state,
        view,
    };
};

export const openPage = (profile: string): PageView => wrap(new WebContentsView({ webPreferences: pagePreferences(profile) }), profile);
