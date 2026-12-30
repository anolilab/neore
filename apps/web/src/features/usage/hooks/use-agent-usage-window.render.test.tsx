import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useAgentUsageWindow } from "./use-agent-usage-window";

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user1" } } };
        },
    };
});

const NOW = Date.UTC(2026, 11, 30, 12);
const page = globalThis as { neoreNative?: unknown };
const agentUsageWindow = vi.fn();
const use = { agent: "claude", from: NOW - 1000, ids: [], isPartial: false, models: [{ model: "claude-a", tokens: 1 }], to: NOW + 1000 };

const install = (capabilities: string[]): void => {
    page.neoreNative = { agentUsageWindow, capabilities, notify: async () => {}, onCompose: () => () => {}, takePendingCompose: async () => false };
};

const turn = (state: "hidden" | "visible"): void => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
};

const start = (now = NOW) => {
    const client = new QueryClient();

    return renderHook(() => useAgentUsageWindow(now), {
        wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
};

beforeEach(() => {
    agentUsageWindow.mockReset().mockResolvedValue([use]);
    install(["agent-usage-window"]);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete page.neoreNative;
});

it("asks once a minute, and only while the page is on screen", async () => {
    vi.useFakeTimers();
    turn("hidden");

    const { result } = start();

    await act(async () => await vi.advanceTimersByTimeAsync(120_000));
    expect(agentUsageWindow).not.toHaveBeenCalled();

    await act(async () => {
        turn("visible");
        await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current).toEqual([use]);

    // Looked away and back within the minute.
    await act(async () => {
        turn("hidden");
        turn("visible");
        await vi.advanceTimersByTimeAsync(50_000);
    });
    expect(agentUsageWindow).toHaveBeenCalledTimes(1);

    await act(async () => await vi.advanceTimersByTimeAsync(10_000));
    expect(agentUsageWindow).toHaveBeenCalledTimes(2);
});

it("leaves out a window that is over, and what it cannot read", async () => {
    agentUsageWindow.mockResolvedValue([{ ...use, to: NOW }, { agent: "claude" }, { ...use, agent: "codex" }]);

    const { result } = start();

    await waitFor(() => expect(result.current).toEqual([{ ...use, agent: "codex" }]));
});

it("asks no shell that does not offer it", () => {
    install([]);

    expect(start().result.current).toEqual([]);
    expect(agentUsageWindow).not.toHaveBeenCalled();
});
