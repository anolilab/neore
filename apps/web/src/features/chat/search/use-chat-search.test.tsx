// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SEARCH_DEBOUNCE_MS, useAskedQuery, useChatSearch } from "./use-chat-search";

interface Asked {
    answer: (page: object[], isDone?: boolean) => void;
    fail: () => void;
    kind: "messages" | "titles";
    query: string;
}

const asked = vi.hoisted(() => [] as Asked[]);

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: null };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const ask = async (kind: Asked["kind"], query: string) =>
        await new Promise<object>((resolve, reject) => {
            asked.push({ answer: (page, isDone = true) => resolve({ isDone, page }), fail: () => reject(new Error("search failed")), kind, query });
        });
    const search = (kind: Asked["kind"]) => {
        return {
            queryOptions: (args: typeof skipToken | { searchQuery: string }) => {
                if (args === skipToken) {
                    return { queryFn: skipToken, queryKey: [kind, "skip"] };
                }

                return {
                    queryFn: async () => await ask(kind, args.searchQuery),
                    queryKey: [kind, args],
                };
            },
        };
    };

    return {
        useCRPC: () => {
            return { chat: { functions: { searchMessages: search("messages"), searchThreads: search("titles") } } };
        },
    };
});

const wait = async (ms: number) => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

const start = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

    return renderHook(({ query }) => useChatSearch(query, useAskedQuery(query)), { initialProps: { query: "" }, wrapper });
};

const chat = (id: string, extra: object = {}) => {
    return { _creationTime: 1, _id: id, title: id, ...extra };
};

const answer = async (kind: Asked["kind"], query: string, page: object[], isDone?: boolean) => {
    asked.find((ask) => ask.kind === kind && ask.query === query)?.answer(page, isDone);
    await wait(0);
};

const found = (text: string) => {
    return { relevantMessages: [{ _id: `m-${text}`, order: 1, stepOrder: 0, text }] };
};

describe("useChatSearch", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        asked.length = 0;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("asks nothing before anything is typed, then for titles and messages once per pause", async () => {
        const { rerender } = start();

        await wait(1000);
        expect(asked).toStrictEqual([]);

        for (const query of ["l", "la", "lau", "launch"]) {
            rerender({ query });
            await wait(40);
        }

        await wait(SEARCH_DEBOUNCE_MS);
        expect(asked.map(({ kind, query }) => `${kind} ${query}`)).toStrictEqual(["titles launch", "messages launch"]);
    });

    it("shows each answer as it comes, and keeps the messages with the search they answer while the next one runs", async () => {
        const { rerender, result } = start();

        rerender({ query: "launch" });
        await wait(SEARCH_DEBOUNCE_MS);
        await answer("titles", "launch", [chat("a")]);

        expect(result.current.chats.chats.map(({ _id }) => _id)).toStrictEqual(["a"]);
        expect(result.current.messages.isPending).toBe(true);

        await answer("messages", "launch", [chat("b", found("the launch"))]);
        expect(result.current).toMatchObject({ isLoading: false, messages: { query: "launch" } });

        rerender({ query: "launch day" });
        await wait(SEARCH_DEBOUNCE_MS);
        expect(result.current).toMatchObject({ chats: { query: "launch" }, isLoading: true, messages: { query: "launch" } });
        expect(result.current.messages.chats[0]?.messages[0]?.text).toBe("the launch");

        await answer("titles", "launch day", []);
        expect(result.current).toMatchObject({ chats: { chats: [], query: "launch day" }, messages: { query: "launch" } });

        await answer("messages", "launch day", [chat("c", found("launch day"))]);
        expect(result.current.messages.query).toBe("launch day");
        expect(result.current.messages.chats.map(({ _id }) => _id)).toStrictEqual(["c"]);
    });

    it("keeps what one search found when the other fails, and says when the server has more", async () => {
        const { rerender, result } = start();

        rerender({ query: "launch" });
        await wait(SEARCH_DEBOUNCE_MS);
        asked.find(({ kind }) => kind === "messages")?.fail();
        await answer("titles", "launch", [chat("a")], false);

        expect(result.current.messages.isError).toBe(true);
        expect(result.current.chats).toMatchObject({ hasMore: true, isError: false });
        expect(result.current.chats.chats).toHaveLength(1);
    });

    it("names what a chat is linked to, and leaves out a chat whose matches have no text", async () => {
        const { rerender, result } = start();

        rerender({ query: "42" });
        await wait(SEARCH_DEBOUNCE_MS);
        await answer("titles", "42", [
            chat("pull", { linkedPullRequest: { number: 42, repository: "octo/hello" } }),
            chat("issue", { linkedIssue: "octo/hello#42" }),
            chat("tracker", { linkedIssue: "ENG-42" }),
        ]);
        await answer("messages", "42", [chat("empty", { relevantMessages: [{ _id: "m", order: 1, stepOrder: 0, text: " " }] })]);

        expect(result.current.chats.chats.map(({ linked }) => linked?.name)).toStrictEqual(["#42", "#42", "ENG-42"]);
        expect(result.current.messages.chats).toStrictEqual([]);
    });
});
