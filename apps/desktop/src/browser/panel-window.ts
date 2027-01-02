/**
 * The views of the browser panel in the main window (`index.ts` makes one for each window): the controls, the picker over a pointed-at page, the
 * page on screen and the pages of agents under it, and the room the site is left. Electron's views, windows and pages are passed in.
 */
import path from "node:path";

import type { BrowserWindow, WebContents } from "electron";
import { View, WebContentsView } from "electron";

import { reportLoadFailure } from "../load-failure.js";
import { BROWSER_EVENT } from "./channels.js";
import { isCommand, isPointKey } from "./keys.js";
import type { Box, Size } from "./layout.js";
import type { PageView } from "./page-view.js";
import type { PanelWindow } from "./panel.js";
import { claimKeyboard, followKeyboard, handBackKeyboard, KeyboardTrail, wirePicker } from "./pointing/picker-view.js";

export const WINDOW_DIR = path.join(__dirname, "browser-window");
export const PAGE = path.join(WINDOW_DIR, "browser.html");
const PRELOAD = path.join(WINDOW_DIR, "preload.cjs");

export const PICKER_PAGE = path.join(WINDOW_DIR, "picker.html");
const PICKER_PRELOAD = path.join(WINDOW_DIR, "picker-preload.cjs");

/** In memory (no `persist:` prefix), and its own: the controls load nothing but their own files. */
export const CONTROLS_PARTITION = "browser-controls";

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

export interface PanelKeys {
    onCloseTab: () => void;
    /** The picker's page ended: nothing takes the mouse and the keys in its place. */
    onPickerGone: () => void;
    onPointKey: () => void;
}

export type MainPanelWindow = PanelWindow & {
    closePicker: (isChosen: boolean) => void;
    controls: WebContentsView;
    openPicker: () => void;
    /** The picker's page and its size, while it is there. */
    picker: () => { contents: WebContents; size: Size } | undefined;
};

/** The panel's views in one main window. The site keeps the whole window's surface, so it is told a narrower viewport instead. */
export const createPanelWindow = (win: BrowserWindow, { onCloseTab, onPickerGone, onPointKey }: PanelKeys): MainPanelWindow => {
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
        if (followed.has(contents)) {
            return;
        }

        followed.add(contents);
        followKeyboard(trail, contents, place);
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
