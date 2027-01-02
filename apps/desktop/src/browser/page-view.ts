/**
 * One tab's page: a `WebContentsView` in its profile's session. The page is hostile: sandboxed, no preload, no Node, and every
 * navigation it starts goes through `address.ts`. What it says about itself (title, address, an error) goes to the panel as text.
 */
import type { Certificate, Input, WebContents, WebPreferences } from "electron";
import { WebContentsView } from "electron";

import { guarded } from "../guarded.js";
import { allowsFrameNavigation, allowsNavigation, isServicePort, parsePageUrl } from "./address.js";
import { watchPageErrors } from "./agent/page-errors.js";
import type { CertificateGuard } from "./certificate-warning.js";
import { routeCertificates, TabFamily } from "./certificate-warning.js";
import type { GoAction } from "./channels.js";
import type { DownloadIo } from "./downloads.js";
import { PERSON_PROFILE } from "./profile.js";
import type { OpenQuestion, SiteAnswer } from "./questions.js";
import { pageText, Questions } from "./questions.js";
import { profileSession, registerPage } from "./session.js";
import type { MediaAccess } from "./site-access.js";
import { siteAccess } from "./site-access.js";

/** A load that another one replaced, or that a guard cancelled: the page that was there stays. */
const ABORTED = -3;

/** Stands for the main frame where frames are told apart by their id: no frame has this one. */
const MAIN_FRAME = -1;

export interface PageState {
    /** What the person let this site use, until they take it back or quit. */
    access: MediaAccess;
    canGoBack: boolean;
    canGoForward: boolean;
    /** The page is open in spite of a certificate the system does not trust, or was refused for one. */
    certificate?: "accepted" | "refused";
    /** Why the last load failed; absent while a page is shown. */
    error?: string;
    /** Where a search in the page stands; absent without one. */
    find?: { active: number; matches: number };
    loading: boolean;
    /** Something the shell has to say about this page (a file was saved, the system blocks the camera). */
    notice?: string;
    /** What the page needs the person for. */
    question?: OpenQuestion;
    /** The origin the page runs as: its address's or, for a window without one of its own (`about:blank`), that of the page that filled it. */
    site: string;
    title: string;
    url: string;
}

export type PageShortcut = "close-tab" | "find" | "focus-address" | "point" | "reload";

export interface PageEvents {
    /** Whether a page may open another one: as a tab of its own, or `"here"`, in its place (an agent works in one tab). */
    mayOpen: () => boolean | "here";
    /** A site lost its camera and microphone: what runs of it in other tabs has to end. */
    onAccessLost: (site: string) => void;
    onChange: () => void;
    /** The page closed itself (`window.close`), or its contents are gone. */
    onClosed: () => void;
    /** The page opened another one (`target=_blank`, `window.open`). */
    onOpened: (page: PageView) => void;
    onShortcut: (shortcut: PageShortcut) => void;
}

export interface PageView {
    answer: (questionId: string, answer: SiteAnswer) => void;
    close: () => void;
    contents: WebContents;
    focus: () => void;
    go: (action: GoAction) => void;
    listen: (events: PageEvents) => void;
    load: (url: URL) => Promise<void>;

    /**
     * Ends the page's process and loads the page again: a camera it holds stops now, whatever the page or its server do. The first call
     * makes ready for it and the function it answers does it, because tabs can share a process and all of them have to be ready.
     */
    restart: () => () => void;
    /** Searches the page; an empty text ends the search. */
    search: (text: string, forward: boolean) => void;
    state: () => PageState;
    view: WebContentsView;
}

const SILENT: PageEvents = { mayOpen: () => false, onAccessLost: () => {}, onChange: () => {}, onClosed: () => {}, onOpened: (page) => page.close(), onShortcut: () => {} };

const SHORTCUTS: Readonly<Record<string, PageShortcut>> = { f: "find", l: "focus-address", r: "reload", w: "close-tab" };

/** Whether only the platform's command key (⌘, or Ctrl elsewhere) is held with a key. */
export const isCommand = (input: Input): boolean => !input.alt && !input.shift && (process.platform === "darwin" ? input.meta : input.control);

/** Turns pointing at the page on and off: the command key, Shift and E. */
export const isPointKey = (input: Input): boolean =>
    !input.alt && input.shift && (process.platform === "darwin" ? input.meta : input.control) && input.key.toLowerCase() === "e";

/** The parts of a page's state that are not in its contents. */
interface Notes {
    error?: string;
    find?: PageState["find"];
    notice?: string;
}

const originOf = (raw: string): string => URL.parse(raw)?.origin ?? "";

/** An address does not say whose a blank window is: any page that has its name may have filled it. A crashed page has no frame to ask. */
const siteOf = (contents: WebContents): string => {
    const own = originOf(contents.getURL());

    if (own !== "" && own !== "null") {
        return own;
    }

    const origin = contents.isCrashed() ? "null" : contents.mainFrame.origin;

    return origin === "null" ? "" : origin;
};

interface TabOptions {
    events: () => PageEvents;
    family: TabFamily;
    profile: string;
    questions: Questions;
}

const watch = (contents: WebContents, { events, family, profile, questions }: TabOptions): Pick<CertificateGuard, "announce"> & { notes: Notes; state: () => PageState } => {
    const notes: Notes = {};
    const { announce, isRefused } = routeCertificates(contents, {
        endOthers: (address) => events().onAccessLost(address),
        family,
        profile,
        questions,
        tell: (text) => {
            notes.error = text;
            events().onChange();
        },
    });
    const state = (): PageState => {
        const question = questions.current();
        const site = siteOf(contents);
        const isAccepted = siteAccess.certificateOf(profile, site) !== undefined;
        const accepted = isAccepted ? "accepted" : undefined;
        const certificate = isRefused() ? "refused" : accepted;

        return {
            access: siteAccess.mediaOf(profile, site),
            canGoBack: contents.navigationHistory.canGoBack(),
            canGoForward: contents.navigationHistory.canGoForward(),
            ...(certificate !== undefined && { certificate }),
            ...notes,
            loading: contents.isLoadingMainFrame(),
            ...(question !== undefined && { question }),
            site,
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
    /** A frame of an agent's page is read like the page: it shows no debugger or database either. */
    const mayFrame = (page: string, raw: string): boolean => {
        const url = URL.parse(raw);

        return allowsFrameNavigation(page, raw) && (mayEnterLocal || url === null || !isServicePort(url));
    };

    contents.on("will-navigate", (event) => {
        if (!allowsNavigation(contents.getURL(), event.url, mayEnterLocal)) {
            event.preventDefault();
        }
    });
    /** The address each frame was last sent to: the one that answers with a redirect, which is not the page still on screen. */
    const askedOf = new Map<number, string>();

    contents.on("will-redirect", (event) => {
        const page = contents.getURL();
        const frame = event.isMainFrame ? MAIN_FRAME : event.frame?.frameTreeNodeId;
        const sender = (frame === undefined ? undefined : askedOf.get(frame)) ?? page;
        const allowed = event.isMainFrame
            ? allowsNavigation(sender, event.url, mayEnterLocal)
            : mayFrame(page, event.url) && mayFrame(sender, event.url);

        if (!allowed) {
            event.preventDefault();
        } else if (frame !== undefined) {
            askedOf.set(frame, event.url);
        }
    });
    contents.on("will-frame-navigate", (event) => {
        if (!event.isMainFrame && !mayFrame(contents.getURL(), event.url)) {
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
    contents.on("did-start-navigation", (details) => {
        const frame = details.isMainFrame ? MAIN_FRAME : details.frame?.frameTreeNodeId;

        if (frame !== undefined && !details.isSameDocument) {
            askedOf.set(frame, details.url);
        }

        // Whatever the page before asked for, its answer is no longer for anyone.
        if (!details.isMainFrame || details.isSameDocument) {
            return;
        }

        delete notes.notice;
        questions.withdraw();
    });
    contents.on("found-in-page", (_event, result) => {
        notes.find = { active: result.activeMatchOrdinal, matches: result.matches };
        changed();
    });
    contents.on("did-navigate", () => {
        delete notes.error;
        delete notes.find;
        // What the page before asked after this one was on its way must not stand over it.
        questions.withdraw();
        // Only another page starts afresh: one that merely tried to go somewhere is still the one that was refused.
        questions.reset();

        const asked = askedOf.get(MAIN_FRAME);

        // The frames of the page before are gone.
        askedOf.clear();

        if (asked !== undefined) {
            askedOf.set(MAIN_FRAME, asked);
        }

        changed();
    });
    contents.on("did-navigate-in-page", changed);
    contents.on("page-title-updated", changed);
    contents.on("did-start-loading", changed);
    contents.on("did-stop-loading", changed);
    contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
        // One refused for its certificate says so itself.
        if (code === ABORTED || !isMainFrame || isRefused()) {
            return;
        }

        notes.error = `The page could not be opened (${description === "" ? String(code) : description}).`;
        changed();
    });
    contents.on("render-process-gone", () => {
        notes.error = "The page stopped working. Reload it to try again.";
        changed();
    });
    contents.on("destroyed", () => {
        questions.withdraw();
        events().onClosed();
    });
    contents.on("before-input-event", (event, input) => {
        const plain = isCommand(input) ? SHORTCUTS[input.key.toLowerCase()] : undefined;
        const shortcut = isPointKey(input) ? "point" : plain;

        // Taken from the page and from the app menu, whose Close would hide the whole window.
        if (shortcut !== undefined && input.type === "keyDown") {
            event.preventDefault();
            events().onShortcut(shortcut);
        }
    });

    return { announce, notes, state };
};

/** What Electron tells its own code about a dialog a page opened. Not in its types: the listener below replaces Electron's. */
interface PageDialog {
    dialogType: string;
    frame: { origin: string };
    messageText: string;
}

interface DialogEvents {
    on: ((event: "-cancel-dialogs", listener: () => void) => void) &
        ((event: "-run-dialog", listener: (dialog: PageDialog, answer: (isAccepted: boolean, text: string) => void) => void) => void);
    removeAllListeners: (event: "-run-dialog") => void;
}

/**
 * A page's own dialogs, asked by the panel with the site's name. Electron's listener would show a sheet of the main window, or refuse
 * each one at once (`disableDialogs`, which stays as the answer should Electron ever stop using this event). The page waits meanwhile.
 */
const routeDialogs = (contents: WebContents, questions: Questions): void => {
    const events = contents as unknown as DialogEvents;

    events.removeAllListeners("-run-dialog");
    events.on(
        "-run-dialog",
        guarded(
            async ({ dialogType, frame, messageText }, answer) => {
                const { allow } = await questions.ask({
                    kind: "dialog",
                    message: pageText(messageText),
                    site: frame.origin,
                    type: dialogType === "confirm" ? "confirm" : "alert",
                });

                answer(allow, "");
            },
            // A question that failed still answers: the page's own script waits for it, and a dialog nobody answers freezes the page.
            (_error, _dialog, answer) => {
                answer(false, "");
            },
        ),
    );
    // The frame that opened it is gone.
    events.on("-cancel-dialogs", () => questions.withdraw("dialog"));
};

/** A page behind a user name and password (HTTP authentication). Asked for the page itself and its own server, never for a picture from elsewhere. */
const routeLogins = (contents: WebContents, profile: string, questions: Questions): void => {
    /** The server a login not to be kept was given for: Chromium would go on using it until the app quits. */
    const borrowed: { server?: string } = {};
    const { session } = contents;
    const giveBack = async (): Promise<void> => {
        if (borrowed.server === undefined) {
            return;
        }

        delete borrowed.server;

        try {
            await session.clearAuthCache();
        } catch {
            // It stays until the quit.
        }
    };

    const askLogin = async (event: Electron.Event, details: Electron.AuthenticationResponseDetails, auth: Electron.AuthInfo, callback: (username?: string, password?: string) => void): Promise<void> => {
        event.preventDefault();

        const { firstAuthAttempt: isFirst, isMainFrame, url } = details as typeof details & { firstAuthAttempt?: boolean; isMainFrame?: boolean };
        const server = auth.isProxy ? `${auth.host}:${String(auth.port)}` : originOf(url);

        if (isMainFrame !== true && !auth.isProxy && server !== originOf(contents.getURL())) {
            callback();

            return;
        }

        const kept = siteAccess.login(profile, server, auth.realm);

        if (kept !== undefined && isFirst !== false) {
            callback(kept.username, kept.password);

            return;
        }

        siteAccess.forgetLogin(profile, server, auth.realm);

        const answer = await questions.ask({
            encrypted: !auth.isProxy && server.startsWith("https:") && siteAccess.certificateOf(profile, server) === undefined,
            kind: "login",
            proxy: auth.isProxy,
            realm: pageText(auth.realm).slice(0, 100),
            retry: isFirst === false,
            site: server,
        });

        if (!answer.allow) {
            callback();

            return;
        }

        const login = { password: answer.password ?? "", username: answer.username ?? "" };

        // Before this one is given: clearing drops every login of the profile, this one included.
        if (borrowed.server !== server) {
            await giveBack();
        }

        if (auth.isProxy || answer.remember === true) {
            // A proxy asks for every page: a login to it is good until the quit, which the question says.
            siteAccess.keepLogin(profile, server, auth.realm, login);
        } else {
            borrowed.server = server;
        }

        const { password: secret, username: name } = login;

        callback(name, secret);
    };

    // A question that failed still answers: a page waiting for its login is held until the callback is called, so it is told "none".
    contents.on(
        "login",
        guarded(askLogin, (_error, _event, _details, _auth, callback) => {
            callback();
        }),
    );
    contents.on(
        "did-navigate",
        guarded(async (_event, url: string) => {
            if (originOf(url) !== borrowed.server) {
                await giveBack();
            }
        }),
    );
    contents.once("destroyed", guarded(giveBack));
};

const pagePreferences = (profile: string, downloads: DownloadIo): WebPreferences => {
    return {
        allowRunningInsecureContent: false,
        contextIsolation: true,
        // A shared worker's sockets pass the session's request hook unseen, and could read a server on this computer. The file pickers of a script
        // would open a dialog of the system's for a whole folder, also after an agent's click.
        disableBlinkFeatures: "SharedWorker,FileSystemAccessLocal",
        // The system draws a page's alert as a dialog of the main window with only the page's words in it: it would pass as ours. See `routeDialogs`.
        disableDialogs: true,
        // A page an agent opens must not take the keyboard from what the person is writing.
        focusOnNavigation: profile === PERSON_PROFILE,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        sandbox: true,
        session: profileSession(profile, downloads),
        spellcheck: false,
        webSecurity: true,
        webviewTag: false,
    };
};

const wrap = (view: WebContentsView, profile: string, downloads: DownloadIo, family: TabFamily = new TabFamily()): PageView => {
    const contents = view.webContents;
    let events: PageEvents = SILENT;
    const questions = new Questions(() => events.onChange());
    const { announce, notes, state } = watch(contents, { events: () => events, family, profile, questions });
    const reload = (): void => {
        announce(contents.getURL());
        contents.reload();
    };
    const step = (by: -1 | 1): void => {
        const { navigationHistory } = contents;

        if (!navigationHistory.canGoToOffset(by)) {
            return;
        }

        announce(navigationHistory.getEntryAtIndex(navigationHistory.getActiveIndex() + by).url);
        navigationHistory.goToOffset(by);
    };

    registerPage(contents, {
        ask: async (question) => await questions.ask(question),
        notify: (text) => {
            notes.notice = text;
            events.onChange();
        },
    });
    watchPageErrors(contents, profile);
    routeLogins(contents, profile, questions);
    routeDialogs(contents, questions);

    // WebRTC would otherwise tell a page this computer's local addresses. The session's request hook does not see its traffic.
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.setWindowOpenHandler(({ url }) => {
        // `about:blank` is how a page opens a window it then sends somewhere; that navigation is judged like any other.
        const allowed = url === "" || url === "about:blank" || allowsNavigation(contents.getURL(), url, profile === PERSON_PROFILE);

        const answer = allowed && events.mayOpen();

        if (answer === "here" && parsePageUrl(url) !== undefined) {
            // eslint-disable-next-line unicorn/prefer-await -- the handler has to answer now; `did-fail-load` says why a load failed
            contents.loadURL(url).catch(() => {});
        }

        if (answer !== true) {
            return { action: "deny" };
        }

        return {
            action: "allow",
            // The new page keeps its opener (sign-in windows report back through it) and becomes a tab of the same profile.
            createWindow: (options) => {
                // Electron hands the new page's contents over here; its types leave the field out.
                const { webContents } = options as { webContents?: WebContents };
                const child = wrap(new WebContentsView({ webContents, webPreferences: pagePreferences(profile, downloads) }), profile, downloads, family);

                events.onOpened(child);

                return child.contents;
            },
            // Closing a tab, or putting it away, must not take the tabs opened from it along.
            outlivesOpener: true,
        };
    });

    return {
        answer: (questionId, answer) => questions.answer(questionId, answer),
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
                    step(-1);
                    break;
                }
                case "forward": {
                    step(1);
                    break;
                }
                case "reload": {
                    reload();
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
            announce(url.href);

            try {
                await contents.loadURL(url.href);
            } catch {
                // `did-fail-load` has said why; a load replaced by another one is no failure.
            }
        },
        restart: () => {
            if (contents.isCrashed()) {
                return reload;
            }

            // A reload before the end has been reported is lost.
            contents.once("render-process-gone", () => {
                setImmediate(() => {
                    if (!contents.isDestroyed()) {
                        reload();
                    }
                });
            });

            return () => {
                if (!contents.isCrashed()) {
                    contents.forcefullyCrashRenderer();
                }
            };
        },
        search: (text, forward) => {
            if (text === "") {
                delete notes.find;
                contents.stopFindInPage("keepSelection");
                events.onChange();
            } else {
                contents.findInPage(text, { forward });
            }
        },
        state,
        view,
    };
};

export const openPage = (profile: string, downloads: DownloadIo): PageView =>
    wrap(new WebContentsView({ webPreferences: pagePreferences(profile, downloads) }), profile, downloads);
