/**
 * The panel's controls: tabs, address field, width. It reaches the main process only through `window.neoreBrowser`. Titles, addresses
 * and errors come from web pages, so all of it is set as text.
 */
import type { PanelView, TabView } from "../panel";
import type { BrowserControlsApi } from "./api";

const api = (globalThis as unknown as { neoreBrowser: BrowserControlsApi }).neoreBrowser;

const $ = <Found extends HTMLElement>(id: string): Found => {
    const element = document.querySelector<Found>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

const address = $<HTMLInputElement>("address");
const status = $("status");
const buttons = {
    back: $<HTMLButtonElement>("back"),
    external: $<HTMLButtonElement>("external"),
    forward: $<HTMLButtonElement>("forward"),
    reload: $<HTMLButtonElement>("reload"),
};
const edge = $("edge");

/** The keyboard's step on the panel's edge. */
const EDGE_STEP = 32;

const page: { active?: TabView; editing: boolean } = { editing: false };

const show = (text: string, isError = false): void => {
    status.textContent = text;
    status.toggleAttribute("data-error", isError);
};

const nameOf = (tab: TabView): string => {
    if (tab.title !== "") {
        return tab.title;
    }

    return tab.url === "" ? "New tab" : tab.url;
};

interface TabRow {
    box: HTMLElement;
    close: HTMLButtonElement;
    select: HTMLButtonElement;
}

/** Each tab's row is made once and updated in place: a page that keeps changing its title must not take the buttons from under a click. */
const rows = new Map<string, TabRow>();

const createRow = (id: string): TabRow => {
    const box = document.createElement("div");
    const select = document.createElement("button");
    const close = document.createElement("button");

    box.className = "tab";
    // The tablist owns the tab itself; the box around it and its close button is layout only.
    box.setAttribute("role", "presentation");
    select.type = "button";
    select.setAttribute("role", "tab");
    select.addEventListener("click", () => {
        api.activateTab(id);
    });
    close.type = "button";
    close.textContent = "×";
    close.addEventListener("click", () => {
        api.closeTab(id);
    });
    box.append(select, close);

    return { box, close, select };
};

const renderTabs = (tabs: ReadonlyArray<TabView>): void => {
    const known = new Set(tabs.map((tab) => tab.id));

    for (const [id, row] of rows) {
        if (known.has(id)) {
            continue;
        }

        row.box.remove();
        rows.delete(id);
    }

    for (const [index, tab] of tabs.entries()) {
        const row = rows.get(tab.id) ?? createRow(tab.id);
        const list = $("tabs");

        rows.set(tab.id, row);

        if (list.children[index] !== row.box) {
            list.insertBefore(row.box, list.children[index] ?? null);
        }

        row.box.toggleAttribute("data-active", tab.active);
        row.select.setAttribute("aria-selected", String(tab.active));
        row.select.tabIndex = tab.active ? 0 : -1;
        row.select.textContent = `${tab.profile === "person" ? "" : "Agent: "}${nameOf(tab)}`;
        row.select.title = tab.url;
        row.close.setAttribute("aria-label", `Close ${nameOf(tab)}`);
    }
};

const statusOf = (tab: TabView): string => {
    if (tab.loading) {
        return "Loading…";
    }

    return tab.url.startsWith("http://") ? "This connection is not encrypted." : "";
};

const render = (view: PanelView): void => {
    const active = view.tabs.find((tab) => tab.active);

    // Another tab, or another page while nobody is typing: what was typed is not this page's address. A page that keeps changing its
    // address must not take the words from under the person's fingers.
    if (active?.id !== page.active?.id || (active?.url !== page.active?.url && document.activeElement !== address)) {
        page.editing = false;
    }

    page.active = active;
    renderTabs(view.tabs);

    if (!page.editing) {
        address.value = active?.url ?? "";
    }

    buttons.back.disabled = active?.canGoBack !== true;
    buttons.forward.disabled = active?.canGoForward !== true;
    // A first page still on its way has no address yet, and can be stopped.
    buttons.reload.disabled = active === undefined || (active.url === "" && !active.loading);
    buttons.external.disabled = active === undefined || active.url === "";

    const loading = active?.loading === true;

    buttons.reload.textContent = loading ? "×" : "↻";
    buttons.reload.setAttribute("aria-label", loading ? "Stop loading" : "Reload");
    buttons.reload.title = loading ? "Stop loading" : "Reload";
    show(active?.error ?? (active === undefined ? "" : statusOf(active)), active?.error !== undefined);
};

const update = async (): Promise<void> => {
    render(await api.view());
};

const go = (action: "back" | "forward"): void => {
    if (page.active !== undefined) {
        api.go(page.active.id, action);
    }
};

$("new-tab").addEventListener("click", () => {
    api.newTab();
});
$("close-panel").addEventListener("click", () => {
    api.closePanel();
});
buttons.back.addEventListener("click", () => go("back"));
buttons.forward.addEventListener("click", () => go("forward"));
buttons.reload.addEventListener("click", () => {
    if (page.active !== undefined) {
        api.go(page.active.id, page.active.loading ? "stop" : "reload");
    }
});
buttons.external.addEventListener("click", () => {
    if (page.active !== undefined) {
        api.openExternally(page.active.id);
    }
});

$("tabs").addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const tabs = [...document.querySelectorAll<HTMLElement>("[role=tab]")];
    const index = tabs.indexOf(document.activeElement as HTMLElement);

    if (step !== undefined && index !== -1) {
        event.preventDefault();

        const next = tabs[(index + step + tabs.length) % tabs.length];

        next?.focus();
        next?.click();
    }
});

address.addEventListener("input", () => {
    page.editing = true;
});
address.addEventListener("focus", () => address.select());
address.addEventListener("blur", () => {
    page.editing = false;
    address.value = page.active?.url ?? "";
});
address.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") {
        return;
    }

    page.editing = false;
    address.value = page.active?.url ?? "";
    address.select();
});
$("address-row").addEventListener("submit", async (event) => {
    event.preventDefault();

    if (page.active === undefined || address.value.trim() === "") {
        return;
    }

    page.editing = false;

    if (!(await api.navigate(page.active.id, address.value))) {
        page.editing = true;
        show("That is not a web address. The browser panel has no search.", true);
    }
});

// The panel ends at the window's right edge, so its width is the distance from the pointer to that edge.
edge.addEventListener("pointerdown", (event) => edge.setPointerCapture(event.pointerId));
edge.addEventListener("pointermove", (event) => {
    if (edge.hasPointerCapture(event.pointerId)) {
        api.resize(window.innerWidth - event.clientX, false);
    }
});
edge.addEventListener("pointerup", (event) => {
    api.resize(window.innerWidth - event.clientX, true);
});
edge.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: EDGE_STEP, ArrowRight: -EDGE_STEP }[event.key];

    if (step !== undefined) {
        event.preventDefault();
        api.resize(window.innerWidth + step, true);
    }
});

api.onChanged(update);
api.onFocusAddress(() => address.focus());
// eslint-disable-next-line unicorn/prefer-top-level-await -- the page builds as an IIFE, where top-level await does not parse
update();
