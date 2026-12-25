import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useWaitingChatCount, useWaitingDetails } from "./use-waiting-details";

const SKIP = vi.hoisted(() => Symbol("skip"));

/** What `getWaitingDetails` answers (undefined: not answered yet), and the argument the hook asked it with. */
const read = vi.hoisted(() => {
    return {
        answer: undefined as
            | { chats: { count: number; preview?: string; since: number; threadId: string }[]; commandWaits: number; complete: boolean }
            | undefined,
        asked: undefined as unknown,
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: SKIP,
        // A query asked with `skipToken` has no answer of its own, as the real one reads nothing.
        useQuery: (options: { asked: unknown }) => {
            return { data: options.asked === SKIP ? undefined : read.answer };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    composite: {
                        getWaitingDetails: {
                            queryOptions: (asked: unknown) => {
                                read.asked = asked;

                                return { asked };
                            },
                        },
                    },
                },
            };
        },
    };
});

const waiting = [
    { count: 3, preview: "Which plan should I use?", since: 100, threadId: "a" },
    { count: 1, since: 200, threadId: "b" },
];

beforeEach(() => {
    read.answer = { chats: waiting, commandWaits: 0, complete: true };
    read.asked = undefined;
});

describe("useWaitingDetails", () => {
    it("asks nothing while no listed chat waits, and knows nothing then", () => {
        const { result } = renderHook(() => useWaitingDetails(false));

        expect(read.asked).toBe(SKIP);
        expect(result.current).toBeUndefined();
    });

    it("gives each waiting chat its own answer by thread", () => {
        const { result } = renderHook(() => useWaitingDetails(true));

        expect(read.asked).toStrictEqual({});
        expect(result.current?.get("a")).toStrictEqual(waiting[0]);
        expect(result.current?.get("b")).toStrictEqual(waiting[1]);
        expect(result.current?.get("c")).toBeUndefined();
    });

    it("gives no details from a read that was cut short, as a chat it missed would show details of the others only", () => {
        read.answer = { chats: waiting, commandWaits: 0, complete: false };

        expect(renderHook(() => useWaitingDetails(true)).result.current).toBeUndefined();
    });
});

describe("useWaitingChatCount", () => {
    it("asks nothing when not enabled, so a browser never asks for the dock badge", () => {
        const { result } = renderHook(() => useWaitingChatCount(false));

        expect(read.asked).toBe(SKIP);
        expect(result.current).toBeUndefined();
    });

    it("counts the waiting chats, not their requests", () => {
        expect(renderHook(() => useWaitingChatCount(true)).result.current).toBe(2);
    });

    it("counts a chat that waits only for a command on the computer", () => {
        read.answer = { chats: waiting, commandWaits: 1, complete: true };

        expect(renderHook(() => useWaitingChatCount(true)).result.current).toBe(3);
    });

    it("counts none once answered with none, but nothing before the first answer", () => {
        read.answer = { chats: [], commandWaits: 0, complete: true };

        expect(renderHook(() => useWaitingChatCount(true)).result.current).toBe(0);

        read.answer = undefined;

        expect(renderHook(() => useWaitingChatCount(true)).result.current).toBeUndefined();
    });

    it("shows a read cut short as the lower bound it is", () => {
        read.answer = { chats: waiting, commandWaits: 0, complete: false };

        expect(renderHook(() => useWaitingChatCount(true)).result.current).toBe(2);
    });
});
