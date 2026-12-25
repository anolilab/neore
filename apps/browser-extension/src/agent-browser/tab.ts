/** The agent's own tab: one per chat, opened here and never one the person opened (`docs/agents/extension-agent-browser.md`, rules 5 and 6). */
import type { PageAnswer, PageCommand } from "./page-agent";
import { pageAgent } from "./page-agent";
import { siteOf } from "./sites";
import { modeOf } from "./store";

const KEY = "neore.agentTabs";
const LOAD_MS = 20_000;
const POLL_MS = 150;

/** A page often goes on drawing, or is sent on by a script, right after it has loaded. */
const SETTLE_MS = 600;

const wait = async (ms: number): Promise<void> => {
    await new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};

/** The tabs by chat, in `storage.session`: a panel that is opened again finds them, and they are forgotten with the browser. */
const readTabs = async (): Promise<Record<string, number>> => {
    const stored = await chrome.storage.session.get(KEY);

    return (stored[KEY] as Record<string, number> | undefined) ?? {};
};

const saveTab = async (thread: string, tab: number | undefined): Promise<void> => {
    await navigator.locks.request(KEY, async () => {
        const tabs = await readTabs();
        const others = Object.fromEntries(Object.entries(tabs).filter(([known]) => known !== thread));

        await chrome.storage.session.set({ [KEY]: tab === undefined ? others : { ...others, [thread]: tab } });
    });
};

const findTab = async (thread: string): Promise<chrome.tabs.Tab | undefined> => {
    const tabs = await readTabs();
    const id = tabs[thread];

    if (id === undefined) {
        return undefined;
    }

    try {
        return await chrome.tabs.get(id);
    } catch {
        await saveTab(thread, undefined);

        return undefined;
    }
};

/** Waits until the tab has loaded and stands still. */
const settle = async (id: number, aborted: AbortSignal): Promise<void> => {
    const until = Date.now() + LOAD_MS;
    let quietSince = Date.now();

    while (Date.now() < until && !aborted.aborted) {
        const { status } = await chrome.tabs.get(id);

        if (status !== "complete") {
            quietSince = Date.now();
        } else if (Date.now() - quietSince >= SETTLE_MS) {
            return;
        }

        await wait(POLL_MS);
    }
};

/** The page in the agent's tab, on a site that is allowed now. */
export interface AgentPage {
    host: string;
    mode: "ask" | "read";
    tab: number;
    url: URL;
}

/**
 * The chat's page as the browser says it is. The address is the browser's own and is there only while the site's host permission is, so a page that left for
 * another site has none.
 */
export const pageOf = async (thread: string): Promise<AgentPage | { refused: string }> => {
    const tab = await findTab(thread);

    if (tab?.id === undefined) {
        return { refused: "No page is open. Open one first." };
    }

    const site = tab.url === undefined ? undefined : siteOf(tab.url);
    const mode = site !== undefined && "host" in site ? await modeOf(site.host) : undefined;

    return site !== undefined && "host" in site && mode !== undefined
        ? { host: site.host, mode, tab: tab.id, url: site.url }
        : { refused: "The page left the sites the user allowed, so it was not read. Open a page of an allowed site." };
};

/**
 * A click in the panel, “Allow” among them, would count as the person's click in the page for a few seconds, and let it open windows. It is over before the
 * page hears of anything.
 */
const outlastClick = async (aborted: AbortSignal): Promise<void> => {
    while (navigator.userActivation?.isActive && !aborted.aborted) {
        await wait(POLL_MS);
    }
};

/** Does something with the agent's tab, and closes what its page opens meanwhile. */
const guarded = async <T>(tab: number, work: () => Promise<T>): Promise<T> => {
    const close = ({ id, openerTabId }: chrome.tabs.Tab) => {
        if (openerTabId === tab && id !== undefined) {
            void chrome.tabs.remove(id);
        }
    };

    chrome.tabs.onCreated.addListener(close);

    try {
        return await work();
    } finally {
        chrome.tabs.onCreated.removeListener(close);
    }
};

/** Opens the address in the chat's tab, behind the one the person is in. */
export const openIn = async (thread: string, url: URL, aborted: AbortSignal): Promise<void> => {
    await outlastClick(aborted);

    if (aborted.aborted) {
        return;
    }

    const known = await findTab(thread);

    if (aborted.aborted) {
        return;
    }

    const tab = known?.id === undefined ? await chrome.tabs.create({ active: false, url: url.href }) : await chrome.tabs.update(known.id, { url: url.href });
    const id = tab?.id;

    if (id === undefined) {
        throw new Error("no tab");
    }

    await saveTab(thread, id);
    await guarded(id, async () => {
        await settle(id, aborted);
    });
};

export const goBack = async (page: AgentPage, aborted: AbortSignal): Promise<void> => {
    if (aborted.aborted) {
        return;
    }

    await guarded(page.tab, async () => {
        await chrome.tabs.goBack(page.tab);
        await settle(page.tab, aborted);
    });
};

/** Runs one command in the page's main frame, in the extension's own world. */
export const inPage = async (page: AgentPage, command: PageCommand, aborted: AbortSignal): Promise<PageAnswer> => {
    await outlastClick(aborted);

    if (aborted.aborted) {
        return { ok: false, reason: "stale" };
    }

    return await guarded(page.tab, async () => {
        const [answer] = await chrome.scripting.executeScript({
            args: [command],
            func: pageAgent,
            target: { frameIds: [0], tabId: page.tab },
            world: "ISOLATED",
        });

        if (command.do === "step") {
            await settle(page.tab, aborted);
        }

        return (answer?.result as PageAnswer | undefined) ?? { ok: false, reason: "stale" };
    });
};

/** The chat an agent works for right now, for the panels of the other windows. */
const WORKING_KEY = "neore.agentWorking";

export const tellWorking = async (thread: string | undefined): Promise<void> => {
    await (thread === undefined ? chrome.storage.session.remove(WORKING_KEY) : chrome.storage.session.set({ [WORKING_KEY]: thread }));
};

export const onWorking = (listener: (thread: string | undefined) => void): (() => void) => {
    const read = async () => {
        const stored = await chrome.storage.session.get(WORKING_KEY);

        listener(stored[WORKING_KEY] as string | undefined);
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
        if (area === "session" && Object.hasOwn(changes, WORKING_KEY)) {
            void read();
        }
    };

    void read();
    chrome.storage.onChanged.addListener(changed);

    return () => {
        chrome.storage.onChanged.removeListener(changed);
    };
};

export const showTab = async (thread: string): Promise<void> => {
    const tab = await findTab(thread);

    if (tab?.id !== undefined) {
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
    }
};
