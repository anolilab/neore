// @vitest-environment jsdom
import { SNOOZE_NO_END } from "@neore/client-runtime";
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { isKeptUnread } from "@/features/chat/core/utils/kept-unread";

const calls: { args: unknown; fn: string }[] = [];
const toasts: { message: string; options?: { action?: { onClick: () => void } } }[] = [];
const errors: string[] = [];
// What the next write answers; reset after each test.
const answer: { next?: { applied: boolean; reason?: string } } = {};
const notes: string[] = [];

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { fn: string }) => {
            return {
                mutateAsync: async (args: unknown) => {
                    calls.push({ args, fn: options.fn });

                    return answer.next;
                },
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    thread_state: {
                        markThreadUnread: {
                            mutationOptions: () => {
                                return { fn: "unread" };
                            },
                        },
                        markThreadViewed: {
                            mutationOptions: () => {
                                return { fn: "viewed" };
                            },
                        },
                        snoozeThread: {
                            mutationOptions: () => {
                                return { fn: "snooze" };
                            },
                        },
                        unsnoozeThread: {
                            mutationOptions: () => {
                                return { fn: "unsnooze" };
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return {
        showError: (message: string) => {
            errors.push(message);
        },
        showInfo: (message: string) => {
            notes.push(message);
        },
        showSuccess: (message: string, options?: { action?: { onClick: () => void } }) => {
            toasts.push({ message, options });
        },
    };
});

const { useThreadStateActions } = await import("./use-thread-state-actions");

const flush = () =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });

describe("useThreadStateActions", () => {
    beforeEach(() => {
        calls.length = 0;
        toasts.length = 0;
        errors.length = 0;
        notes.length = 0;
        answer.next = undefined;
    });

    it("snoozes, then undoes to a plain unsnooze when nothing was snoozed before", async () => {
        const { result } = renderHook(() => useThreadStateActions());

        result.current.snooze("t1", "hour", {});
        await flush();

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ args: { threadId: "t1" }, fn: "snooze" });
        expect(toasts).toHaveLength(1);

        toasts[0]?.options?.action?.onClick();
        await flush();

        expect(calls[1]).toMatchObject({ args: { threadId: "t1" }, fn: "unsnooze" });
    });

    it("undoes a snooze back to the earlier wake time", async () => {
        const { result } = renderHook(() => useThreadStateActions());
        const earlier = Date.now() + 86_400_000;

        result.current.snooze("t1", "hour", { snoozedUntil: earlier });
        await flush();
        toasts[0]?.options?.action?.onClick();
        await flush();

        expect(calls[1]).toMatchObject({ args: { threadId: "t1", until: earlier }, fn: "snooze" });
    });

    it("snoozes until a custom time, and undo restores the previous snooze with a later choice stamp", async () => {
        const { result } = renderHook(() => useThreadStateActions());
        const previous = Date.now() + 86_400_000;
        const custom = Date.now() + 3 * 86_400_000;

        result.current.snoozeAt("t1", custom, { snoozedUntil: previous });
        await flush();
        toasts[0]?.options?.action?.onClick();
        await flush();

        const [chosen, undone] = calls as { args: { chosenAt: number; until: number } }[];

        expect(chosen?.args.until).toBe(custom);
        expect(undone).toMatchObject({ args: { threadId: "t1", until: previous }, fn: "snooze" });
        expect(undone!.args.chosenAt).toBeGreaterThan(chosen!.args.chosenAt);
    });

    it("snoozes with no end, says so without a date, and undoes back to it", async () => {
        const { result } = renderHook(() => useThreadStateActions());

        result.current.snooze("t1", "untilWoken", {});
        await flush();

        expect(calls[0]).toMatchObject({ args: { threadId: "t1", until: SNOOZE_NO_END }, fn: "snooze" });
        expect(toasts[0]?.message).toBe("Snoozed until you wake it");

        result.current.unsnooze("t1", { snoozedUntil: SNOOZE_NO_END });
        await flush();
        toasts[1]?.options?.action?.onClick();
        await flush();

        expect(calls[2]).toMatchObject({ args: { threadId: "t1", until: SNOOZE_NO_END }, fn: "snooze" });
    });

    it("snoozes until the pull request changes, and undoes a wake back to that, not to the time it holds", async () => {
        const { result } = renderHook(() => useThreadStateActions());
        const waiting = { snoozedUntil: Date.now() + 86_400_000, snoozePullRequestSince: Date.now() - 1000 };

        result.current.snooze("t1", "pullRequestChange", {});
        await flush();

        expect(calls[0]).toMatchObject({ args: { threadId: "t1", until: "pullRequestChange" }, fn: "snooze" });
        expect(toasts[0]?.message).toBe("Snoozed until its pull request changes");

        result.current.unsnooze("t1", waiting);
        await flush();
        toasts[1]?.options?.action?.onClick();
        await flush();

        expect(calls[2]).toMatchObject({ args: { threadId: "t1", until: "pullRequestChange" }, fn: "snooze" });
    });

    it("says so when the chat has no open pull request to wait for", async () => {
        const { result } = renderHook(() => useThreadStateActions());

        answer.next = { applied: false, reason: "no_open_pull_request" };
        result.current.snooze("t1", "pullRequestChange", {});
        await flush();

        expect(notes).toEqual(["This chat has no open pull request to wait for."]);
        expect(errors).toHaveLength(0);
        expect(toasts).toHaveLength(0);
    });

    it("says a snooze the server did not apply was not applied, with no success toast or undo", async () => {
        const { result } = renderHook(() => useThreadStateActions());

        answer.next = { applied: false };
        result.current.snoozeAt("t1", Date.now() + 86_400_000, {});
        await flush();

        expect(errors).toEqual(["This chat changed since, so this was not applied."]);
        expect(toasts).toHaveLength(0);
    });

    it("unsnoozes, and undo snoozes it again until the same time", async () => {
        const { result } = renderHook(() => useThreadStateActions());
        const until = Date.now() + 3_600_000;

        result.current.unsnooze("t1", { snoozedUntil: until });
        await flush();

        expect(calls[0]).toMatchObject({ args: { threadId: "t1" }, fn: "unsnooze" });

        toasts[0]?.options?.action?.onClick();
        await flush();

        expect(calls[1]).toMatchObject({ args: { threadId: "t1", until }, fn: "snooze" });
    });
});

describe("mark as unread and read", () => {
    it("holds the reply unread for the open chat from the click on, and lets go when marked read", async () => {
        const { result } = renderHook(() => useThreadStateActions());

        result.current.markUnread("t1", 20);
        // Before the server answers: its push can come first.
        expect(isKeptUnread("t1", 20)).toBe(true);
        // A newer reply is not the one that was marked.
        expect(isKeptUnread("t1", 21)).toBe(false);
        await flush();
        expect(calls.at(-1)).toEqual({ args: { threadId: "t1" }, fn: "unread" });

        result.current.markRead("t1");
        expect(isKeptUnread("t1", 20)).toBe(false);
        await flush();
        expect(calls.at(-1)).toEqual({ args: { threadId: "t1" }, fn: "viewed" });
    });
});
