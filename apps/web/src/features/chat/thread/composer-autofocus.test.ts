import { createMemoryHistory } from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/* eslint-disable testing-library/no-node-access -- a plain page: where the focus is on it is what is under test */
import { mayComposerTakeFocus, noteChatOpened, watchComposerAutofocus } from "./composer-autofocus";

const PAGE = `
    <a href="#chat">A chat</a>
    <input aria-label="Search" />
    <button type="button">Sort</button>
    <div role="menu"><button type="button">Newest first</button></div>
    <div data-closed role="dialog"><input aria-label="Palette" /></div>
`;

const at = (selector: string): HTMLElement => document.querySelector<HTMLElement>(selector) as HTMLElement;

describe(mayComposerTakeFocus, () => {
    let history = createMemoryHistory({ initialEntries: ["/chat/a"] });
    let stop = () => {};

    beforeEach(() => {
        document.body.innerHTML = PAGE;
        history = createMemoryHistory({ initialEntries: ["/chat/a"] });
        stop = watchComposerAutofocus(history);
    });

    afterEach(() => {
        stop();
        document.body.replaceChildren();
    });

    it("may on a page where nothing holds the focus, whatever was pressed", async () => {
        expect(mayComposerTakeFocus()).toBe(true);

        await userEvent.keyboard("a");

        expect(mayComposerTakeFocus()).toBe(true);
    });

    it("may after a chat was opened by a link, by a key from inside a field, and by going back", async () => {
        await userEvent.click(at("a"));
        history.push("/chat/b");
        expect(document.activeElement).toBe(at("a"));
        expect(mayComposerTakeFocus()).toBe(true);

        await userEvent.click(at("[aria-label=Search]"));
        await userEvent.keyboard("{Control>}{Shift>}o");
        history.push("/chat");
        await userEvent.keyboard("{/Shift}{/Control}");
        expect(mayComposerTakeFocus()).toBe(true);

        await userEvent.type(at("[aria-label=Search]"), "plan");
        history.back();
        expect(mayComposerTakeFocus()).toBe(true);
    });

    it("may after a tab was closed, which replaces the entry and leaves the focus on the next tab", async () => {
        await userEvent.click(at("button"));
        noteChatOpened();
        history.replace("/chat/b");

        expect(document.activeElement).toBe(at("button"));
        expect(mayComposerTakeFocus()).toBe(true);
    });

    it("may not once the person went on to something else", async () => {
        history.push("/chat/b");
        await userEvent.click(at("[aria-label=Search]"));
        expect(mayComposerTakeFocus()).toBe(false);

        history.push("/chat/c");
        await userEvent.tab();
        expect(mayComposerTakeFocus()).toBe(false);
    });

    it.each([
        ["a redirect", () => history.replace("/chat/last")],
        [
            "a push that comes late",
            () => {
                history.push("/chat/fork");
            },
        ],
        [
            "a change of the address on the same page",
            () => {
                history.push("/chat/a?settings=true");
            },
        ],
    ])("may not take it from a field the person types in, on %s", async (_name, move) => {
        await userEvent.type(at("[aria-label=Search]"), "plan");
        move();

        expect(mayComposerTakeFocus()).toBe(false);
    });

    it("may not take it from an open menu, but may from a dialog that is closing", () => {
        history.push("/chat/b");
        at("[role=menu] button").focus();
        expect(mayComposerTakeFocus()).toBe(false);

        at("[aria-label=Palette]").focus();
        expect(mayComposerTakeFocus()).toBe(true);
    });
});
