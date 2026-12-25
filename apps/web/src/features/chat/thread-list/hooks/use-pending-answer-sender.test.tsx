import { renderHook } from "@testing-library/react";
import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANSWER_UNDO_MS, clearAnswers, pendingAnswersNow, scheduleAnswer } from "../lib/pending-answers";
import { usePendingAnswerSender } from "./use-pending-answer-sender";

/** What the chat's open requests say now, the answer's account, and the calls the sender makes. */
const world = vi.hoisted(() => {
    return {
        open: { complete: true, requests: [{ answerable: true, approvalId: "approval-1" }], status: "ok" } as {
            complete: boolean;
            requests: { answerable: boolean; approvalId: string }[];
            status: string;
        },
        read: undefined as unknown as () => Promise<unknown>,
        respond: undefined as unknown as Mock<(...parameters: unknown[]) => Promise<unknown>>,
        shownError: undefined as unknown as Mock<(...parameters: unknown[]) => void>,
        userId: "user-1" as string | undefined,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings[0] };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutateAsync: async (...parameters: unknown[]) => await world.respond(...parameters) };
        },
        useQueryClient: () => {
            return { fetchQuery: async () => await world.read() };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    open_approvals: {
                        getOpenApprovals: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                    tool_permissions: {
                        respondToToolApproval: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: world.userId === undefined ? undefined : { user: { id: world.userId } } };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return {
        showError: (...parameters: unknown[]) => world.shownError(...parameters),
    };
});

const mount = () =>
    renderHook(() => {
        usePendingAnswerSender();
    });

const answer = { approvalId: "approval-1", decision: "deny" as const, threadId: "thread-1", userId: "user-1" };

/** A read of the open requests that takes `ms` to answer. */
const slowRead = (ms: number) => async () =>
    await new Promise<unknown>((resolve) => {
        setTimeout(resolve, ms, world.open);
    });

const waitOut = async () => await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS);

beforeEach(() => {
    vi.useFakeTimers();
    world.open = { complete: true, requests: [{ answerable: true, approvalId: "approval-1" }], status: "ok" };
    world.read = async () => world.open;
    world.userId = "user-1";
    world.respond = vi.fn(async () => {
        return { alreadyResolved: false, streamId: null };
    });
    world.shownError = vi.fn();
});

afterEach(() => {
    clearAnswers();
    vi.useRealTimers();
});

describe("the sender of answers given from the sidebar", () => {
    it("sends the answer once, for the request and the decision the person gave", async () => {
        mount();
        scheduleAnswer(answer);
        await waitOut();

        expect(world.respond).toHaveBeenCalledTimes(1);
        expect(world.respond).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "deny", threadId: "thread-1" });
        expect(world.shownError).not.toHaveBeenCalled();
    });

    it("drops, without an error, an answer for a request that was answered in the chat meanwhile", async () => {
        mount();
        scheduleAnswer(answer);
        world.open = { complete: true, requests: [], status: "ok" };
        await waitOut();

        expect(world.respond).not.toHaveBeenCalled();
        expect(world.shownError).not.toHaveBeenCalled();
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("drops, without an error, an answer the server says was already given", async () => {
        mount();
        world.respond = vi.fn(async () => {
            return { alreadyResolved: true, streamId: null };
        });
        scheduleAnswer(answer);
        await waitOut();

        expect(world.shownError).not.toHaveBeenCalled();
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("never sends an answer under another account than the one that gave it", async () => {
        mount();
        scheduleAnswer(answer);
        world.userId = "user-2";
        mount();
        await waitOut();

        expect(world.respond).not.toHaveBeenCalled();
    });

    it("does not send an answer that a sign-out or an account switch dropped while the request was read again", async () => {
        world.read = slowRead(1000);
        mount();
        scheduleAnswer(answer);
        await waitOut();
        clearAnswers();
        await vi.advanceTimersByTimeAsync(1000);

        expect(world.respond).not.toHaveBeenCalled();
        expect(world.shownError).not.toHaveBeenCalled();
    });

    it("leaves a second answer to the same request alone when the first, dropped one ends late", async () => {
        // The first read ends a second after the second answer's wait, while the second answer is on its way.
        world.read = slowRead(ANSWER_UNDO_MS + 1000);
        mount();
        scheduleAnswer(answer);
        await waitOut();
        clearAnswers();
        scheduleAnswer(answer);
        await waitOut();
        await vi.advanceTimersByTimeAsync(1000);

        expect(world.respond).not.toHaveBeenCalled();
        expect(pendingAnswersNow()["approval-1"]?.sending).toBe(true);

        await waitOut();

        expect(world.respond).toHaveBeenCalledTimes(1);
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("tells the person when the send fails, and the row waits again", async () => {
        mount();
        world.respond = vi.fn(async () => {
            throw new Error("offline");
        });
        scheduleAnswer(answer);
        await waitOut();

        expect(world.shownError).toHaveBeenCalledTimes(1);
        expect(pendingAnswersNow()).toStrictEqual({});
    });
});
