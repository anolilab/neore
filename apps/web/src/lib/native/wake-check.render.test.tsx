// @vitest-environment jsdom

/** A signed-in page checks its live connection once when the computer wakes, and listens no longer once it is gone. */
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => {
    return { listeners: [] as (() => void)[], unsubscribed: 0 };
});
const client = vi.hoisted(() => {
    return { wakeConnections: vi.fn() };
});
const queryClient = vi.hoisted(() => {
    return { refetchQueries: vi.fn(async () => {}) };
});

vi.mock("./shell-inbox", () => {
    return {
        onNativeWake: (listener: () => void) => {
            shell.listeners.push(listener);

            return () => {
                shell.unsubscribed += 1;
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return { useLunora: () => client };
});

vi.mock("@tanstack/react-query", () => {
    return { useQueryClient: () => queryClient };
});

const { default: WakeCheck } = await import("./wake-check");

describe("WakeCheck", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2027-01-01T08:00:00Z"));
    });

    afterEach(() => {
        shell.listeners.length = 0;
        shell.unsubscribed = 0;
        vi.clearAllMocks();
        vi.useRealTimers();
    });

    it("asks the client to check its connection and reads the open screen's stale queries once per wake", () => {
        const { unmount } = render(<WakeCheck />);

        expect(shell.listeners).toHaveLength(1);

        shell.listeners[0]?.();
        shell.listeners[0]?.();

        expect(client.wakeConnections).toHaveBeenCalledTimes(1);
        expect(queryClient.refetchQueries).toHaveBeenCalledExactlyOnceWith(
            { predicate: expect.any(Function), stale: true, type: "active" },
            { cancelRefetch: false },
        );
        unmount();
    });

    it("stops listening when it is unmounted, as at sign-out", () => {
        const { unmount } = render(<WakeCheck />);

        unmount();

        expect(shell.unsubscribed).toBe(1);
    });
});
