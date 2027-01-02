/**
 * The browser panel in the Electron main process: a web browser docked in the main window, for pages the person or an agent opens.
 * Off until the person switches it on in the local device window (`settings.ts`).
 *
 * Its controls are a LOCAL page with its own sandboxed preload and in-memory session, and so is the picker, our view over a page that is
 * pointed at (`pointing/`): each is admitted on its own channels only. A web page in a tab has no preload at all, and lives in its
 * profile's session, never the site's. The site only says that it listens, takes the notes the person handed over and answers with one
 * fixed word (`main.ts`).
 */
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import { app, dialog, ipcMain, nativeImage, session, View, webContents as allContents, WebContentsView } from "electron";

import { showNative } from "../ask-native.js";
import { markAsDownloaded } from "../copy-file.js";
import { guarded } from "../guarded.js";
import { reportLoadFailure } from "../load-failure.js";
import { isOwnFrame } from "../trust.js";
import { addressToUrl, parsePageUrl } from "./address.js";
import type { AgentTab, BrowserQuestion } from "./agent/agent-browser.js";
import { AgentBrowser } from "./agent/agent-browser.js";
import { agentPanel } from "./agent/agent-panel.js";
import { PageDriver } from "./agent/driver.js";
import { BROWSER_CHANNEL, BROWSER_EVENT, GO_ACTIONS, PICKER_CHANNEL, PICKER_EVENT } from "./channels.js";
import type { DownloadIo } from "./downloads.js";
import { clearDownloads } from "./downloads.js";
import type { ImportResult } from "./import/import-cookies.js";
import { CookieImporter, readImportRequest } from "./import/import-cookies.js";
import { clearCookieCopies, readCookies } from "./import/read-cookies.js";
import { readSafeStorage } from "./import/safe-storage.js";
import { cookieSources } from "./import/sources.js";
import { isCommand, isPointKey } from "./keys.js";
import type { Box, Size } from "./layout.js";
import type { PageView } from "./page-view.js";
import { openPage } from "./page-view.js";
import type { PanelWindow } from "./panel.js";
import { BrowserPanel } from "./panel.js";
import type { PageNoteBatch } from "./pointing/notes.js";
import { claimKeyboard, followKeyboard, handBackKeyboard, KeyboardTrail, readPickerPlace, takeKeyboardBack, wirePicker } from "./pointing/picker-view.js";
import type { PointTarget } from "./pointing/pointing.js";
import { Pointing } from "./pointing/pointing.js";
import { labelOf } from "./pointing/spot.js";
import { isProfileId } from "./profile.js";
import type { ProfileView } from "./profiles.js";
import { allDone, clearEveryProfile, clearProfiles, listProfiles } from "./profiles.js";
import { readAnswer } from "./questions.js";
import { develop } from "./recording/develop.js";
import { createPlayer } from "./recording/player.js";
import { Recorder } from "./recording/recorder.js";
import type { RecordingInfo } from "./recording/store.js";
import { isRecordingId, RecordingStore } from "./recording/store.js";
import { profileSession } from "./session.js";
import { createSettingsStore, MAX_AGENTS } from "./settings.js";
import { SignOut } from "./sign-out.js";
import { siteAccess } from "./site-access.js";
import type { ControlsView, PointingView } from "./window/api.js";
import type { PickerState } from "./window/picker-api.js";

const WINDOW_DIR = path.join(__dirname, "browser-window");
const PAGE = path.join(WINDOW_DIR, "browser.html");
const PRELOAD = path.join(WINDOW_DIR, "preload.cjs");
const PICKER_PAGE = path.join(WINDOW_DIR, "picker.html");
const PICKER_PRELOAD = path.join(WINDOW_DIR, "picker-preload.cjs");
/** In memory (no `persist:` prefix), and its own: the controls load nothing but their own files. */
const CONTROLS_PARTITION = "browser-controls";
const SWEEP_MS = 60_000;
const PRUNE_MS = 24 * 60 * 60_000;
const MAX_FIND = 500;

export interface Browser {
    /** Answers a question of the core about an agent's call; undefined for one that takes no answer. */
    agent: (question: BrowserQuestion) => Promise<object | undefined>;
    /** Signs a profile out everywhere and empties it, after the person confirms. `false` when they do not. */
    clearProfile: (profile: unknown) => Promise<boolean>;
    /** Whether the person has switched the panel on. */
    enabled: () => boolean;

    /**
     * The pairing ended or another one is in force: every tab closes, every profile (the person's and each agent's) is signed out and emptied, a login copied
     * from another browser included, the recordings are deleted, and recording is off again. Throws, in words for the person, when anything of it stays.
     */
    forgetPairing: (pairedAs: string | null) => Promise<void>;

    /** Copies the person's login for one site from another browser here, after they confirm; undefined when they do not. */
    importCookies: (request: unknown) => Promise<ImportResult | undefined>;
    /** The browsers a login can be copied from. */
    importSources: () => { id: string; label: string }[];
    /** Whether the site in the main window takes the notes of pointing: the button is shown only then. */
    listenForPageNotes: (isListening: boolean) => void;
    /** Opens a web page in a new tab of the person's profile. `false` when the panel is off, so the caller uses the system browser. */
    open: (url: URL) => boolean;

    /**
     * Written down directly before an unpair, so one the app does not live to finish is made up for at its next start. Answers how to take it back when
     * the unpair does not happen.
     */
    owePairing: () => () => void;
    /** What this computer is paired as at the app's start. Another than the profiles were used under: the app ended between a pairing and its sign-out. */
    ownedBy: (pairedAs: string | null) => void;
    profiles: () => ProfileView[];
    /** What agents did in the panel, for the person to look at. On this computer only. */
    recordings: {
        enabled: () => boolean;
        list: () => Promise<RecordingInfo[]>;
        open: (id: unknown) => Promise<void>;
        remove: (id: unknown) => Promise<void>;
        setEnabled: (enabled: boolean) => void;
        /** Told when a recording was kept or deleted. One listener: the device window's module. */
        watch: (listener: () => void) => void;
    };
    setEnabled: (enabled: boolean) => void;
    /** What the site answers about a batch it took. */
    settlePageNotes: (payload: unknown) => void;
    /** The notes the person put in the message, given out once. */
    takePageNotes: () => PageNoteBatch | undefined;
    toggle: () => Promise<void>;
}

export interface BrowserOptions {
    /** A native question with Cancel as its default. */
    confirm: (question: { accept: string; detail: string; message: string }) => Promise<boolean>;
    /** Shows the main window; the panel opens in it. */
    focusMain: () => void;
    log: (message: string) => void;
    mainWindow: () => BrowserWindow | undefined;
    onEnabledChange: () => void;
    /** Notes wait for the site: gives it the keyboard and tells it. */
    onPageNotes: () => void;
    openExternally: (url: URL) => void;
}

/** A view of one of our own local pages: sandboxed, in the controls' session, which loads its own files alone, and it goes nowhere. */
const localView = (preload: string): WebContentsView => {
    const view = new WebContentsView({
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            partition: CONTROLS_PARTITION,
            preload,
            sandbox: true,
            spellcheck: false,
            webSecurity: true,
            webviewTag: false,
        },
    });
    const { webContents } = view;

    webContents.setWindowOpenHandler(() => {
        return { action: "deny" };
    });
    webContents.on("will-navigate", (event) => event.preventDefault());
    webContents.on("will-redirect", (event) => event.preventDefault());
    webContents.on("will-attach-webview", (event) => event.preventDefault());

    return view;
};

interface PanelKeys {
    onCloseTab: () => void;
    /** The picker's page ended: nothing takes the mouse and the keys in its place. */
    onPickerGone: () => void;
    onPointKey: () => void;
}

type MainPanelWindow = PanelWindow & {
    closePicker: (isChosen: boolean) => void;
    controls: WebContentsView;
    openPicker: () => void;
    /** The picker's page and its size, while it is there. */
    picker: () => { contents: WebContents; size: Size } | undefined;
};

/** The panel's views in one main window. The site keeps the whole window's surface, so it is told a narrower viewport instead. */
const createPanelWindow = (win: BrowserWindow, { onCloseTab, onPickerGone, onPointKey }: PanelKeys): MainPanelWindow => {
    const controls = localView(PRELOAD);
    let picker: WebContentsView | undefined;
    let pageBox: Box | undefined;
    let shown: PageView | undefined;
    const beneath = new Set<PageView>();
    /** Lies between a tab with no page yet and the agents' pages under it, which would otherwise show through. */
    const cover = new View();

    cover.setBackgroundColor("#808080");

    const { webContents } = controls;
    const trail = new KeyboardTrail();
    const followed = new WeakSet<WebContents>();
    /** Each page once: it may come on screen and go under again. */
    const follow = (contents: WebContents, place: "ours" | "page" | "site"): void => {
        if (!followed.has(contents)) {
            followed.add(contents);
            followKeyboard(trail, contents, place);
        }
    };

    follow(win.webContents, "site");
    follow(webContents, "ours");
    webContents.on("before-input-event", (event, input) => {
        if (input.type === "keyDown" && isPointKey(input)) {
            event.preventDefault();
            onPointKey();

            return;
        }

        const key = input.type === "keyDown" && isCommand(input) ? input.key.toLowerCase() : "";

        if (key === "w") {
            // Taken before the app menu, whose Close would hide the whole window.
            event.preventDefault();
            onCloseTab();
        } else if (key === "f") {
            event.preventDefault();
            webContents.send(BROWSER_EVENT.find);
        }
    });
    reportLoadFailure(webContents.loadFile(PAGE), "the browser panel");

    const replace = (page: PageView | undefined): void => {
        if (shown === page) {
            return;
        }

        if (shown !== undefined) {
            win.contentView.removeChildView(shown.view);
        }

        shown = page;

        if (page !== undefined) {
            follow(page.contents, "page");
            win.contentView.addChildView(page.view);
        }
    };

    /** The pages agents work in, under everything else. */
    const setBeneath = (pages: PageView[]): void => {
        for (const page of beneath) {
            if (pages.includes(page)) {
                continue;
            }

            beneath.delete(page);

            // The one that has just come on screen is already where it belongs.
            if (page !== shown) {
                win.contentView.removeChildView(page.view);
            }
        }

        for (const page of pages) {
            if (beneath.has(page)) {
                continue;
            }

            beneath.add(page);
            follow(page.contents, "page");
            win.contentView.addChildView(page.view, 0);
        }
    };

    /** Tells the site how much room it has; undefined gives it the whole window. A site whose process is gone cannot be told: asking crashes the app. */
    const setSiteRoom = (viewSize: Size | undefined): void => {
        const site = win.webContents;

        if (site.isDestroyed() || site.isCrashed()) {
            return;
        }

        if (viewSize === undefined) {
            site.disableDeviceEmulation();
        } else {
            site.enableDeviceEmulation({
                deviceScaleFactor: 0,
                scale: 1,
                screenPosition: "desktop",
                screenSize: { height: 0, width: 0 },
                viewPosition: { x: 0, y: 0 },
                viewSize,
            });
        }
    };

    /** Over the page and everything else in its place, also after the page was put on again. */
    const raisePicker = (): void => {
        if (picker === undefined || pageBox === undefined) {
            return;
        }

        if (win.contentView.children.at(-1) !== picker) {
            win.contentView.addChildView(picker);
        }

        picker.setBounds(pageBox);
    };
    const closePicker = (isChosen: boolean): void => {
        const view = picker;

        picker = undefined;

        if (view === undefined) {
            return;
        }

        handBackKeyboard(win, view.webContents, webContents, isChosen);

        if (!win.isDestroyed()) {
            win.contentView.removeChildView(view);
        }

        view.webContents.close();
    };
    const openPicker = (): void => {
        closePicker(true);

        const view = localView(PICKER_PRELOAD);

        picker = view;
        follow(view.webContents, "ours");
        view.setBackgroundColor("#00000000");
        wirePicker(view.webContents, win, {
            onCloseTab,
            onGone: () => {
                if (picker === view) {
                    onPickerGone();
                }
            },
            onPointKey,
        });
        reportLoadFailure(view.webContents.loadFile(PICKER_PAGE), "the picker");
        raisePicker();
    };

    return {
        claimKeyboard: () => claimKeyboard(win, webContents, trail),
        closePicker,
        controls,
        focusAddress: () => {
            webContents.focus();
            webContents.send(BROWSER_EVENT.focusAddress);
        },
        focusFind: () => {
            webContents.focus();
            webContents.send(BROWSER_EVENT.find);
        },
        hide: () => {
            replace(undefined);
            setBeneath([]);
            win.contentView.removeChildView(cover);
            win.contentView.removeChildView(controls);
            setSiteRoom(undefined);
            win.webContents.focus();
        },
        openPicker,
        picker: () => (picker === undefined || pageBox === undefined ? undefined : { contents: picker.webContents, size: pageBox }),
        show: (layout, page, agentPages) => {
            if (!win.contentView.children.includes(controls)) {
                win.contentView.addChildView(cover);
                win.contentView.addChildView(controls);
            }

            cover.setBounds(layout.page);
            setBeneath(agentPages);

            for (const agentPage of agentPages) {
                agentPage.view.setBounds(layout.page);
            }

            controls.setBounds(layout.controls);
            replace(page);
            page?.view.setBounds(layout.page);
            pageBox = layout.page;
            raisePicker();
            setSiteRoom(layout.site);
        },
        size: () => {
            const [width = 0, height = 0] = win.getContentSize();

            return { height, width };
        },
    };
};

export const createBrowser = (options: BrowserOptions): Browser => {
    const settings = createSettingsStore(path.join(app.getPath("userData"), "browser.json"));
    const pageUrl = pathToFileURL(PAGE).href;
    const pickerUrl = pathToFileURL(PICKER_PAGE).href;
    const assets = `${pathToFileURL(WINDOW_DIR).href}/`;
    let current: { panel: MainPanelWindow; win: BrowserWindow } | undefined;

    const tellControls = (): void => {
        const contents = current?.panel.controls.webContents;

        if (contents !== undefined && !contents.isDestroyed()) {
            contents.send(BROWSER_EVENT.changed);
        }
    };
    const tellPicker = (channel: string, payload?: unknown): void => {
        const contents = current?.panel.picker()?.contents;

        if (contents !== undefined && !contents.isDestroyed()) {
            contents.send(channel, payload);
        }
    };

    const secureControls = (): void => {
        const ses = session.fromPartition(CONTROLS_PARTITION);

        ses.webRequest.onBeforeRequest((details, callback) => {
            callback({ cancel: !details.url.startsWith(assets) || details.url.includes("..") });
        });
        ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        ses.setPermissionCheckHandler(() => false);
    };

    const downloads: DownloadIo = {
        folder: path.join(app.getPath("userData"), "browser-downloads"),
        mark: async (file) => await markAsDownloaded(file, { now: Date.now, platform: process.platform, run: promisify(execFile), writeFile }),
        pickPath: async (name) => {
            const dialogOptions = { defaultPath: path.join(app.getPath("downloads"), name) };
            const { canceled, filePath } =
                current === undefined ? await dialog.showSaveDialog(dialogOptions) : await dialog.showSaveDialog(current.win, dialogOptions);

            return canceled || filePath === "" ? undefined : filePath;
        },
    };

    clearDownloads(downloads.folder);

    const panel = new BrowserPanel({
        distrust: async (profile, origin) => {
            const ses = profileSession(profile, downloads);

            siteAccess.distrustCertificate(profile, origin);
            // A connection that is open would go on serving pages, unasked.
            await Promise.all([ses.clearAuthCache(), ses.closeAllConnections()]);
        },
        isPointedAt: (id): boolean => pointing.isPointedAt(id),
        now: Date.now,
        onChange: () => {
            endPointingIfGone();
            // After it: an end that a changed screen caused holds the page it ended on, and the keys go on to the one shown now.
            pointing.shows(onScreen());
            tellControls();
        },
        onPersonMoved: () => pointing.release(),
        onPoint: () => togglePointing(),
        onTabClosed: (id) => {
            agents.forget(id);
            void recorder.end(id);
        },
        openPage: (profile) => openPage(profile, downloads),
        revokeAccess: (profile, origin) => siteAccess.revokeMedia(profile, origin),
        saveWidth: (width) => settings.update({ width }),
        width: () => settings.get().width,
        window: () => current?.panel,
    });

    const cookieCopies = path.join(app.getPath("userData"), "browser-import");
    const profiles = (): ProfileView[] => listProfiles(app.getPath("userData"), settings.get().agents);
    const profileLabel = (id: string): string => profiles().find((profile) => profile.id === id)?.label ?? id;

    clearCookieCopies(cookieCopies);
    app.on("will-quit", () => {
        clearCookieCopies(cookieCopies);
        clearDownloads(downloads.folder);
    });

    const importer = new CookieImporter({
        confirm: options.confirm,
        now: Date.now,
        profileLabel,
        read: async (source, site) => await readCookies(source, site, { folder: cookieCopies, password: readSafeStorage, platform: process.platform }),
        session: (profile) => profileSession(profile, downloads),
        sources: () => cookieSources({ home: homedir(), platform: process.platform }),
    });

    const listeners = { recordings: (): void => {} };
    const recordings = new RecordingStore(path.join(app.getPath("userData"), "browser-recordings"), Date.now);
    const player = createPlayer(recordings);
    const recorder = new Recorder({
        develop,
        isOn: () => settings.get().enabled && settings.get().record,
        keep: async (recording, pictures) => await recordings.add(recording, pictures),
        log: options.log,
        now: Date.now,
        onKept: () => listeners.recordings(),
    });

    const clearRecordings = async (profile?: string): Promise<void> => {
        recorder.drop(profile);
        await recordings.clear(profile);
        await player.closeGone();
        listeners.recordings();
    };

    const pruneRecordings = async (): Promise<void> => {
        try {
            await recordings.prune();
        } catch {
            options.log("[browser] old recordings could not be deleted");
        }
    };

    void pruneRecordings();
    // An app can run for months.
    setInterval(guarded(pruneRecordings), PRUNE_MS).unref();

    const drivers = new WeakMap<PageView, PageDriver>();
    /** One for each page, whoever drives it: a second one would take the first one's messages from it. */
    const driverOf = (page: PageView): PageDriver => {
        const driver = drivers.get(page) ?? new PageDriver(page.contents);

        drivers.set(page, driver);

        return driver;
    };
    const agentTab = (id: string, page: PageView): AgentTab => {
        return {
            driver: driverOf(page),
            id,
            isAsking: () => page.state().question !== undefined,
            isRefused: () => page.state().certificate === "refused",
            load: async (url) => await page.load(url),
            url: () => page.state().url,
        };
    };
    const agents = new AgentBrowser(
        agentPanel(panel, { mayShow: () => settings.get().enabled && !signOut.isOwed() && attach(), tabOf: agentTab }),
        {
            now: Date.now,
            onProfile: (profile, name) => {
                const { [profile]: before, ...others } = settings.get().agents;

                if (before !== name) {
                    settings.update({ agents: Object.fromEntries([...Object.entries(others), [profile, name]].slice(-MAX_AGENTS)) });
                }
            },
            recorder,
        },
    );

    const pointing = new Pointing({
        agents: async (tab, isOn) => await agents.point(tab, isOn),
        deliver: () => options.onPageNotes(),
        images: nativeImage,
        onChange: () => {
            tellControls();
            tellPicker(PICKER_EVENT.changed);
        },
        onOutline: (outline) => tellPicker(PICKER_EVENT.outline, outline),
        picker: { close: (isChosen) => current?.panel.closePicker(isChosen), open: () => current?.panel.openPicker() },
    });
    /** The page that is pointed at, to tell another one put in its place from it. */
    let pointed: PageView | undefined;
    const watched = new WeakSet<PageView>();

    /** A page that loads, or is gone to from the address row, takes the keyboard: it goes back to our view, with what is half written there. */
    const keepKeyboard = (page: PageView): void => {
        takeKeyboardBack(() => {
            const picker = current?.panel.picker();

            return picker !== undefined && current !== undefined && pointed === page && pointing.tab !== undefined
                ? { picker: picker.contents, window: current.win }
                : undefined;
        });
    };

    const activeTab = () => panel.view().tabs.find((tab) => tab.active);

    /** The page of the tab the panel shows, whatever is in it. */
    const onScreen = (): Pick<PointTarget, "driver" | "tabId"> | undefined => {
        const active = activeTab();
        const page = active === undefined ? undefined : panel.peek(active.id);

        return active === undefined || page === undefined
            ? undefined
            : {
                  get driver() {
                      return driverOf(page);
                  },
                  tabId: active.id,
              };
    };

    /** The tab on screen, when a page with a web address is in it and asks the person nothing. */
    const pointTarget = (): (PointTarget & { page: PageView }) | undefined => {
        const { open, tabs } = panel.view();
        const active = tabs.find((tab) => tab.active);
        const page = active === undefined || !open ? undefined : panel.peek(active.id);

        if (active === undefined || page === undefined || parsePageUrl(active.url) === undefined) {
            return undefined;
        }

        if (active.question !== undefined || active.certificate === "refused" || page.contents.isCrashed()) {
            return undefined;
        }

        return {
            // Only once pointing reads it: the controls ask for a target at every render, and that makes no driver.
            get driver() {
                return driverOf(page);
            },
            isAsking: () => page.state().question !== undefined,
            page,
            tabId: active.id,
            title: () => page.state().title,
            url: () => page.state().url,
            zoom: () => page.contents.getZoomFactor(),
        };
    };

    /** Another tab, a closed panel, a crashed page or one that asks something ends pointing. */
    const endPointingIfGone = (): void => {
        if (pointing.tab === undefined) {
            return;
        }

        const target = pointTarget();

        if (target?.tabId !== pointing.tab || target.page !== pointed) {
            pointing.stop();
        }
    };

    const startPointing = async (): Promise<void> => {
        const target = pointTarget();

        if (target === undefined || signOut.isOwed()) {
            return;
        }

        const { page, tabId } = target;

        pointed = page;

        if (!watched.has(page)) {
            watched.add(page);
            page.contents.on("focus", () => keepKeyboard(page));
            page.contents.on("did-navigate", () => {
                if (pointed === page && pointing.tab !== undefined) {
                    pointing.navigated();
                }
            });
        }

        await pointing.start(target);
        // Told after the start: the tab or the panel may have changed while it waited for an agent.
        endPointingIfGone();
        options.log(`[browser] pointing ${pointing.tab === tabId ? "started" : "did not start"}`);
    };

    /** By Done, Escape, the button or the shortcut: every other end is not the person's, and holds the page's keys back (`Pointing.stop`). */
    const endPointing = (): void => {
        pointing.stop({ isChosen: true });
        current?.panel.controls.webContents.focus();
    };

    const togglePointing = (): void => {
        if (pointing.tab === undefined) {
            void startPointing();
        } else {
            endPointing();
        }
    };

    const pointingView = (): PointingView => {
        const { isSending, isWaiting, message, notes } = pointing.state();
        const active = activeTab();

        return {
            isActive: pointing.tab !== undefined,
            isAvailable: pointing.listening && !isSending && pointTarget() !== undefined,
            isHeld: active !== undefined && pointing.isHeld(active.id),
            isSending,
            isSupported: pointing.listening,
            isWaiting,
            message,
            notes: notes.length,
        };
    };

    const pickerState = (): PickerState => {
        const { card, isSending, message, notes } = pointing.state();

        return {
            ...(card !== undefined && {
                card: {
                    ...card.picture,
                    id: card.id,
                    note: "",
                    place: card.place,
                    words: [
                        `${card.spot.kind === "area" ? "An area in " : ""}${labelOf(card.spot)}`,
                        card.spot.path,
                        card.spot.frameSite === undefined ? "" : `In a frame of ${card.spot.frameSite}`,
                        card.page.address,
                    ].filter((words) => words !== ""),
                },
            }),
            isSending,
            message,
            notes: notes.map(({ id, note, picture }) => {
                return { ...picture, id, note };
            }),
        };
    };

    const signOut = new SignOut({
        clear: async (signal) => {
            // Before the tabs close, which would keep what was being recorded.
            const recordingsGone = clearRecordings();

            pointing.shutDown(() => panel.closeAll(), { isKeepingNotes: true });

            await allDone([
                recordingsGone,
                (async () => {
                    await importer.abandon();
                    signal.throwIfAborted();
                    await clearEveryProfile({
                        known: Object.keys(settings.get().agents),
                        pages: () => allContents.getAllWebContents(),
                        sessionOf: (profile) => profileSession(profile, downloads),
                        userData: app.getPath("userData"),
                    });
                    signal.throwIfAborted();
                    // Last, and only once they are empty: the agents' names are the last account's, and recording was its choice.
                    settings.update({ agents: {}, record: false });
                })(),
            ]);
        },
        isOwed: () => settings.get().signOut,
        log: options.log,
        setOwed: (owed) => settings.update({ signOut: owed }),
    });

    const requireEnabled = (): void => {
        if (!settings.get().enabled) {
            throw new Error("switch on the browser panel first");
        }
    };

    const closeActiveTab = (): void => {
        const active = panel.view().tabs.find((tab) => tab.active);

        if (active !== undefined) {
            panel.byPerson(() => panel.closeTab(active.id));
        }
    };

    /** Puts the panel in the main window there is now. False when there is none. */
    const attach = (): boolean => {
        const win = options.mainWindow();

        if (win === undefined || win.isDestroyed()) {
            return false;
        }

        if (current?.win === win) {
            return true;
        }

        const refresh = (): void => {
            if (panel.view().open) {
                panel.refresh();
            }
        };

        // Here and not at the start of the app: while the panel is off, nothing of it exists.
        secureControls();

        const sweeper = setInterval(() => panel.sweep(), SWEEP_MS);

        sweeper.unref();
        current = { panel: createPanelWindow(win, { onCloseTab: closeActiveTab, onPickerGone: () => pointing.stop(), onPointKey: togglePointing }), win };
        win.on("resize", refresh);
        // A new document starts with the window's full width again.
        win.webContents.on("did-navigate", refresh);
        win.on("closed", () => {
            const controls = current?.panel.controls.webContents;

            clearInterval(sweeper);
            pointing.shutDown(
                () => {
                    // After the picker is closed through it.
                    current = undefined;
                    panel.closeAll();
                },
                { isKeepingNotes: true },
            );

            if (controls !== undefined && !controls.isDestroyed()) {
                controls.close();
            }
        });

        return true;
    };

    const ready = (): boolean => {
        if (!settings.get().enabled || signOut.isOwed()) {
            return false;
        }

        options.focusMain();

        return attach();
    };

    const handle = <Result>(channel: string, handler: (...args: unknown[]) => Result): void => {
        ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
            if (!isOwnFrame(event, current?.panel.controls.webContents, pageUrl)) {
                throw new Error("browser: not the panel's controls");
            }

            if (channel !== BROWSER_CHANNEL.view && signOut.isOwed()) {
                throw new Error("browser: the profiles are being signed out");
            }

            return handler(...args);
        });
    };
    const tabId = (value: unknown): string => {
        if (typeof value !== "string") {
            throw new TypeError("browser: a tab id must be text");
        }

        return value;
    };

    handle(BROWSER_CHANNEL.view, (): ControlsView => {
        return { ...panel.view(), pointing: pointingView() };
    });
    handle(BROWSER_CHANNEL.point, async (isOn) => {
        if (isOn !== true) {
            endPointing();
        } else if (pointing.tab === undefined) {
            await startPointing();
        }
    });
    handle(BROWSER_CHANNEL.notesHandOver, () => pointing.handOver());
    handle(BROWSER_CHANNEL.notesDiscard, () => pointing.discard());
    handle(BROWSER_CHANNEL.newTab, () => {
        panel.byPerson(() => panel.newTab());
    });
    handle(BROWSER_CHANNEL.activateTab, (id) => panel.byPerson(() => panel.activate(tabId(id))));
    handle(BROWSER_CHANNEL.closeTab, (id) => panel.byPerson(() => panel.closeTab(tabId(id))));
    handle(BROWSER_CHANNEL.closePanel, () => panel.byPerson(() => panel.close()));
    handle(BROWSER_CHANNEL.go, (id, action) => {
        const known = GO_ACTIONS.find((candidate) => candidate === action);

        if (known !== undefined) {
            panel.go(tabId(id), known);
        }
    });
    handle(BROWSER_CHANNEL.navigate, (id, text) => {
        const url = typeof text === "string" ? addressToUrl(text) : undefined;

        if (url !== undefined) {
            panel.navigate(tabId(id), url);
        }

        return url !== undefined;
    });
    handle(BROWSER_CHANNEL.openExternally, (id) => {
        const url = parsePageUrl(panel.view().tabs.find((tab) => tab.id === tabId(id))?.url ?? "");

        if (url !== undefined) {
            options.openExternally(url);
        }
    });
    handle(BROWSER_CHANNEL.answer, (id, questionId, answer) => panel.answer(tabId(id), tabId(questionId), readAnswer(answer)));
    handle(BROWSER_CHANNEL.hold, (id, isHeld) => agents.hold(tabId(id), isHeld === true));
    handle(BROWSER_CHANNEL.revokeAccess, (id) => panel.revokeAccess(tabId(id)));
    handle(BROWSER_CHANNEL.distrust, async (id) => await panel.distrust(tabId(id)));
    handle(BROWSER_CHANNEL.find, (id, text, forward) => panel.search(tabId(id), tabId(text).slice(0, MAX_FIND), forward !== false));
    handle(BROWSER_CHANNEL.height, (height) => {
        if (typeof height === "number") {
            panel.setControlsHeight(height);
        }
    });
    handle(BROWSER_CHANNEL.resize, (width, isDone) => {
        if (typeof width === "number") {
            panel.resize(width, isDone === true);
        }
    });

    /** As `handle`, for the picker: nobody but it, and the controls are refused here. */
    const handlePicker = <Result>(channel: string, handler: (...args: unknown[]) => Result): void => {
        ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
            if (!isOwnFrame(event, current?.panel.picker()?.contents, pickerUrl)) {
                throw new Error("browser: not the picker");
            }

            if (signOut.isOwed()) {
                throw new Error("browser: the profiles are being signed out");
            }

            return handler(...args);
        });
    };
    const placeOf = (value: unknown): Box | undefined => {
        const picker = current?.panel.picker();

        return picker === undefined ? undefined : readPickerPlace(picker.contents, picker.size, value);
    };

    handlePicker(PICKER_CHANNEL.state, pickerState);
    handlePicker(PICKER_CHANNEL.hover, async (value) => {
        const place = placeOf(value);

        if (place !== undefined) {
            await pointing.hover(place);
        }
    });
    handlePicker(PICKER_CHANNEL.pick, async (value) => {
        const place = placeOf(value);

        if (place !== undefined) {
            await pointing.pick(place);
        }
    });
    handlePicker(PICKER_CHANNEL.wheel, async (dx, dy) => await pointing.wheel(dx, dy));
    handlePicker(PICKER_CHANNEL.save, (id, note) => pointing.save(id, note));
    handlePicker(PICKER_CHANNEL.cancel, (id) => pointing.cancel(id));
    handlePicker(PICKER_CHANNEL.remove, (id) => pointing.remove(id));
    handlePicker(PICKER_CHANNEL.handOver, () => pointing.handOver());
    handlePicker(PICKER_CHANNEL.done, endPointing);

    /** Not a window that blocks the app, which has the rest of an unpair or a start to do. */
    const told = { isOpen: false };
    const tellFailure = async (error: unknown): Promise<void> => {
        if (told.isOpen) {
            return;
        }

        told.isOpen = true;

        try {
            await showNative(undefined, { detail: (error as Error).message, message: "The browser panel was not signed out", type: "error" });
        } finally {
            told.isOpen = false;
        }
    };

    if (signOut.isOwed()) {
        // eslint-disable-next-line unicorn/prefer-await -- the app's start does not wait for it; the panel does
        signOut.settle().catch((error: unknown) => tellFailure(error));
    }

    const forgetPairing = async (pairedAs: string | null): Promise<void> => {
        // The notes are the last account's.
        pointing.clear();
        agents.reset();

        const signedOut = signOut.run();

        // Only once the sign-out is on disk as owed: until then the old pairing there is what the next start goes by.
        if (settings.get().signOut) {
            try {
                settings.update({ pairedAs });
            } catch {
                options.log("[browser] the new pairing could not be written down");
            }
        }

        await signedOut;
    };

    return {
        agent: async (question) => {
            if (question.phase !== "cancel" && settings.get().enabled && signOut.isOwed()) {
                try {
                    await signOut.settle();
                } catch (error) {
                    return { error: (error as Error).message };
                }
            }

            if (question.phase !== "cancel" && !settings.get().enabled) {
                return { error: "The browser panel is switched off on this computer." };
            }

            return await agents.answer(question);
        },
        clearProfile: async (profile) => {
            requireEnabled();

            if (!isProfileId(profile)) {
                throw new TypeError("that is not a profile");
            }

            const label = profileLabel(profile);
            const agreed = await options.confirm({
                accept: "Sign out and clear",
                detail: "Its open tabs close, every site there forgets it, and the recordings made in it are deleted. This cannot be undone.",
                message: `Clear the browser profile “${label}”?`,
            });

            if (agreed) {
                // A note may show a page of it.
                pointing.clear();
                panel.closeProfile(profile);

                try {
                    await clearRecordings(profile);
                } finally {
                    // Signed out in any case.
                    await clearProfiles([{ profile, ses: profileSession(profile, downloads) }], allContents.getAllWebContents());
                }
            }

            return agreed;
        },
        enabled: () => settings.get().enabled,
        forgetPairing,
        importCookies: async (request) => {
            requireEnabled();
            await signOut.settle();

            const result = await importer.run(readImportRequest(request));

            if (result !== undefined) {
                // A count, and no site: a log is read by more people than the window is.
                options.log(`[browser] a login was copied: ${String(result.imported)} cookies`);
            }

            return result;
        },
        importSources: () => importer.sources(),
        listenForPageNotes: (isListening) => pointing.listen(isListening),
        // An address the panel would refuse is the caller's to open elsewhere.
        open: (url) => parsePageUrl(url.href) !== undefined && ready() && panel.newTab(url) !== undefined,
        owePairing: () => signOut.owe(),
        ownedBy: (pairedAs) => {
            const { pairedAs: before } = settings.get();

            if (before === undefined) {
                try {
                    settings.update({ pairedAs });
                } catch {
                    options.log("[browser] whose the profiles are could not be written down");
                }
            } else if (before !== pairedAs) {
                // eslint-disable-next-line unicorn/prefer-await -- as at the start above
                forgetPairing(pairedAs).catch((error: unknown) => tellFailure(error));
            }
        },
        profiles,
        recordings: {
            enabled: () => settings.get().record,
            list: async () => await recordings.list(),
            open: async (id) => {
                if (isRecordingId(id)) {
                    await player.open(id);
                }
            },
            remove: async (id) => {
                if (!isRecordingId(id)) {
                    return;
                }

                await recordings.remove(id);
                await player.closeGone();
                listeners.recordings();
            },
            setEnabled: (enabled) => {
                settings.update({ record: enabled });
                options.log(`[browser] recording was switched ${enabled ? "on" : "off"}`);

                if (!enabled) {
                    void recorder.endAll();
                }
            },
            watch: (listener) => {
                listeners.recordings = listener;
            },
        },
        setEnabled: (enabled) => {
            settings.update({ enabled });

            if (!enabled) {
                pointing.shutDown(() => panel.closeAll());
            }

            options.log(`[browser] the panel was switched ${enabled ? "on" : "off"}`);
            options.onEnabledChange();
        },
        settlePageNotes: (payload) => pointing.settle(payload),
        takePageNotes: () => (signOut.isOwed() ? undefined : pointing.take()),
        toggle: async () => {
            try {
                if (settings.get().enabled) {
                    await signOut.settle();
                }
            } catch (error) {
                void tellFailure(error);

                return;
            }

            if (ready()) {
                panel.byPerson(() => panel.toggle());
            }
        },
    };
};
