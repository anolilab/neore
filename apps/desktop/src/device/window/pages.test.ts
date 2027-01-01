// @vitest-environment jsdom

/** The pages of the device window, on its real page: what a narrow and a wide window show, where the keyboard goes, and what a search leaves. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (name: string): string => readFileSync(path.join(import.meta.dirname, name), "utf8");
const html = read("device.html");
const css = read("device.css");

const WIDTH = /const WIDE = "(?<query>[^"]+)"/u;

const media = { listeners: new Set<() => void>(), matches: false };

const get = <Found extends HTMLElement>(selector: string): Found => {
    const found = document.querySelector<Found>(selector);

    if (found === null) {
        throw new Error(`no ${selector}`);
    }

    return found;
};

const isShown = (selector: string): boolean => get(selector).closest("[hidden]") === null;
const pagesShown = (): string[] => [...document.querySelectorAll(".page")].filter((page) => page.closest("[hidden]") === null).map((page) => page.id);
/** Whether one stands before the other in reading order. */
const isBefore = (first: string, second: string): boolean => {
    const all = [...document.querySelectorAll("*")];

    return all.indexOf(get(first)) < all.indexOf(get(second));
};
const click = (selector: string): void => {
    get(selector).click();
};
const resize = (isWide: boolean): void => {
    media.matches = isWide;

    for (const listener of media.listeners) {
        listener();
    }
};
const find = (words: string): void => {
    get<HTMLInputElement>("#find").value = words;
    get("#find").dispatchEvent(new Event("input", { bubbles: true }));
};
const foundLabels = (): (string | undefined)[] =>
    [...document.querySelectorAll(".block:not(.not-found)")]
        .filter((block) => block.closest("[hidden]") === null)
        .map((block) => block.querySelector("label, h3")?.textContent.replaceAll(/\s+/gu, " ").trim());

/** The page as it opens, in a window of that width. */
const open = async (isWide: boolean): Promise<typeof import("./pages")> => {
    vi.resetModules();
    media.listeners.clear();
    media.matches = isWide;
    document.body.innerHTML = html.slice(html.indexOf("<body>") + "<body>".length, html.indexOf("</body>"));
    document.body.className = "";

    const pages = await import("./pages");

    pages.initPages();

    return pages;
};

describe("the pages of the device window", () => {
    beforeEach(() => {
        vi.stubGlobal("matchMedia", (query: string) => {
            return {
                addEventListener: (_name: string, listener: () => void) => media.listeners.add(listener),
                get matches() {
                    return media.matches;
                },
                media: query,
            };
        });
        vi.stubGlobal("scrollTo", vi.fn());
    });

    it("opens a narrow window on what runs, with the way to the other pages under it", async () => {
        await open(false);

        expect(document.body.dataset.page).toBe("home");
        expect(document.body.classList).toContain("at-home");
        expect(pagesShown()).toEqual(["page-agents"]);
        expect(isShown("#pages") && isShown("#settings-head")).toBe(true);
        // The reading order is the order on screen.
        expect(isBefore("#page-agents", "#pages")).toBe(true);
    });

    it("shows one page at a time there, and takes the keyboard to it and back", async () => {
        await open(false);
        click("#nav-permissions");

        expect(document.body.dataset.page).toBe("permissions");
        expect(pagesShown()).toEqual(["page-permissions"]);
        expect(isShown("#pages") || isShown("#settings-head")).toBe(false);
        expect(document.activeElement?.id).toBe("page-permissions-heading");

        click("#back");

        expect(document.body.dataset.page).toBe("home");
        expect(document.activeElement?.id).toBe("nav-permissions");

        click("#open-agents");
        expect(document.body.classList).not.toContain("at-home");
        click("#back");
        expect(document.activeElement?.id).toBe("open-agents");
    });

    it("keeps the list beside the open page in a wide window, and keeps the page when the width changes", async () => {
        await open(true);

        expect(document.body.dataset.page).toBe("agents");
        expect(isBefore("#pages", "#content")).toBe(true);

        get("#nav-folders").focus();
        click("#nav-folders");

        expect(pagesShown()).toEqual(["page-folders"]);
        expect(isShown("#pages")).toBe(true);
        expect(isShown("#back")).toBe(false);
        expect([...document.querySelectorAll("[aria-current]")].map(({ id }) => id)).toEqual(["nav-folders"]);
        expect(document.activeElement?.id).toBe("nav-folders");

        resize(false);
        expect(pagesShown()).toEqual(["page-folders"]);
        expect(isShown("#back")).toBe(true);
    });

    it("opens a chat as a page with a way back in both widths", async () => {
        const { isPageOpen, openPage } = await open(true);

        openPage("session");

        expect(isPageOpen("session")).toBe(true);
        expect(isShown("#back")).toBe(true);
        expect(get("#nav-agents").getAttribute("aria-current")).toBe("page");
        expect(document.activeElement?.id).toBe("page-session-heading");
    });

    it("keeps what waits for an answer above every page", async () => {
        await open(false);
        get("#acp-requests").hidden = false;

        for (const page of ["folders", "permissions", "servers", "activity"]) {
            click(`#nav-${page}`);
            expect(isShown("#acp-requests")).toBe(true);
            click("#back");
        }
    });

    it("finds a setting by any of its words, unfolds the text that has them, and folds it again", async () => {
        await open(false);
        find("fingerprint  SECURE enclave");

        expect(foundLabels()).toEqual(["Let coding agents on this computer ask for my password"]);
        expect(get<HTMLDetailsElement>("#sudo-touch-id-box details").open).toBe(true);
        expect(get("#find-status").textContent).toBe("1 found.");
        expect(isShown("#pages")).toBe(false);

        // The heading the window had before says it too.
        find("starts from api keys");
        expect(foundLabels()).toEqual(["Let my API keys start agents and write to them"]);

        find("zebra crossing");
        expect(foundLabels()).toEqual([]);
        expect(isShown("#find-none")).toBe(true);

        find("");
        expect(isShown("#find-none")).toBe(false);
        expect(document.querySelectorAll(".not-found")).toHaveLength(0);
        expect(get<HTMLDetailsElement>("#sudo-touch-id-box details").open).toBe(false);
        expect(document.body.dataset.page).toBe("home");
    });

    it.each(["without me", "schedule", "task", "unattended", "webhook"])("finds the switch for runs without the person by “%s”", async (words) => {
        await open(false);
        find(words);

        expect(foundLabels()).toContain("Agents");
        expect(isShown("#acp-agents")).toBe(true);
    });

    it("keeps the search, and the way out of it, when the window gets narrow under it", async () => {
        await open(true);
        click("#nav-folders");
        find("fingerprint");
        resize(false);

        expect(isShown("#find")).toBe(true);
        expect(foundLabels()).toEqual(["Let coding agents on this computer ask for my password"]);

        find("");
        expect(pagesShown()).toEqual(["page-folders"]);
        expect(isShown("#back")).toBe(true);
    });

    it("counts the switches this computer shows", async () => {
        const { switchesOn } = await open(false);
        const { all } = switchesOn("permissions");

        get<HTMLInputElement>("#ssh-agent").checked = true;
        get("#browser-more").hidden = false;

        expect(switchesOn("permissions")).toEqual({ all: all + 2, on: 1 });
    });

    it("says what is set on a page, and that an agent waits", async () => {
        const { setPageNote } = await open(false);

        const note = get("#nav-agents-note");

        setPageNote("agents", "1 question for you", true);
        expect([note.textContent, note.classList.contains("waits")]).toEqual(["1 question for you", true]);
        setPageNote("agents", "None running");
        expect([note.textContent, note.classList.contains("waits")]).toEqual(["None running", false]);
    });
});

describe("the page an agent or a test reads", () => {
    it("has what sets a folder up under the coding agents, where the apps send people", async () => {
        await open(true);

        expect(get("#page-agents-heading").textContent).toBe("Coding agents");
        expect(["#acp-folders", "#acp-setup", "#acp-cleanup"].map((id) => get(id).closest(".page")?.id)).toEqual(["page-agents", "page-agents", "page-agents"]);
    });

    it("names every control, and every switch says what it is", async () => {
        await open(false);

        const unnamed = [...document.querySelectorAll<HTMLInputElement>("input, select, textarea")].filter(
            (control) => (control.labels?.length ?? 0) === 0 && !control.hasAttribute("aria-label"),
        );

        expect(unnamed.map(({ id }) => id)).toEqual([]);

        const switches = [...document.querySelectorAll<HTMLInputElement>(".page input[type=checkbox]")];
        /** Whether one of the texts the switch is described by is the one that unfolds under it. */
        const hasWholeText = (control: HTMLInputElement): boolean =>
            (control.getAttribute("aria-describedby") ?? "").split(" ").some((id) => get(`#${id}`).closest("details") !== null);

        expect(switches.filter((control) => control.getAttribute("role") !== "switch").map(({ id }) => id)).toEqual([]);
        // The sandbox says what it does and how it stands above and under its switch, always in sight.
        expect(switches.filter((control) => !hasWholeText(control)).map(({ id }) => id)).toEqual(["require-sandbox"]);
    });

    it("changes to the wide layout where the style sheet does", () => {
        const width = WIDTH.exec(read("pages.ts"))?.groups?.query;

        expect(css).toContain(`@media ${width ?? "?"} {`);
    });
});
