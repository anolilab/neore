/**
 * The tap listener answers a tap on approve or deny: the tap that opened the app from closed (the launch response), a tap that
 * arrives more than one way, a tap refused and then retried, and nothing after it is removed.
 */
import { describe, expect, it, vi } from "vitest";

import type { ApprovalAnswer, HostPermissionAnswer } from "./approval-response";
import type { TapResponse, TapSource } from "./approval-tap-listener";
import { attachApprovalTapListener } from "./approval-tap-listener";

const DATA = { approvalId: "approval-1", notificationId: "n1", threadId: "thread-1" };

const tap = (identifier: string, actionIdentifier: string): TapResponse => {
    return { actionIdentifier, notification: { request: { content: { data: DATA }, identifier } } };
};

/** A stand-in for expo-notifications: a launch response to read, and a listener the test can fire. */
const fakeSource = (launch: TapResponse | null) => {
    const source = {
        addListener: (listener: (response: TapResponse) => Promise<void>) => {
            source.fire = listener;

            return { remove: () => undefined };
        },
        fire: async (_response: TapResponse): Promise<void> => undefined,
        getLast: async () => launch,
    };

    return source satisfies TapSource & { fire: (response: TapResponse) => Promise<void> };
};

/** Fresh record of what this test has answered and read, so tests do not share state. */
const attach = (source: TapSource, answer: (value: unknown) => Promise<void>) =>
    attachApprovalTapListener(source, answer as never, { answered: new Set<string>(), replayed: new Set<string>() });

describe("attachApprovalTapListener", () => {
    it("lets a replacement listener answer a live tap that an earlier listener skipped while it was in flight", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const skipping = vi.fn(async (_value: ApprovalAnswer): Promise<boolean | undefined> => {
            await new Promise<void>((resolve) => {
                setTimeout(() => {
                    resolve();
                }, 5);
            });

            return false;
        });
        const answerLater = vi.fn(async (_value: ApprovalAnswer) => true as const);
        const earlier = fakeSource(tap("n1", "approve"));
        const replacement = fakeSource(null);

        const first = attachApprovalTapListener(earlier, skipping, { answered, replayed });
        const second = attachApprovalTapListener(replacement, answerLater, { answered, replayed });

        await second.launched;
        await replacement.fire(tap("n1", "approve"));
        await first.launched;

        expect(answerLater).toHaveBeenCalledTimes(1);
        expect(answered.size).toBe(1);
    });

    it("leaves a launch response to the next listener when this one was removed while reading it", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const answer = vi.fn(async (_value: ApprovalAnswer) => true as const);
        const slow: TapSource = {
            addListener: () => {
                return { remove: () => undefined };
            },
            getLast: () =>
                new Promise<TapResponse>((resolve) => {
                    setTimeout(() => {
                        resolve(tap("n1", "approve"));
                    }, 5);
                }),
        };

        const removed = attachApprovalTapListener(slow, answer, { answered, replayed });

        removed.remove();
        await removed.launched;

        expect(answer).not.toHaveBeenCalled();
        expect(replayed.size).toBe(0);

        const next = attachApprovalTapListener(fakeSource(tap("n1", "approve")), answer, { answered, replayed });

        await next.launched;

        expect(answer).toHaveBeenCalledTimes(1);
    });

    it("logs a failure's code only when it has the shape of a machine code, never a token that a code could carry", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const failing = vi.fn(async (_value: ApprovalAnswer): Promise<boolean | undefined> => {
            throw Object.assign(new Error("boom"), { code: "tok_SECRET-1234" });
        });
        const source = fakeSource(tap("n1", "approve"));

        const listener = attachApprovalTapListener(source, failing, { answered: new Set<string>(), replayed: new Set<string>() });

        await listener.launched;

        expect(warn).toHaveBeenCalledWith(expect.stringContaining("(unknown)"));
        expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
        warn.mockRestore();
    });

    it("answers an approve on an alert whose earlier default tap was read by another listener", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const answer = vi.fn(async (_value: ApprovalAnswer) => true as const);

        const first = attachApprovalTapListener(fakeSource(tap("n1", "default")), answer, { answered, replayed });

        await first.launched;

        const later = attachApprovalTapListener(fakeSource(tap("n1", "approve")), answer, { answered, replayed });

        await later.launched;

        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "approve", threadId: "thread-1" });
    });

    it("does not record a tap as answered when the answer was skipped, so it is read again", async () => {
        const skipped = vi.fn(async (_value: ApprovalAnswer) => false as const);
        const answered = new Set<string>();
        const source = fakeSource(tap("n1", "approve"));

        const listener = attachApprovalTapListener(source, skipped, { answered, replayed: new Set<string>() });

        await listener.launched;

        expect(skipped).toHaveBeenCalledTimes(1);
        expect(answered.size).toBe(0);
    });

    it("lets a later listener answer the stored launch tap that an earlier one skipped, reading it itself", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const skipped = vi.fn(async (_value: ApprovalAnswer) => false as const);
        const answerLater = vi.fn(async (_value: ApprovalAnswer) => true as const);

        const first = attachApprovalTapListener(fakeSource(tap("n1", "approve")), skipped, { answered, replayed });

        await first.launched;

        const later = attachApprovalTapListener(fakeSource(tap("n1", "approve")), answerLater, { answered, replayed });

        await later.launched;

        expect(skipped).toHaveBeenCalledTimes(1);
        expect(answerLater).toHaveBeenCalledTimes(1);
        expect(answerLater).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "approve", threadId: "thread-1" });
    });

    it("answers a tap that opened the app from closed, from the launch response", async () => {
        const answer = vi.fn(async () => undefined);

        const listener = attach(fakeSource(tap("n1", "approve")), answer);

        await listener.launched;

        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "approve", threadId: "thread-1" });
    });

    it("answers a tap once when it arrives live and is also the launch response", async () => {
        const answer = vi.fn(async () => undefined);
        const source = fakeSource(tap("n1", "deny"));

        const listener = attach(source, answer);

        await listener.launched;
        await source.fire(tap("n1", "deny"));

        expect(answer).toHaveBeenCalledTimes(1);
    });

    it("answers two live deliveries of the same tap at the same moment once", async () => {
        const answer = vi.fn(async () => undefined);
        const source = fakeSource(null);

        attach(source, answer);
        await Promise.all([source.fire(tap("n2", "approve")), source.fire(tap("n2", "approve"))]);

        expect(answer).toHaveBeenCalledTimes(1);
    });

    it("does not answer again a tap an earlier listener answered, after a restart or a new sign-in", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const answer = vi.fn(async () => undefined);

        await attachApprovalTapListener(fakeSource(tap("n1", "approve")), answer as never, { answered, replayed }).launched;
        await attachApprovalTapListener(fakeSource(tap("n1", "approve")), answer as never, { answered, replayed }).launched;

        expect(answer).toHaveBeenCalledTimes(1);
    });

    it("does not answer a stored tap again after a restart when its first answer was refused offline", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const answer = vi.fn(async () => {
            throw Object.assign(new Error("offline"), { code: "OFFLINE" });
        });

        await attachApprovalTapListener(fakeSource(tap("n1", "approve")), answer as never, { answered, replayed }).launched;
        await attachApprovalTapListener(fakeSource(tap("n1", "approve")), answer as never, { answered, replayed }).launched;

        expect(answer).toHaveBeenCalledTimes(1);
    });

    it("lets a new tap retry an answer that was refused, then records it once it succeeds", async () => {
        const answered = new Set<string>();
        const replayed = new Set<string>();
        const answer = vi
            .fn<(value: unknown) => Promise<void>>()
            .mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "OFFLINE" }))
            .mockResolvedValue(undefined);
        const source = fakeSource(null);

        attachApprovalTapListener(source, answer as never, { answered, replayed });
        await source.fire(tap("n3", "approve"));
        await source.fire(tap("n3", "approve"));
        await source.fire(tap("n3", "approve"));

        expect(answer).toHaveBeenCalledTimes(2);
    });

    it("does not let a default tap block a later approve on the same notification", async () => {
        const answer = vi.fn(async () => undefined);
        const source = fakeSource(tap("n4", "expo.modules.notifications.actions.DEFAULT"));

        const listener = attach(source, answer);

        await listener.launched;
        await source.fire(tap("n4", "approve"));

        expect(answer).toHaveBeenCalledTimes(1);
        expect(answer).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "approve", threadId: "thread-1" });
    });

    it("answers nothing once removed, including a launch response that was still being read", async () => {
        const answer = vi.fn(async () => undefined);

        const listener = attach(fakeSource(tap("n1", "approve")), answer);

        listener.remove();
        await listener.launched;

        expect(answer).not.toHaveBeenCalled();
    });

    it("answers nothing when there is no launch response and no tap", async () => {
        const answer = vi.fn(async () => undefined);

        const listener = attach(fakeSource(null), answer);

        await listener.launched;

        expect(answer).not.toHaveBeenCalled();
    });

    it("does not answer a launch response that is the default tap, which only opens the app", async () => {
        const answer = vi.fn(async () => undefined);

        const listener = attach(fakeSource(tap("n1", "expo.modules.notifications.actions.DEFAULT")), answer);

        await listener.launched;

        expect(answer).not.toHaveBeenCalled();
    });

    describe("a coding agent's permission alert", () => {
        const HOST_DATA = { hostRequestId: "req-1", notificationId: "n1", threadId: "thread-1" };
        const hostTap = (identifier: string, actionIdentifier: string): TapResponse => {
            return { actionIdentifier, notification: { request: { content: { data: HOST_DATA }, identifier } } };
        };
        const attachHost = (
            source: TapSource,
            answer: (value: ApprovalAnswer) => Promise<boolean | undefined>,
            answerHost?: (value: HostPermissionAnswer) => Promise<boolean | undefined>,
            extra: { answered?: Set<string>; onHostFailed?: (code: string) => void; replayed?: Set<string> } = {},
        ) =>
            attachApprovalTapListener(source, answer, { answered: new Set<string>(), replayed: new Set<string>(), ...extra, answerHost });
        const failingHost = () =>
            vi.fn(async (_value: HostPermissionAnswer): Promise<boolean | undefined> => {
                throw Object.assign(new Error("req-1 is gone"), { code: "HOST_REQUEST_GONE" });
            });

        it("answers a tap on it through the host answer, never the cloud one", async () => {
            const answer = vi.fn(async (_value: ApprovalAnswer) => true as const);
            const answerHost = vi.fn(async (_value: HostPermissionAnswer) => true as const);
            const source = fakeSource(null);
            const listener = attachHost(source, answer, answerHost);

            await listener.launched;
            await source.fire(hostTap("n1", "approve"));

            expect(answerHost).toHaveBeenCalledWith({ decision: "approve", requestId: "req-1", threadId: "thread-1" });
            expect(answer).not.toHaveBeenCalled();
        });

        it("answers the launch response of a tap that opened the app, once", async () => {
            const answerHost = vi.fn(async (_value: HostPermissionAnswer) => true as const);
            const source = fakeSource(hostTap("n1", "deny"));
            const listener = attachHost(source, vi.fn(async () => true as const), answerHost);

            await listener.launched;
            await source.fire(hostTap("n1", "deny"));

            expect(answerHost).toHaveBeenCalledTimes(1);
            expect(answerHost).toHaveBeenCalledWith({ decision: "deny", requestId: "req-1", threadId: "thread-1" });
        });

        it("answers nothing without a host answer, and leaves the tap for a listener that has one", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const answered = new Set<string>();
            const replayed = new Set<string>();
            const answer = vi.fn(async (_value: ApprovalAnswer) => true as const);
            const answerHost = vi.fn(async (_value: HostPermissionAnswer) => true as const);
            const source = fakeSource(null);
            const withoutHost = attachHost(source, answer, undefined, { answered, replayed });

            await withoutHost.launched;
            await source.fire(hostTap("n1", "approve"));

            // Not answered, not failed: nothing is logged, and the tap is neither recorded as answered nor as handled.
            expect(answer).not.toHaveBeenCalled();
            expect(warn).not.toHaveBeenCalled();
            expect(answered.size).toBe(0);
            expect(replayed.size).toBe(0);

            withoutHost.remove();

            const later = attachHost(fakeSource(hostTap("n1", "approve")), answer, answerHost, { answered, replayed });

            await later.launched;

            expect(answerHost).toHaveBeenCalledTimes(1);
            warn.mockRestore();
        });

        it("tells the person when the answer could not be sent, once per tap, with the failure's code", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const onHostFailed = vi.fn();
            const source = fakeSource(null);
            const listener = attachHost(source, vi.fn(async () => true as const), failingHost(), { onHostFailed });

            await listener.launched;
            await source.fire(hostTap("n1", "approve"));

            expect(onHostFailed).toHaveBeenCalledTimes(1);
            expect(onHostFailed).toHaveBeenCalledWith("HOST_REQUEST_GONE");
            warn.mockRestore();
        });

        it("tells the person nothing when the listener was removed while the answer was out, yet records the failed tap", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const onHostFailed = vi.fn();
            const answered = new Set<string>();
            const replayed = new Set<string>();
            const { promise: outstanding, reject: fail } = Promise.withResolvers<boolean | undefined>();
            const answerHost = vi.fn(async (_value: HostPermissionAnswer): Promise<boolean | undefined> => await outstanding);
            const source = fakeSource(null);
            const listener = attachHost(source, vi.fn(async () => true as const), answerHost, { answered, onHostFailed, replayed });

            await listener.launched;

            const firing = source.fire(hostTap("n1", "approve"));

            await vi.waitFor(() => {
                expect(answerHost).toHaveBeenCalledTimes(1);
            });

            // The account signs out while the answer is out; the answer then fails.
            listener.remove();
            fail(Object.assign(new Error("gone"), { code: "HOST_REQUEST_GONE" }));
            await firing;

            expect(onHostFailed).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("(HOST_REQUEST_GONE)"));
            // Settled as failed: a later listener's launch read does not answer it again.
            expect(replayed.size).toBe(1);

            const later = attachHost(fakeSource(hostTap("n1", "approve")), vi.fn(async () => true as const), answerHost, { answered, replayed });

            await later.launched;

            expect(answerHost).toHaveBeenCalledTimes(1);
            warn.mockRestore();
        });

        it("tells the person when the server refused the answer because the chat was locked since the alert", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const onHostFailed = vi.fn();
            const locked = vi.fn(async (_value: HostPermissionAnswer): Promise<boolean | undefined> => {
                throw Object.assign(new Error("This chat is locked."), { code: "FORBIDDEN", data: { code: "THREAD_LOCKED" } });
            });
            const source = fakeSource(null);
            const listener = attachHost(source, vi.fn(async () => true as const), locked, { onHostFailed });

            await listener.launched;
            await source.fire(hostTap("n1", "deny"));

            expect(onHostFailed).toHaveBeenCalledTimes(1);
            expect(onHostFailed).toHaveBeenCalledWith("FORBIDDEN");
            warn.mockRestore();
        });

        it("tells the person nothing when the answer was sent, or when a cloud approval failed", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const onHostFailed = vi.fn();
            const failingCloud = vi.fn(async (_value: ApprovalAnswer): Promise<boolean | undefined> => {
                throw Object.assign(new Error("offline"), { code: "OFFLINE" });
            });
            const source = fakeSource(null);
            const listener = attachHost(source, failingCloud, vi.fn(async (_value: HostPermissionAnswer) => true as const), { onHostFailed });

            await listener.launched;
            await source.fire(hostTap("n1", "approve"));
            await source.fire(tap("n2", "approve"));

            expect(failingCloud).toHaveBeenCalledTimes(1);
            expect(onHostFailed).not.toHaveBeenCalled();
            warn.mockRestore();
        });

        it("marks a tap that failed live as handled, so a later listener's launch read skips it", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const answered = new Set<string>();
            const replayed = new Set<string>();
            const answerHost = failingHost();
            const live = fakeSource(null);
            const running = attachHost(live, vi.fn(async () => true as const), answerHost, { answered, replayed });

            await running.launched;
            await live.fire(hostTap("n1", "approve"));

            expect(answerHost).toHaveBeenCalledTimes(1);
            expect(replayed.size).toBe(1);

            running.remove();

            const replacement = attachHost(fakeSource(hostTap("n1", "approve")), vi.fn(async () => true as const), answerHost, { answered, replayed });

            await replacement.launched;

            expect(answerHost).toHaveBeenCalledTimes(1);
            warn.mockRestore();
        });

        it("keeps a tap whose answer failed for a retry, logging the code only", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const answerHost = vi.fn(async (_value: HostPermissionAnswer): Promise<boolean | undefined> => {
                throw Object.assign(new Error("req-1 is gone"), { code: "HOST_REQUEST_GONE" });
            });
            const source = fakeSource(null);
            const listener = attachHost(source, vi.fn(async () => true as const), answerHost);

            await listener.launched;
            await source.fire(hostTap("n1", "approve"));
            await source.fire(hostTap("n1", "approve"));

            // Not recorded as answered: the second tap is tried again.
            expect(answerHost).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("(HOST_REQUEST_GONE)"));
            expect(JSON.stringify(warn.mock.calls)).not.toContain("req-1");
            warn.mockRestore();
        });
    });
});
