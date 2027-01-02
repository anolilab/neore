// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NEXT_WAITING_CHAT_EVENT } from "../lib/next-waiting-chat";
import NextWaitingChat from "./next-waiting-chat";

const harness = vi.hoisted(() => {
    return { openChat: vi.fn(), pathname: "/chat", reads: 0, showInfo: vi.fn(), waiting: [] as string[] };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        useRouter: () => {
            return { state: { location: { pathname: harness.pathname } } };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    composite: {
                        getThreadListData: {
                            queryOptions: () => {
                                return { queryKey: ["list"] };
                            },
                        },
                    },
                },
            };
        },
    };
});
// Opening, the split view's pane included, is `use-open-chat`'s.
vi.mock("@/features/chat/split/use-open-chat", () => {
    return { useOpenChatInMainView: () => harness.openChat };
});
vi.mock("@/lib/toast", () => {
    return { showInfo: harness.showInfo };
});
// The list's own rules are tested with the list (`use-thread-groups.test.tsx`).
vi.mock("./waiting-chats-read", () => {
    const WaitingChatsRead = ({ onRead }: { onRead: (ids: string[]) => void }) => {
        useEffect(() => {
            harness.reads += 1;
            onRead(harness.waiting);
        }, [onRead]);

        return null;
    };

    return { default: WaitingChatsRead };
});

const IDS = ["0193c1b2-7d1e-7a3c-9f00-000000000001", "0193c1b2-7d1e-7a3c-9f00-000000000002"] as const;

const press = () => {
    act(() => {
        globalThis.dispatchEvent(new CustomEvent(NEXT_WAITING_CHAT_EVENT));
    });
};

describe("NextWaitingChat", () => {
    beforeEach(() => {
        Object.assign(harness, { pathname: "/chat", reads: 0, waiting: [...IDS] });
        harness.openChat.mockClear();
        harness.showInfo.mockClear();
    });

    const renderListener = () =>
        render(
            <QueryClientProvider client={new QueryClient()}>
                <NextWaitingChat />
            </QueryClientProvider>,
        );

    it("reads nothing until the shortcut is pressed, then opens the chat after the open one", async () => {
        harness.pathname = `/chat/${IDS[0]}`;
        renderListener();

        expect(harness.reads).toBe(0);

        press();

        await waitFor(() => expect(harness.openChat).toHaveBeenCalledExactlyOnceWith(IDS[1]));
        expect(harness.showInfo).not.toHaveBeenCalled();
    });

    it("says so when no chat waits, and opens none", async () => {
        harness.waiting = [];
        renderListener();

        press();

        await waitFor(() => expect(harness.showInfo).toHaveBeenCalledOnce());
        expect(harness.showInfo.mock.calls[0]?.[0]).toBe("No chat needs you right now.");
        expect(harness.openChat).not.toHaveBeenCalled();
    });
});
