// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { focusThreadListEntry, focusThreadSearch, hasThreadSearchTarget } from "./thread-search-target";

// jsdom has no layout: a test says which elements are drawn by giving them a client rect.
const drawn = (element: HTMLElement): void => {
    Object.defineProperty(element, "getClientRects", { configurable: true, value: () => [{}] });
};

const PHONE_PAGE = `
    <aside data-slot="sidebar" data-state="expanded"><button data-new-thread="" id="rail-new" type="button">rail</button></aside>
    <div id="sheet"><input data-search-input="" id="sheet-search" /><button data-new-thread="" id="sheet-new" type="button">sheet</button></div>
`;

describe("thread search target", () => {
    beforeEach(() => {
        document.body.innerHTML = PHONE_PAGE;
    });

    afterEach(() => {
        document.body.replaceChildren();
        delete (HTMLElement.prototype as { checkVisibility?: unknown }).checkVisibility;
    });

    describe("without checkVisibility", () => {
        beforeEach(() => {
            Object.defineProperty(HTMLElement.prototype, "checkVisibility", { configurable: true, value: undefined });
        });

        it("skips the hidden rail button and lands on the visible sheet button", () => {
            drawn(document.querySelector<HTMLElement>("#sheet-new") as HTMLElement);

            expect(focusThreadListEntry()).toBe(true);
            expect(document.activeElement?.id).toBe("sheet-new");
        });

        it("finds nothing while no match is drawn", () => {
            expect(focusThreadListEntry()).toBe(false);
            expect(hasThreadSearchTarget()).toBe(false);
        });

        it("skips a match inside a hidden ancestor", () => {
            for (const element of document.querySelectorAll<HTMLElement>("[data-new-thread]")) {
                drawn(element);
            }

            (document.querySelector("#rail-new")?.parentElement as HTMLElement).hidden = true;

            expect(focusThreadListEntry()).toBe(true);
            expect(document.activeElement?.id).toBe("sheet-new");
        });

        it("opens the search where a button stands for the field, as in a phone's sheet", () => {
            const opener = document.createElement("button");
            const onClick = vi.fn();

            opener.dataset.searchOpener = "";
            opener.addEventListener("click", onClick);
            document.querySelector("#sheet")?.appendChild(opener);

            expect(hasThreadSearchTarget()).toBe(false);

            drawn(opener);

            expect(hasThreadSearchTarget()).toBe(true);
            expect(focusThreadSearch()).toBe(true);
            expect(onClick).toHaveBeenCalledTimes(1);
        });

        it("focuses the search field once it is drawn", () => {
            drawn(document.querySelector<HTMLElement>("#sheet-search") as HTMLElement);

            expect(hasThreadSearchTarget()).toBe(true);
            expect(focusThreadSearch()).toBe(true);
            expect(document.activeElement?.id).toBe("sheet-search");
        });
    });

    describe("with checkVisibility", () => {
        it("takes its answer, skipping the match it calls hidden", () => {
            Object.defineProperty(HTMLElement.prototype, "checkVisibility", {
                configurable: true,
                value: function value(this: HTMLElement) {
                    // eslint-disable-next-line unicorn/no-this-outside-of-class -- a method stub on the prototype, called with the element as `this`
                    return this.id !== "rail-new";
                },
            });

            expect(focusThreadListEntry()).toBe(true);
            expect(document.activeElement?.id).toBe("sheet-new");
        });
    });
});
