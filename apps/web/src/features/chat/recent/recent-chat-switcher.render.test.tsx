// @vitest-environment jsdom

/** Hold Control, press the key left of 1, release: which chat opens, and what keeps the switcher shut. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

const harness = vi.hoisted(() => {
    return { openChat: vi.fn(), openThreadId: "a" as string | undefined };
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
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        getThread: {
                            queryOptions: () => {
                                return {};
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
