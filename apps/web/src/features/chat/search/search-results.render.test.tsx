// @vitest-environment jsdom

/**
 * What a search found, from the keyboard and the mouse: the arrows walk it one by one although the app has arrow shortcuts of its own, Enter in the
 * field waits for the answer, and opening a result keeps the search.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatSearch, FoundChat } from "./use-chat-search";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ value }: { value: number }) => <>{value}</>,
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (value: number) => `${String(value)} more` };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({
            children,
            hash,
            params,
            search: _search,
            to: _to,
            ...props
        }: ComponentProps<"a"> & { hash?: string; params: { threadId: string }; search: object; to: string }) => (
            <a {...props} href={`#/chat/${params.threadId}${hash === undefined ? "" : `#${hash}`}`}>
                {children}
            </a>
        ),
    };
});

vi.mock("@/features/projects/hooks/use-projects", () => {
    return { useProjects: () => [] };
});

vi.mock("@/features/chat/thread-list/hooks/use-format-elapsed", () => {
    return { useFormatElapsed: () => () => "1h" };
});

vi.mock("@/features/chat/thread-list/hooks/use-minute-clock", () => {
    return { default: () => 0 };
});

const jumps = vi.hoisted(() => [] as unknown[][]);

vi.mock("@/features/chat/thread/message-list", () => {
    return {
        scrollToMessage: (...jump: unknown[]) => {
            jumps.push(jump);
        },
    };
});

const kept = vi.hoisted(() => [] as string[]);

vi.mock("@/features/chat/thread-list/lib/recent-searches", () => {
    return {
        recordSearch: (query: string) => {
            kept.push(query);
        },
    };
});

const answer = vi.hoisted(() => {
    return { search: undefined as unknown };
});

vi.mock("./use-chat-search", () => {
    return { useChatSearch: () => answer.search };
});

const { default: SearchResults } = await import("./search-results");
const { useThreadListUIStore } = await import("@/features/chat/thread-list/stores/thread-list-ui-store");

const chat = (id: string, messages: string[] = []): FoundChat => {
    return {
        _id: id,
        archived: false,
        createdAt: 0,
        messages: messages.map((text, index) => {
            return { _id: `${id}-${String(index)}`, order: index, stepOrder: 2, text };
        }),
        title: id,
    };
};

const part = (query: string, chats: FoundChat[]): ChatSearch["chats"] => {
    return { chats, hasMore: false, isError: false, isPending: false, query };
};

const found = (query: string, chats: FoundChat[], messages: FoundChat[] = [], isLoading = false): ChatSearch => {
    return { chats: part(query, chats), isLoading, messages: part(query, messages), retry: () => {} };
};

const onLeaveUp = vi.fn();
const onOpened = vi.fn();

const Page = ({ children }: { children?: ReactNode }) => (
    <>
        <input aria-label="Search" data-search-input="" />
        <SearchResults asked="launch" onLeaveUp={onLeaveUp} onOpened={onOpened} query="launch" />
        {children}
    </>
);

/** A result by what it says; its name has the time in it too. */
const link = (text: string) => screen.getByRole("link", { name: (name) => name.includes(text) });

describe("SearchResults", () => {
    beforeEach(() => {
        jumps.length = 0;
        kept.length = 0;
        onLeaveUp.mockClear();
        onOpened.mockClear();
        useThreadListUIStore.getState().reset();
        answer.search = found("launch", [chat("One"), chat("Two"), chat("Three")]);
        // jsdom follows no link; the clicks are only looked at.
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    it("walks the results one by one, and the app's own arrow shortcuts never see the key", async () => {
        const appShortcut = vi.fn();

        // Where the app listens (`KeyboardShortcutsManager`): a second move for the same key press would skip every other result.
        document.addEventListener("keydown", appShortcut);
        render(<Page />);
        act(() => link("One").focus());
        await userEvent.keyboard("{ArrowDown}");

        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(link("Two"));

        await userEvent.keyboard("{ArrowDown}{ArrowUp}{ArrowUp}");

        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(link("One"));
        expect(onLeaveUp).not.toHaveBeenCalled();

        await userEvent.keyboard("{ArrowUp}");

        expect(onLeaveUp).toHaveBeenCalledTimes(1);
        expect(appShortcut).not.toHaveBeenCalled();

        document.removeEventListener("keydown", appShortcut);
    });

    it("waits with the focus until the answer to what is typed is there", () => {
        answer.search = found("lau", [chat("Old")], [], true);

        const { rerender } = render(<Page />);

        act(() => screen.getByRole("textbox").focus());
        act(() => useThreadListUIStore.getState().setEnteringResults(true));

        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(screen.getByRole("textbox"));

        answer.search = found("launch", [chat("New")]);
        rerender(<Page />);

        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(link("New"));
        expect(useThreadListUIStore.getState().isEnteringResults).toBe(false);
    });

    it("leaves the focus where the person went while the answer was on its way", () => {
        answer.search = found("lau", [], [], true);

        const page = (
            <Page>
                <button type="button">Elsewhere</button>
            </Page>
        );
        const { rerender } = render(page);

        act(() => useThreadListUIStore.getState().setEnteringResults(true));
        act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
        answer.search = found("launch", [chat("New")]);
        rerender(
            <Page>
                <button type="button">Elsewhere</button>
            </Page>,
        );

        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Elsewhere" }));
    });

    it("keeps the search when a result is opened here, and when the middle button opens it in a new tab", async () => {
        const user = userEvent.setup();

        render(<Page />);
        await user.click(link("One"));

        expect(kept).toStrictEqual(["launch"]);
        expect(onOpened).toHaveBeenCalledTimes(1);

        await user.pointer({ keys: "[MouseMiddle]", target: link("Two") });

        expect(kept).toStrictEqual(["launch", "launch"]);
        expect(onOpened).toHaveBeenCalledTimes(1);

        await user.pointer({ keys: "[MouseRight]", target: link("Two") });

        expect(kept).toHaveLength(2);
    });

    it("opens a message at its place, in this tab and in another", async () => {
        const user = userEvent.setup();

        answer.search = found("launch", [], [chat("One", ["the launch"])]);
        render(<Page />);

        // The place too: a later step of an answer is shown inside the first one, and its id alone is not found.
        expect(link("the launch").getAttribute("href")).toContain("message-One-0@0.2");

        await user.click(link("the launch"));

        expect(jumps).toStrictEqual([["One-0", { position: { order: 0, stepOrder: 2 }, threadId: "One" }]]);
    });

    it("shows the rest of a chat's matches and goes on with the first of them", async () => {
        const user = userEvent.setup();

        answer.search = found("launch", [], [chat("One", ["launch a", "launch b", "launch c", "launch d", "launch e"])]);
        render(<Page />);
        await user.click(screen.getByRole("button", { name: "Show 2 more" }));

        // eslint-disable-next-line testing-library/no-node-access -- where the focus is
        expect(document.activeElement).toBe(link("launch d"));
    });

    it("names the search its part answered when nothing was found", async () => {
        const user = userEvent.setup();

        // Titles have answered the new search, the messages still show the one before.
        answer.search = { ...found("zeppelin", [], [], true), messages: { ...part("launch", []), isError: true } };
        render(<Page />);
        await user.click(screen.getByRole("button", { name: (name) => name.startsWith("Chats") }));

        expect(screen.getByText("Nothing found for “zeppelin”.")).toBeTruthy();
    });
});
