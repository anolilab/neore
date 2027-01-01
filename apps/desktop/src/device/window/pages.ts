/**
 * The pages of the device window. A narrow window opens on the first page, with what runs and the way to the other pages, and shows one page at a
 * time; a wide one keeps the list of pages beside the open one. The page is never part of the address: main answers this window only at the exact
 * address of its file. `document.body.dataset.page` says which page is open, for a test or an agent that reads the window.
 */
import { $ } from "./dom";

const PAGES = ["agents", "folders", "permissions", "servers", "activity", "session"] as const;

export type PageName = (typeof PAGES)[number];

/** `home` is the first page of a narrow window: the coding agents, without what sets them up. */
type Place = PageName | "home";

const WIDE = "(min-width: 700px)";
const WHITESPACE = /\s+/u;

const state: {
    /** The details a search opened, closed again when it ends. */
    opened: HTMLDetailsElement[];
    page: Place;
    words: string[];
} = { opened: [], page: "home", words: [] };

const wide = matchMedia(WIDE);

const hasWords = (text: string): boolean => {
    const lower = text.toLowerCase();

    return state.words.every((word) => lower.includes(word));
};

/** Unfolds the texts of a found setting that have the words. */
const unfold = (block: HTMLElement): void => {
    const closed = [...block.querySelectorAll("details")].filter((details) => !details.open && hasWords(details.textContent));

    for (const details of closed) {
        details.open = true;
        state.opened.push(details);
    }
};

/** Ends what the last search left: nothing filtered out, and the texts it unfolded folded again. */
const clearFound = (): void => {
    for (const details of state.opened) {
        details.open = false;
    }

    state.opened = [];

    for (const block of document.querySelectorAll(".not-found")) {
        block.classList.remove("not-found");
    }
};

/** Shows only the settings that have the words, on all pages at once. A chat is no setting. */
const showFound = (): number => {
    let count = 0;

    for (const name of PAGES) {
        const page = $(`page-${name}`);
        const blocks = [...page.querySelectorAll<HTMLElement>(".block:not([hidden])")];
        const found = name === "session" ? [] : blocks.filter((block) => hasWords(`${block.textContent} ${block.dataset.also ?? ""}`));

        for (const block of blocks) {
            block.classList.toggle("not-found", !found.includes(block));
        }

        for (const block of found) {
            unfold(block);
        }

        page.hidden = found.length === 0;
        count += found.length;
    }

    return count;
};

/** In reading order: in a wide window before the pages, which it stands beside; in a narrow one after what runs. Moving it would drop the focus of a control in it. */
const placeNav = (): void => {
    const nav = $("pages");
    const focused = document.activeElement;

    if (wide.matches) {
        $("settings-head").after(nav);
    } else {
        $("page-agents").after(nav);
    }

    if (focused instanceof HTMLElement && nav.contains(focused)) {
        focused.focus();
    }
};

const markCurrent = (nav: HTMLElement, current: PageName, isBeside: boolean): void => {
    for (const button of nav.querySelectorAll<HTMLElement>("[data-page]")) {
        button.ariaCurrent = isBeside && button.dataset.page === current ? "page" : null;
    }
};

const render = (): void => {
    const isSearching = state.words.length > 0;
    const isFirst = !wide.matches && state.page === "home";
    const open: PageName = state.page === "home" ? "agents" : state.page;
    const nav = $("pages");

    document.body.classList.toggle("at-home", isFirst && !isSearching);
    document.body.dataset.page = isFirst ? "home" : open;
    // A chat belongs to the agents.
    markCurrent(nav, open === "session" ? "agents" : open, wide.matches && !isSearching);
    // The search stays with what it found, on whichever page it began.
    $("settings-head").hidden = !wide.matches && !isFirst && !isSearching;
    nav.hidden = !wide.matches && (isSearching || !isFirst);
    $("back").hidden = isSearching || isFirst || (wide.matches && open !== "session");

    for (const name of PAGES) {
        $(`page-${name}`).hidden = name !== open;
    }

    clearFound();

    const count = isSearching ? showFound() : 0;

    $("find-none").hidden = !isSearching || count > 0;
    $("find-status").textContent = isSearching ? `${String(count)} found.` : "";
};

/** What takes the keyboard on the way back to the first page: what the page was opened from. */
const wayTo = (page: Place): HTMLElement => {
    // A chat is opened from its row, and the agents from a button of their own on the first page.
    const ways: Partial<Record<Place, string>> = { ...!wide.matches && { agents: "#open-agents" }, session: "#acp-sessions button" };

    return document.querySelector<HTMLElement>(ways[page] ?? `#nav-${page}`) ?? $("settings-heading");
};

/** Opens a page and takes the keyboard to its heading, unless the list it was picked from is still there. */
export const openPage = (page: Place): void => {
    const from = state.page;

    state.page = page;
    state.words = [];
    $<HTMLInputElement>("find").value = "";
    // What the last page said is not about this one.
    $("settings-status").textContent = "";
    $("acp-notice").textContent = "";
    render();
    window.scrollTo({ top: 0 });

    if (page === "home") {
        wayTo(from).focus();
    } else if (page === "session" || !wide.matches) {
        $(`page-${page}-heading`).focus();
    }
};

export const isPageOpen = (page: PageName): boolean => state.page === page;

/** The line under a page's name in the list: what is set there, or what waits. */
export const setPageNote = (page: Exclude<PageName, "session">, text: string, isWaiting = false): void => {
    const note = $(`nav-${page}-note`);

    note.textContent = text;
    note.classList.toggle("waits", isWaiting);
};

/** How many of a page's switches are on, of those this computer shows. */
export const switchesOn = (page: PageName): { all: number; on: number } => {
    const switches = [...$(`page-${page}`).querySelectorAll<HTMLInputElement>("input[role=switch]")].filter((input) => input.closest("[hidden]:not(.page)") === null);

    return { all: switches.length, on: switches.filter((input) => input.checked).length };
};

export const initPages = (): void => {
    for (const button of $("pages").querySelectorAll<HTMLElement>("[data-page]")) {
        button.addEventListener("click", () => {
            openPage(button.dataset.page as PageName);
        });
    }

    $("open-agents").addEventListener("click", () => {
        openPage("agents");
    });
    $("back").addEventListener("click", () => {
        openPage("home");
    });
    $("find").addEventListener("input", (event) => {
        state.words = (event.target as HTMLInputElement).value.toLowerCase().split(WHITESPACE).filter(Boolean);
        render();
    });
    wide.addEventListener("change", () => {
        placeNav();
        render();
    });
    placeNav();
    render();
};
