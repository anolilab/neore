/**
 * The docked browser panel of the main window: its tabs, which page is on screen, and the room it takes from the site. Electron's
 * views are injected (`PanelWindow`, `openPage`), so every rule here is tested against fakes.
 */
import { randomUUID } from "node:crypto";

import type { AgentMark } from "./agent/agent-browser.js";
import type { Box, Size } from "./layout.js";
import { clampPanelWidth, panelLayout } from "./layout.js";
import type { PageShortcut, PageState, PageView } from "./page-view.js";
import { PERSON_PROFILE } from "./profile.js";
import type { SiteAnswer } from "./questions.js";

export const MAX_TABS = 20;
/** A tab nobody has looked at for this long is put away: its page is closed, and opens again on its address. */
export const IDLE_TAB_MS = 30 * 60_000;

/** The main window as the panel sees it. */
export interface PanelWindow {
    /** Gives the controls the keyboard, on nothing in them, if the window is in front. */
    claimKeyboard: () => void;
    /** Gives the keyboard to the panel's controls, on the address field. */
    focusAddress: () => void;
    /** Opens the find bar. */
    focusFind: () => void;
    hide: () => void;

    /**
     * Puts the controls and a page (or none) on screen, and tells the site how much room is left. The pages agents work in lie under it, out of
     * sight: Chromium takes input only for a page that is in a window.
     */
    show: (layout: { controls: Box; page: Box; site: Size }, page: PageView | undefined, beneath: PageView[]) => void;
    size: () => Size;
}

export interface PanelOptions {
    /** Takes back that an address may be opened in spite of its certificate, and closes the connections to it. */
    distrust: (profile: string, origin: string) => Promise<void>;
    /** A person points at the tab, or its keys are still held back since: it opens no window of its own then. */
    isPointedAt: (tabId: string) => boolean;
    now: () => number;
    onChange: () => void;
    /** The person switched or closed a tab or the panel, or sent a tab somewhere: by the address row, a button or a shortcut. */
    onPersonMoved: () => void;
    /** The person pressed the shortcut for pointing in a tab's page. */
    onPoint: () => void;
    /** A tab is gone, and nothing will be there under its id again. */
    onTabClosed: (id: string) => void;
    openPage: (profile: string) => PageView;
    /** Takes the camera and microphone back from a site. */
    revokeAccess: (profile: string, origin: string) => void;
    /** Keeps the width the person dragged. */
    saveWidth: (width: number) => void;
    width: () => number;
    window: () => PanelWindow | undefined;
}

export interface TabView extends PageState {
    active: boolean;
    /** Set for a tab an agent works in. */
    agent?: AgentMark;
    id: string;
    profile: string;
}

export interface PanelView {
    open: boolean;
    tabs: TabView[];
}

interface Tab {
    agent?: AgentMark;
    id: string;
    /** What the tab showed when its page was put away. */
    last: PageState;
    page?: PageView;
    profile: string;
    seenAt: number;
}

const EMPTY: PageState = { access: { camera: false, microphone: false }, canGoBack: false, canGoForward: false, loading: false, site: "", title: "", url: "" };

/** Closes a tab's page and keeps what is needed to open it again. */
const putAway = (tab: Tab): void => {
    const { page } = tab;

    if (page === undefined) {
        return;
    }

    const { title, url } = page.state();

    Object.assign(tab, { last: { ...EMPTY, title, url }, page: undefined });
    page.close();
};

export class BrowserPanel {
    private activeId: string | undefined;

    private controlsHeight: number | undefined;

    private dragged: number | undefined;

    private isOpen = false;

    private readonly tabs: Tab[] = [];

    public constructor(private readonly options: PanelOptions) {}

    public view(): PanelView {
        return {
            open: this.isOpen,
            tabs: this.tabs.map((tab) => {
                return {
                    ...(tab.page?.state() ?? tab.last),
                    active: tab.id === this.activeId,
                    ...(tab.agent !== undefined && { agent: tab.agent }),
                    id: tab.id,
                    profile: tab.profile,
                };
            }),
        };
    }

    /** Opens the panel. The first time there is nothing to show, so it starts with an empty tab and the keyboard in its address field. */
    public open(): void {
        this.isOpen = true;

        if (this.tabs.length === 0) {
            this.newTab();
        } else {
            // The tab may have been put away while the panel was closed: looking at it brings its page back.
            this.activate(this.activeId ?? this.tabs[0]?.id ?? "");
        }
    }

    public close(): void {
        this.isOpen = false;
        this.touch();
        this.options.window()?.hide();
        this.options.onChange();
    }

    public toggle(): void {
        if (this.isOpen) {
            this.close();
        } else {
            this.open();
        }
    }

    /** Does what the person asked for, which alone gives held keys back to a page. Whatever else changes the screen does not come through here. */
    public byPerson(act: () => void): void {
        act();
        this.options.onPersonMoved();
    }

    /** Opens a tab of the profile and shows it. Undefined when there is no room for another. */
    public newTab(url?: URL, profile: string = PERSON_PROFILE): string | undefined {
        if (this.tabs.length >= MAX_TABS) {
            return undefined;
        }

        const tab: Tab = { id: randomUUID(), last: { ...EMPTY, url: url?.href ?? "" }, profile, seenAt: this.options.now() };

        this.tabs.push(tab);
        this.isOpen = true;
        this.activate(tab.id);

        if (url === undefined) {
            this.options.window()?.focusAddress();
        }

        return tab.id;
    }

    /**
     * The tab an agent works in: the one it had, or a new one of its profile. It comes on screen only when nothing else is there, the
     * person's own tab stays where it is, and the keyboard is not moved. Undefined when there is no room for another tab.
     */
    public agentTab(id: string | undefined, profile: string): { id: string; page: PageView } | undefined {
        if (profile === PERSON_PROFILE) {
            return undefined;
        }

        let tab = id === undefined ? undefined : this.tabs.find((candidate) => candidate.id === id && candidate.profile === profile);

        if (tab === undefined) {
            if (this.tabs.length >= MAX_TABS) {
                return undefined;
            }

            tab = { id: randomUUID(), last: EMPTY, profile, seenAt: this.options.now() };
            this.tabs.push(tab);
        }

        tab.agent ??= { busy: false, held: false };
        tab.seenAt = this.options.now();

        if (tab.page === undefined) {
            const { url } = tab.last;

            this.attach(tab, this.options.openPage(tab.profile));

            // It was put away meanwhile: the agent finds the page it left.
            if (url !== "") {
                this.load(tab, new URL(url));
            }
        }

        if (!this.isOpen || this.active() === undefined) {
            this.isOpen = true;
            this.touch();
            this.activeId = tab.id;
        }

        this.refresh();

        return tab.page === undefined ? undefined : { id: tab.id, page: tab.page };
    }

    /** The page of a tab, if it has one now. Changes nothing. */
    public peek(id: string): PageView | undefined {
        return this.find(id)?.page;
    }

    /** As `peek`, for an agent's use: never the person's own tab, which no call of an agent may reach. */
    public peekAgent(id: string): PageView | undefined {
        const tab = this.find(id);

        return tab === undefined || tab.profile === PERSON_PROFILE ? undefined : tab.page;
    }

    /** What an agent does in its tab now. */
    public markAgent(id: string, mark: AgentMark): void {
        const tab = this.find(id);

        if (tab !== undefined) {
            tab.agent = mark;
            this.refresh();
        }
    }

    public activate(id: string): void {
        const tab = this.find(id);

        if (tab === undefined) {
            return;
        }

        this.touch();
        this.activeId = id;
        tab.seenAt = this.options.now();

        // A tab that was put away, or was made with an address, gets its page when it is first looked at.
        if (tab.page === undefined && tab.last.url !== "") {
            this.load(tab, new URL(tab.last.url));
        }

        this.refresh();
    }

    public navigate(id: string, url: URL): void {
        const tab = this.find(id);

        if (tab !== undefined) {
            this.options.onPersonMoved();
            this.load(tab, url);
            this.refresh();
            // The address is given: the keyboard goes on in the page.
            tab.page?.focus();
        }
    }

    public go(id: string, action: Parameters<PageView["go"]>[0]): void {
        this.options.onPersonMoved();
        this.find(id)?.page?.go(action);
    }

    /** Answers what the tab's page asked. */
    public answer(id: string, questionId: string, answer: SiteAnswer): void {
        this.find(id)?.page?.answer(questionId, answer);
    }

    public search(id: string, text: string, forward: boolean): void {
        const tab = this.find(id);

        tab?.page?.search(text, forward);
    }

    public revokeAccess(id: string): void {
        const site = this.siteOf(id);

        if (site !== undefined) {
            this.options.revokeAccess(site.profile, site.origin);
            this.restartSite(site.profile, site.origin);
        }
    }

    public async distrust(id: string): Promise<void> {
        const site = this.siteOf(id);

        if (site === undefined) {
            return;
        }

        try {
            await this.options.distrust(site.profile, site.origin);
        } finally {
            this.restartSite(site.profile, site.origin);
        }
    }

    /** The controls need more or less room for what they show. */
    public setControlsHeight(height: number): void {
        if (!Number.isFinite(height) || Math.round(height) === this.controlsHeight) {
            return;
        }

        this.controlsHeight = Math.round(height);
        this.refresh();
    }

    public closeTab(id: string): void {
        const index = this.tabs.findIndex((tab) => tab.id === id);
        const [tab] = index === -1 ? [] : this.tabs.splice(index, 1);

        if (tab === undefined) {
            return;
        }

        const { page } = tab;

        tab.page = undefined;
        this.options.onTabClosed(id);

        if (this.activeId === id) {
            this.activeId = undefined;

            const next = this.tabs[Math.min(index, this.tabs.length - 1)];

            if (next === undefined) {
                this.close();
            } else {
                this.activate(next.id);
            }
        }

        // After the next page is on screen, so the window never shows a view whose page is gone.
        page?.close();
        this.options.onChange();
    }

    /** The person drags the panel's edge. The width is kept once they let go. */
    public resize(width: number, isDone: boolean): void {
        const size = this.options.window()?.size();

        if (size === undefined || !this.isOpen || !Number.isFinite(width)) {
            return;
        }

        this.dragged = clampPanelWidth(width, size);

        if (isDone) {
            this.options.saveWidth(this.dragged);
            this.dragged = undefined;
        }

        this.refresh();
    }

    /** Puts everything where it belongs again: the window changed size, or loaded another document. */
    public refresh(): void {
        const window = this.options.window();

        if (window !== undefined && this.isOpen) {
            window.show(panelLayout(window.size(), this.dragged ?? this.options.width(), this.controlsHeight), this.active()?.page, this.agentPages());
        }

        this.options.onChange();
    }

    /** Puts away the pages nobody has looked at for a while. The one on screen stays. */
    public sweep(): void {
        const before = this.options.now() - IDLE_TAB_MS;

        for (const tab of this.tabs) {
            const onScreen = this.isOpen && tab.id === this.activeId;
            // One that waits for the person is not idle: putting it away would answer for them.
            const isAsking = tab.page?.state().question !== undefined;

            if (!onScreen && !isAsking && tab.page !== undefined && tab.seenAt <= before) {
                putAway(tab);
            }
        }
    }

    /** Closes the profile's tabs: what they are signed in with is about to go. */
    public closeProfile(profile: string): void {
        // A copy: closing a tab takes it out of the list.
        const tabs = [...this.tabs];

        for (const tab of tabs) {
            if (tab.profile === profile) {
                this.closeTab(tab.id);
            }
        }
    }

    /** Closes every page: the panel was switched off, or the window is gone. */
    public closeAll(): void {
        const tabs = [...this.tabs];

        this.tabs.length = 0;

        const pages = tabs.flatMap((tab) => tab.page ?? []);

        for (const tab of tabs) {
            this.options.onTabClosed(tab.id);
        }

        this.activeId = undefined;

        if (this.isOpen) {
            this.close();
        }

        for (const page of pages) {
            page.close();
        }
    }

    private siteOf(id: string): { origin: string; profile: string } | undefined {
        const tab = this.find(id);
        const { site: origin = "" } = tab?.page?.state() ?? {};

        return tab === undefined || origin === "" ? undefined : { origin, profile: tab.profile };
    }

    /** Every tab of the site: any of them may hold the camera, or run what its server sent. */
    private restartSite(profile: string, origin: string, except?: Tab): void {
        const ends = this.tabs.flatMap((tab) =>
            tab !== except && tab.page !== undefined && tab.profile === profile && tab.page.state().site === origin ? [tab.page.restart()] : [],
        );

        for (const end of ends) {
            end();
        }
    }

    private agentPages(): PageView[] {
        return this.tabs.flatMap((tab) => (tab.agent === undefined || tab.page === undefined || tab.id === this.activeId ? [] : [tab.page]));
    }

    private active(): Tab | undefined {
        return this.activeId === undefined ? undefined : this.find(this.activeId);
    }

    private find(id: string): Tab | undefined {
        return this.tabs.find((tab) => tab.id === id);
    }

    /** The tab on screen was looked at until now. */
    private touch(): void {
        const tab = this.active();

        if (tab !== undefined) {
            tab.seenAt = this.options.now();
        }
    }

    private load(tab: Tab, url: URL): void {
        if (tab.page === undefined) {
            this.attach(tab, this.options.openPage(tab.profile));
        }

        // Never rejects (`page-view.ts`): a failure is the tab's own state.
        // eslint-disable-next-line unicorn/prefer-await -- not awaited: the tab shows its progress
        tab.page?.load(url).catch(() => {});
    }

    private attach(tab: Tab, page: PageView): void {
        // eslint-disable-next-line no-param-reassign -- the tab is the panel's own record
        tab.page = page;
        page.listen({
            mayOpen: () => {
                // While the agent has the tab, a link that wants a window of its own opens in the one tab it works in.
                if (tab.agent !== undefined && !tab.agent.held) {
                    return "here";
                }

                // A window of its own would take the front, and what the person is still typing would be its.
                return !this.options.isPointedAt(tab.id) && this.isOpen && tab.id === this.activeId && this.tabs.length < MAX_TABS;
            },
            onAccessLost: (site) => this.restartSite(tab.profile, site, tab),
            onChange: () => this.options.onChange(),
            onClosed: () => {
                // Not for a page the panel closed itself: that one is no longer the tab's.
                if (tab.page !== page) {
                    return;
                }

                const isPointedAt = this.options.isPointedAt(tab.id);

                // With no tab left the panel would close and give the keyboard to the app for good.
                if (isPointedAt && this.tabs.length === 1) {
                    this.tabs.push({ id: randomUUID(), last: EMPTY, profile: PERSON_PROFILE, seenAt: this.options.now() });
                }

                this.closeTab(tab.id);

                if (isPointedAt) {
                    this.options.window()?.claimKeyboard();
                }
            },
            onOpened: (opened) => {
                const child: Tab = { id: randomUUID(), last: EMPTY, profile: tab.profile, seenAt: this.options.now() };

                this.tabs.splice(this.tabs.indexOf(tab) + 1, 0, child);
                this.attach(child, opened);
                this.activate(child.id);
            },
            onShortcut: (shortcut) => this.shortcut(tab, shortcut),
        });
    }

    private shortcut(tab: Tab, shortcut: PageShortcut): void {
        switch (shortcut) {
            case "close-tab": {
                this.byPerson(() => this.closeTab(tab.id));
                break;
            }
            case "find": {
                this.options.window()?.focusFind();
                break;
            }
            case "focus-address": {
                this.options.window()?.focusAddress();
                break;
            }
            case "point": {
                this.options.onPoint();
                break;
            }
            default: {
                this.go(tab.id, "reload");
                break;
            }
        }
    }
}
