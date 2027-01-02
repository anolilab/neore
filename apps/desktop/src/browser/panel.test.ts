import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentTab } from "./agent/agent-browser";
import { AgentBrowser, agentProfile } from "./agent/agent-browser";
import { agentPanel } from "./agent/agent-panel";
import type { PageEvents, PageState, PageView } from "./page-view";
import type { PanelWindow } from "./panel";
import { BrowserPanel, IDLE_TAB_MS, MAX_TABS } from "./panel";

interface FakePage extends PageView {
    closed: number;
    events: PageEvents;
    loads: string[];
}

const pages: FakePage[] = [];
const clock = { now: 0 };
const stored = { width: 500 };
const size = () => {
    return { height: 800, width: 1200 };
};
const window = { claimKeyboard: vi.fn(), focusAddress: vi.fn(), focusFind: vi.fn(), hide: vi.fn(), show: vi.fn<PanelWindow["show"]>(), size };

const createPage = (): FakePage => {
    const shown: PageState = { access: { camera: false, microphone: false }, canGoBack: true, canGoForward: false, loading: false, site: "", title: "Title", url: "" };
    const page = {
        answer: vi.fn(),
        close: () => {
            page.closed += 1;
            // As Electron does: the contents report their end after a close from either side.
            page.events.onClosed();
        },
        closed: 0,
        contents: {},
        focus: vi.fn(),
        go: vi.fn(),
        listen: (events: PageEvents) => {
            page.events = events;
        },
        load: async (url: URL) => {
            shown.url = url.href;
            shown.site = url.origin;
            page.loads.push(url.href);
            await Promise.resolve();
        },
        loads: [] as string[],
        restart: vi.fn(() => {
            order.push("ready");

            return () => {
                order.push("ended");
            };
        }),
        state: () => shown,
        view: {},
    } as unknown as FakePage;

    pages.push(page);

    return page;
};

const profiles: string[] = [];
const revoked = vi.fn();
const distrusted = vi.fn(async (_profile: string, _origin: string) => {
    order.push("distrusted");
    await Promise.resolve();
});
const closedTabs = vi.fn();
const moved = vi.fn();
const pointedAt = new Set<string>();
const order: string[] = [];
const createPanel = () =>
    new BrowserPanel({
        distrust: distrusted,
        isPointedAt: (id) => pointedAt.has(id),
        now: () => clock.now,
        onChange: () => {},
        onPersonMoved: moved,
        onPoint: () => {},
        onTabClosed: closedTabs,
        openPage: (profile) => {
            profiles.push(profile);

            return createPage();
        },
        revokeAccess: revoked,
        saveWidth: (width) => {
            stored.width = width;
        },
        width: () => stored.width,
        window: () => window,
    });

const onScreen = (): FakePage | undefined => window.show.mock.calls.at(-1)?.[1] as FakePage | undefined;

beforeEach(() => {
    pages.length = 0;
    profiles.length = 0;
    clock.now = 0;
    stored.width = 500;
    pointedAt.clear();
    vi.clearAllMocks();
});

describe("the browser panel", () => {
    it("starts empty with the keyboard in the address field, and makes no page until there is an address", () => {
        const panel = createPanel();

        panel.open();
        expect(window.focusAddress).toHaveBeenCalledOnce();
        expect(pages).toHaveLength(0);

        panel.navigate(panel.view().tabs[0]?.id ?? "", new URL("https://example.com/"));
        expect(onScreen()?.loads).toEqual(["https://example.com/"]);
        // The address is given, so the keyboard goes on in the page.
        expect(onScreen()?.focus).toHaveBeenCalledOnce();
        expect(profiles).toEqual(["person"]);
    });

    it("leaves the site its room, whatever the person drags the edge to", () => {
        const panel = createPanel();

        panel.open();
        panel.resize(5000, false);
        // Kept once the person lets go, not on every move.
        expect(stored.width).toBe(500);
        panel.resize(5000, true);
        expect(stored.width).toBe(780);
        expect(window.show.mock.calls.at(-1)?.[0]).toEqual({
            controls: { height: 84, width: 780, x: 420, y: 0 },
            page: { height: 716, width: 780, x: 420, y: 84 },
            site: { height: 800, width: 420 },
        });
        panel.resize(NaN, true);
        expect(stored.width).toBe(780);
    });

    it("puts away a page nobody looked at for a while and opens it on its address again, but never the one on screen", () => {
        const panel = createPanel();
        const first = panel.newTab(new URL("https://one.example/")) ?? "";

        panel.newTab(new URL("https://two.example/"));
        clock.now = IDLE_TAB_MS;
        panel.sweep();
        expect(pages.map((page) => page.closed)).toEqual([1, 0]);
        expect(panel.view().tabs.map((tab) => tab.url)).toEqual(["https://one.example/", "https://two.example/"]);

        panel.activate(first);
        expect(onScreen()).toBe(pages[2]);
        expect(pages[2]?.loads).toEqual(["https://one.example/"]);
    });

    it("brings the page back when it was put away while the panel was closed", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));
        panel.close();
        clock.now = IDLE_TAB_MS;
        panel.sweep();
        expect(pages[0]?.closed).toBe(1);

        panel.open();
        expect(onScreen()).toBe(pages[1]);
        expect(pages[1]?.loads).toEqual(["https://one.example/"]);
    });

    it("does not put away a page that waits for an answer, and moves the page down for what the controls show", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));
        panel.newTab(new URL("https://two.example/"));
        Object.assign(pages[0]?.state() ?? {}, { question: { id: "q1", kind: "dialog", message: "Hi", site: "https://one.example", type: "alert" } });
        clock.now = IDLE_TAB_MS;
        panel.sweep();
        expect(pages[0]?.closed).toBe(0);

        panel.answer(panel.view().tabs[0]?.id ?? "", "q1", { allow: true });
        expect(pages[0]?.answer).toHaveBeenCalledWith("q1", { allow: true });

        panel.setControlsHeight(200);
        expect(window.show.mock.calls.at(-1)?.[0].page).toEqual({ height: 600, width: 500, x: 700, y: 200 });
        // However much a page writes into its dialog, it keeps the room below it.
        panel.setControlsHeight(9000);
        expect(window.show.mock.calls.at(-1)?.[0].controls.height).toBe(420);
    });

    it("stops every tab of a site when its camera is taken back, and no other site's or profile's", () => {
        const panel = createPanel();
        const id = panel.newTab(new URL("https://meet.example/a")) ?? "";

        panel.newTab(new URL("https://meet.example/b"));
        panel.newTab(new URL("https://other.example/"));
        panel.newTab(new URL("https://meet.example/c"), "agent-a1");
        panel.revokeAccess(id);
        expect(revoked).toHaveBeenCalledWith("person", "https://meet.example");
        expect(pages.map((page) => vi.mocked(page.restart).mock.calls.length)).toEqual([1, 1, 0, 0]);
        // Tabs can share a process: none is ended before all are ready to come back.
        expect(order).toEqual(["ready", "ready", "ended", "ended"]);
    });

    it("ends every tab of an address whose certificate is no longer accepted, once its connections are closed, also when that failed", async () => {
        const panel = createPanel();
        const first = panel.newTab(new URL("https://localhost:8443/a")) ?? "";

        panel.newTab(new URL("https://localhost:8443/b"));
        panel.newTab(new URL("https://localhost:8444/"));
        order.length = 0;
        distrusted.mockImplementationOnce(async () => {
            order.push("distrusted");
            await Promise.reject(new Error("no"));
        });

        await expect(panel.distrust(first)).rejects.toThrow("no");
        expect(distrusted.mock.calls).toEqual([["person", "https://localhost:8443"]]);
        expect(order).toEqual(["distrusted", "ready", "ready", "ended", "ended"]);
        expect(pages.map((page) => vi.mocked(page.restart).mock.calls.length)).toEqual([1, 1, 0]);
    });

    it("ends a window without an address with the site that filled it", async () => {
        const panel = createPanel();
        const first = panel.newTab(new URL("https://localhost:8443/a")) ?? "";
        const blank = createPage();

        pages[0]?.events.onOpened(blank);
        Object.assign(blank.state(), { site: "https://localhost:8443", url: "about:blank" });
        await panel.distrust(first);
        expect(blank.restart).toHaveBeenCalledOnce();
    });

    it("ends the other tabs of a site that lost its camera, and not the one that says so", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://localhost:8443/a"));
        panel.newTab(new URL("https://localhost:8443/b"));
        panel.newTab(new URL("https://localhost:8444/"));
        panel.newTab(new URL("https://localhost:8443/agent"), "agent-a1");
        pages[0]?.events.onAccessLost("https://localhost:8443");
        expect(pages.map((page) => vi.mocked(page.restart).mock.calls.length)).toEqual([0, 1, 0, 0]);
    });

    it("gives an agent a tab beneath the person's, keeps it at work there, and opens its links in place", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://mine.example/"));
        window.focusAddress.mockClear();

        const agent = panel.agentTab(undefined, "agent-a1");

        // The person's page stays on screen, the agent's lies under it, and the keyboard is where it was.
        expect(onScreen()).toBe(pages[0]);
        expect(window.show.mock.calls.at(-1)?.[2]).toEqual([pages[1]]);
        expect(window.focusAddress).not.toHaveBeenCalled();
        expect(pages[1]?.events.mayOpen()).toBe("here");

        expect(panel.agentTab(agent?.id, "agent-a1")?.id).toBe(agent?.id);
        // Another agent does not get that tab, whatever it names.
        expect(panel.agentTab(agent?.id, "agent-b2")?.id).not.toBe(agent?.id);

        panel.markAgent(agent?.id ?? "", { busy: false, held: true });
        expect(pages[1]?.events.mayOpen()).toBe(false);
        panel.closeTab(agent?.id ?? "");
        expect(closedTabs).toHaveBeenCalledWith(agent?.id);
    });

    it("opens for an agent when it was closed, and shows its tab", () => {
        const panel = createPanel();

        panel.agentTab(undefined, "agent-a1");
        expect(panel.view().open).toBe(true);
        expect(onScreen()).toBe(pages[0]);
        expect(window.focusAddress).not.toHaveBeenCalled();
    });

    it("gives a popup a tab of its opener's profile, only for the tab on screen and only while there is room", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"), "agent-a1");

        const opener = pages[0] as FakePage;
        const popup = createPage();

        expect(opener.events.mayOpen()).toBe(true);
        opener.events.onOpened(popup);
        expect(panel.view().tabs.map((tab) => [tab.profile, tab.active])).toEqual([
            ["agent-a1", false],
            ["agent-a1", true],
        ]);
        // The opener is in the background now.
        expect(opener.events.mayOpen()).toBe(false);

        while (panel.view().tabs.length < MAX_TABS) {
            panel.newTab();
        }

        expect(panel.newTab()).toBeUndefined();
        panel.activate(panel.view().tabs[1]?.id ?? "");
        expect(popup.events.mayOpen()).toBe(false);
    });

    it("opens no window of its own for a tab that is pointed at or held", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));
        pointedAt.add(panel.view().tabs[0]?.id ?? "");

        expect(pages[0]?.events.mayOpen()).toBe(false);
    });

    it("opens an agent's link in its own tab although the tab is held, until the person takes the tab over", () => {
        const panel = createPanel();
        const agent = panel.agentTab(undefined, "agent-a1")?.id ?? "";

        pointedAt.add(agent);
        expect(pages[0]?.events.mayOpen()).toBe("here");

        panel.markAgent(agent, { busy: false, held: true });
        expect(pages[0]?.events.mayOpen()).toBe(false);
    });

    it("says when the person moves: what they pick, the address row, reload, back and the shortcuts", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));

        const id = panel.view().tabs[0]?.id ?? "";

        panel.navigate(id, new URL("https://two.example/"));
        panel.go(id, "back");
        pages[0]?.events.onShortcut("reload");
        expect(moved).toHaveBeenCalledTimes(3);
        expect(pages[0]?.go).toHaveBeenLastCalledWith("reload");

        panel.byPerson(() => panel.newTab(new URL("https://three.example/")));
        pages[1]?.events.onShortcut("close-tab");
        expect(moved).toHaveBeenCalledTimes(5);
    });

    it("does not call it the person's doing when a page closes itself", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));
        panel.newTab(new URL("https://two.example/"));
        pages[1]?.events.onClosed();

        expect(moved).not.toHaveBeenCalled();
        expect(window.claimKeyboard).not.toHaveBeenCalled();
    });

    it("gives the controls the keyboard when a held page closes itself, and stays open with a blank tab after the last one", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));

        const id = panel.view().tabs[0]?.id ?? "";

        pointedAt.add(id);
        pages[0]?.events.onClosed();

        expect(panel.view().open).toBe(true);
        expect(panel.view().tabs).toMatchObject([{ active: true, url: "" }]);
        expect(window.hide).not.toHaveBeenCalled();
        expect(window.claimKeyboard).toHaveBeenCalledOnce();
    });

    it("shows the neighbour before a closed tab's page goes, and hides with the last one", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));
        panel.newTab(new URL("https://two.example/"));
        pages[1]?.events.onClosed();
        expect(onScreen()).toBe(pages[0]);
        expect(panel.view().open).toBe(true);

        pages[0]?.events.onShortcut("close-tab");
        expect(pages[0]?.closed).toBe(1);
        expect(panel.view()).toEqual({ open: false, tabs: [] });
        expect(window.hide).toHaveBeenCalledOnce();
    });

    it("closes every page when it is switched off", () => {
        const panel = createPanel();

        panel.newTab(new URL("https://one.example/"));
        panel.newTab(new URL("https://two.example/"));
        panel.closeAll();
        expect(pages.map((page) => page.closed)).toEqual([1, 1]);
        expect(panel.view()).toEqual({ open: false, tabs: [] });
    });
});

describe("the person's tab and an agent", () => {
    /** Every way an agent could name a tab: its own chat's call, a thread that never had one, and the tab's id itself. */
    it("no agent call resolves that tab or its driver, also while the person points at it", async () => {
        const panel = createPanel();
        const mine = panel.newTab(new URL("https://bank.example/")) ?? "";
        const given: string[] = [];
        // As the app wires it (`index.ts`).
        const view = agentPanel(panel, {
            mayShow: () => true,
            tabOf: (id) => {
            given.push(id);

            return {
                driver: { begin: vi.fn(), detach: vi.fn(), document: 1, end: vi.fn(), personWorked: vi.fn() } as unknown as AgentTab["driver"],
                id,
                isAsking: () => false,
                isRefused: () => false,
                load: async () => {},
                url: () => "https://bank.example/",
            };
            },
        });
        const browser = new AgentBrowser(view, { now: () => 0, onProfile: () => {} });

        expect(view.peek(mine)).toBeUndefined();
        // Naming it does not give it: the profile of an agent is never the person's.
        expect(view.show(mine, "person")).toBeUndefined();
        expect(view.show(mine, agentProfile("bot1", "me"))?.id).not.toBe(mine);

        await browser.point(mine, true);
        browser.hold(mine, true);

        const answers = await Promise.all(
            ["browser_read", "browser_act"].map(async (tool) => await browser.answer({ id: 1, input: { steps: [] }, phase: "describe", threadId: mine, tool })),
        );

        expect(answers).toEqual([{ error: "No page is open. Open one first." }, { error: "No page is open. Open one first." }]);

        expect(given).not.toContain(mine);
        expect(panel.view().tabs.find((tab) => tab.id === mine)?.profile).toBe("person");
    });
});
