// @vitest-environment jsdom

/**
 * Every refusal of `/hosts/send` has its own sentence. A chat whose fork is still deciding is not "the agent is still opening its
 * session": its own agent is open, and it is the fork the send waits on.
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const { default: useHostSendErrorMessages } = await import("./host-send-errors");

describe("useHostSendErrorMessages", () => {
    it("says a fork still opening holds the send, apart from the agent opening its own session", () => {
        const { result } = renderHook(() => useHostSendErrorMessages());

        expect(result.current.fork_pending).toBe("A fork of this chat is still opening. Try again in a moment.");
        expect(result.current.session_starting).toBe("The agent is still opening its session. Try again in a moment.");
        expect(result.current.fork_pending).not.toBe(result.current.session_starting);
    });
});
