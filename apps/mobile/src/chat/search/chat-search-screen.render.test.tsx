// @vitest-environment jsdom

/**
 * The chat search screen over the real offline cache: what an empty field offers, when a search is asked and kept, and that an answer
 * to an older query never shows. Only the native views, the navigator and the server's client are replaced.
 */
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthValue } from "@/auth/auth-state";
import { AuthContext } from "@/auth/auth-state";
import type { OfflineCache } from "@/offline/cache";
import { createOfflineCache } from "@/offline/cache";
import type { OfflineValue } from "@/offline/offline-context";
import { OfflineContext } from "@/offline/offline-context";
import { createTestDatabase } from "@/offline/test-database";

import { ChatSearchScreen } from "./chat-search-screen";
import { SEARCH_DEBOUNCE_MS } from "./use-chat-search";

const harness = vi.hoisted(() => {
    return { query: vi.fn(async (..._args: unknown[]): Promise<unknown> => null) };
});

// eslint-disable-next-line no-restricted-syntax -- `getClient` reads the app's config and builds the real client, which a test must not
vi.mock(import("@/lib/lunora"), () => {
    const client = { query: harness.query };

    return { getClient: () => client } as never;
});

// eslint-disable-next-line no-restricted-syntax -- the native views cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    FlatList: ({
        data,
        keyExtractor,
        ListHeaderComponent,
        renderItem,
    }: {
        data: unknown[];
        keyExtractor: (item: unknown) => string;
        ListHeaderComponent?: ReactNode;
        renderItem: (info: { item: unknown }) => ReactNode;
    }) => (
            <ul>
                {ListHeaderComponent}
                {data.map((item) => <li key={keyExtractor(item)}>{renderItem({ item })}</li>)}
            </ul>
    ),
    Pressable: ({ accessibilityLabel, children, onPress }: { accessibilityLabel?: string; children: ReactNode; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} onClick={onPress} type="button">
                {children}
            </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    TextInput: ({ onChangeText, onSubmitEditing, value }: { onChangeText: (text: string) => void; onSubmitEditing: () => void; value: string }) => (
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    onSubmitEditing();
                }}
            >
                <input onChange={(event) => onChangeText(event.target.value)} value={value} />
            </form>
    ),
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator
vi.mock(import("expo-router"), () => ({
    Link: ({ children, href, onPress }: { children: ReactNode; href: string; onPress?: () => void }) => (
            <div data-href={href} onClick={onPress} role="presentation">
                {children}
            </div>
    ),
} as never));

const AUTH = { hasToken: true, status: "signed-in", user: { id: "u1" } } as AuthValue;

const found = (...titles: string[]) => {
    return {
        page: titles.map((title) => {
            return { _id: `id-${title}`, status: "finish", title };
        }),
    };
};

describe("ChatSearchScreen", () => {
    let container: HTMLDivElement;
    let root: Root;
    let cache: OfflineCache;
    let database: ReturnType<typeof createTestDatabase>;
    let isOffline: boolean;

    /** Lets the cache's queue and a settled read reach the screen. */
    const settle = async () => {
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
    };
    const show = async () => {
        const offline = { cache: cache.forOwner("u1"), isChecking: false, isOffline, refreshTick: 0, reportRead: () => {} } as unknown as OfflineValue;

        const screen = createElement(OfflineContext, { value: offline }, createElement(ChatSearchScreen));

        act(() => {
            root.render(createElement(AuthContext, { value: AUTH }, screen));
        });
        await settle();
    };
    const type = (text: string) => {
        const input = container.querySelector("input");

        act(() => {
            // React listens for the native setter's change, which assigning `value` on the element would hide from it.
            Reflect.set(HTMLInputElement.prototype, "value", text, input);
            input?.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };
    const pause = async () => {
        await act(async () => {
            await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
        });
    };
    const press = async (name: string) => {
        const button = [...container.querySelectorAll("button")].find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name);

        expect(button, name).toBeDefined();
        act(() => {
            button?.click();
        });
        await settle();
    };
    const kept = async () => {
        const searches = await cache.forOwner("u1").changeRecentSearches((stored) => stored);

        return searches.map((search) => search.query);
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        harness.query.mockReset();
        isOffline = false;
        database = createTestDatabase();
        cache = createOfflineCache(database);
        await cache.bindOwner("u1");
        await cache.forOwner("u1").changeRecentSearches(() => [
            { query: "budget", type: "threads" },
            { query: "launch", type: "threads" },
        ]);
        container = document.createElement("div");
        root = createRoot(container);
        await show();
    });

    afterEach(() => {
        act(() => {
            root.unmount();
        });
        database.close();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("asks once typing pauses, and keeps a search only when it is submitted", async () => {
        harness.query.mockResolvedValue(found("Roadmap 2027"));
        type("road");
        type("roadmap");

        expect(harness.query).not.toHaveBeenCalled();

        await pause();

        expect(harness.query).toHaveBeenCalledTimes(1);
        expect(harness.query.mock.calls[0]?.[1]).toMatchObject({ searchQuery: "roadmap" });
        expect(container.textContent).toContain("Roadmap 2027");
        expect(await kept()).toEqual(["budget", "launch"]);

        act(() => {
            container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
        await settle();

        expect(await kept()).toEqual(["roadmap", "budget", "launch"]);
    });

    it("keeps the search a chat was opened from", async () => {
        harness.query.mockResolvedValue(found("Roadmap 2027"));
        type("road");
        await pause();
        await press("Roadmap 2027");

        expect(await kept()).toEqual(["road", "budget", "launch"]);
    });

    it("runs a past search again and moves it to the top", async () => {
        harness.query.mockResolvedValue(found("Launch plan"));
        await press("launch");
        await pause();

        expect(harness.query.mock.calls[0]?.[1]).toMatchObject({ searchQuery: "launch" });
        expect(container.textContent).toContain("Launch plan");
        expect(await kept()).toEqual(["launch", "budget"]);
    });

    it("removes one past search, or all of them", async () => {
        await press("Remove “budget” from recent searches");

        expect(await kept()).toEqual(["launch"]);
        expect(container.textContent).not.toContain("budget");

        await press("Clear all");

        expect(await kept()).toEqual([]);
        expect(container.textContent).toContain("Finds chats by title and summary.");
    });

    it("never shows the answer to an older query", async () => {
        const first = Promise.withResolvers<unknown>();

        harness.query.mockReturnValueOnce(first.promise);
        harness.query.mockResolvedValueOnce(found("Second"));
        type("first");
        await pause();
        type("second");
        await pause();
        first.resolve(found("First"));
        await settle();

        expect(container.textContent).toContain("Second");
        expect(container.textContent).not.toContain("First");
    });

    it("says that a search failed and asks again on request", async () => {
        harness.query.mockRejectedValueOnce(new Error("refused"));
        harness.query.mockResolvedValueOnce(found());
        type("road");
        await pause();

        expect(container.textContent).toContain("The search failed.");

        await press("Try again");
        await pause();

        expect(container.textContent).toContain("No chats match “road”.");
    });

    it("asks nothing while offline, and says why", async () => {
        isOffline = true;
        await show();
        type("road");
        await pause();

        expect(harness.query).not.toHaveBeenCalled();
        expect(container.textContent).toContain("You are offline. Search needs a connection.");
    });
});
