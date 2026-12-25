// @vitest-environment jsdom

/** Hold Control, press the key left of 1, release: which chat opens, and what keeps the switcher shut. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

const harness = vi.hoisted(() => {
    return { openChat: vi.fn(), openThreadId: "a" as string | undefined, read: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray, ...values: unknown[]): string => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@tanstack/react-query", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@tanstack/react-query")>()),
        useQuery: () => {
            return { data: undefined };
        },
        useQueryClient: () => {
            return { fetchQuery: async ({ queryKey }: { queryKey: string[] }): Promise<unknown> => await harness.read(queryKey[0]) };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        getThread: {
                            queryOptions: (input: unknown) => {
                                return { queryKey: [(input as { threadId?: string }).threadId] };
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-all-threads-data", () => {
    return {
        default: () => {
            return {
                collected: [],
                lunora: [
                    { _id: "a", lastReplyAt: 3, title: "Alpha" },
                    { _id: "b", lastReplyAt: 2, title: "Beta" },
                    { _id: "c", lastReplyAt: 1, lockedAt: 1, title: "Salary" },
                ],
                pinned: [],
                temporary: [],
            };
        },
    };
});

vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return { useCurrentThreadId: () => harness.openThreadId };
});

vi.mock("@/features/chat/split/use-open-chat", () => {
    return { useOpenChatInMainView: () => harness.openChat };
});

const { default: RecentChatSwitcher } = await import("./recent-chat-switcher");

const press = (extra: KeyboardEventInit = {}): void => {
    fireEvent.keyDown(document.body, { code: "Backquote", ctrlKey: true, key: "`", ...extra });
};

const release = (): void => {
    fireEvent.keyUp(document.body, { key: "Control" });
};

describe("RecentChatSwitcher", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        harness.openChat.mockReset();
        harness.read.mockReset();
        harness.openThreadId = "a";
    });

    afterEach(() => {
        vi.useRealTimers();
        useUIStateStore.setState({ keyboardShortcuts: defaultKeyboardShortcuts });
    });

    it("opens the chat used before this one on a quick press, without drawing the list", () => {
        const { rerender } = render(<RecentChatSwitcher />);

        harness.openThreadId = "b";
        rerender(<RecentChatSwitcher />);
        press();

        expect(screen.queryByTestId("recent-chat-switcher")).toBeNull();

        release();

        expect(harness.openChat).toHaveBeenCalledWith("a");
    });

    it("never opens a visited chat that was deleted: the next in line opens", async () => {
        harness.openThreadId = "b";
        const { rerender } = render(<RecentChatSwitcher />);

        harness.openThreadId = "deleted";
        rerender(<RecentChatSwitcher />);
        // Deleting the open chat leaves for a new one.
        harness.openThreadId = undefined;
        rerender(<RecentChatSwitcher />);
        harness.read.mockResolvedValue(null);
        press();
        release();
        await act(async () => await vi.advanceTimersByTimeAsync(0));

        expect(harness.openChat).toHaveBeenCalledExactlyOnceWith("b");
    });

    it("reads a visited chat the sidebar does not hold again, so a title of one locked since stays out", async () => {
        harness.openThreadId = "old";
        const { rerender } = render(<RecentChatSwitcher />);

        harness.openThreadId = "a";
        rerender(<RecentChatSwitcher />);
        harness.read.mockResolvedValue({ _id: "old", lockedAt: 5 });
        press();
        expect(screen.getByRole("status").textContent).toBe("Chat, 2 of 4");

        await act(async () => await vi.advanceTimersByTimeAsync(0));
        expect(screen.getByRole("status").textContent).toBe("Locked chat, 2 of 4");

        release();
        expect(harness.openChat).toHaveBeenCalledExactlyOnceWith("old");
    });

    it("steps with each press while Control is held, says where it is, and keeps a locked chat's title out", () => {
        render(<RecentChatSwitcher />);
        press();
        expect(screen.getByRole("status").textContent).toBe("Beta, 2 of 3");

        press();
        expect(screen.getByRole("status").textContent).toBe("Locked chat, 3 of 3");
        expect(screen.getByTestId("recent-chat-switcher").textContent).not.toContain("Salary");

        press({ shiftKey: true });
        release();

        expect(harness.openChat).toHaveBeenCalledExactlyOnceWith("b");
    });

    it("draws the list when Control stays held", () => {
        render(<RecentChatSwitcher />);
        press();
        act(() => {
            vi.advanceTimersByTime(200);
        });

        expect(screen.getByTestId("recent-chat-switcher").textContent).toContain("Alpha");
    });

    it("stays in the open chat after Escape, and when the window loses focus", () => {
        render(<RecentChatSwitcher />);
        press();
        fireEvent.keyDown(document.body, { ctrlKey: true, key: "Escape" });
        release();
        press();
        fireEvent.blur(globalThis.window);
        release();

        expect(harness.openChat).not.toHaveBeenCalled();
    });

    it("leaves the chord to a binding the person made", () => {
        useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, newChat: "ctrl+`" } });
        render(<RecentChatSwitcher />);
        press();
        release();

        expect(harness.openChat).not.toHaveBeenCalled();
    });
});
