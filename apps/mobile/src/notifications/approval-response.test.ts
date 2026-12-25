import { describe, expect, it, vi } from "vitest";

import type { NotificationTap } from "./approval-response";
import { answerApprovalFromTap, answerHostPermissionFromTap } from "./approval-response";

const tap = (actionIdentifier: string, data: unknown): NotificationTap => {
    return { actionIdentifier, notification: { request: { content: { data } } } };
};

const ALERT_DATA = { approvalId: "approval-1", notificationId: "n1", threadId: "thread-1" };

describe("answerApprovalFromTap", () => {
    it("approves the named approval on the approve action", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerApprovalFromTap(tap("approve", ALERT_DATA), answer)).toBe(true);
        expect(answer).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "approve", threadId: "thread-1" });
    });

    it("denies the named approval on the deny action", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerApprovalFromTap(tap("deny", ALERT_DATA), answer)).toBe(true);
        expect(answer).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "deny", threadId: "thread-1" });
    });

    it("leaves the default tap, which opens the app, alone", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerApprovalFromTap(tap("expo.modules.notifications.actions.DEFAULT", ALERT_DATA), answer)).toBe(false);
        expect(answer).not.toHaveBeenCalled();
    });

    it("answers nothing for an alert missing its approval or its chat", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerApprovalFromTap(tap("approve", { threadId: "thread-1" }), answer)).toBe(false);
        expect(await answerApprovalFromTap(tap("approve", { approvalId: "approval-1" }), answer)).toBe(false);
        expect(await answerApprovalFromTap(tap("approve", { approvalId: "", threadId: "thread-1" }), answer)).toBe(false);
        expect(answer).not.toHaveBeenCalled();
    });

    it("answers nothing for data that is not an object", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerApprovalFromTap(tap("approve", undefined), answer)).toBe(false);
        expect(await answerApprovalFromTap(tap("approve", "approval-1"), answer)).toBe(false);
        expect(answer).not.toHaveBeenCalled();
    });

    it("lets a failed answer reach the caller, so it can be logged", async () => {
        const answer = vi.fn(async () => {
            throw new Error("offline");
        });

        await expect(answerApprovalFromTap(tap("deny", ALERT_DATA), answer)).rejects.toThrow("offline");
    });
});

const HOST_DATA = { hostRequestId: "req-1", notificationId: "n1", threadId: "thread-1" };

describe("answerHostPermissionFromTap", () => {
    it("approves the request the alert names on the approve action", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerHostPermissionFromTap(tap("approve", HOST_DATA), answer)).toBe(true);
        expect(answer).toHaveBeenCalledWith({ decision: "approve", requestId: "req-1", threadId: "thread-1" });
    });

    it("denies the request the alert names on the deny action", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerHostPermissionFromTap(tap("deny", HOST_DATA), answer)).toBe(true);
        expect(answer).toHaveBeenCalledWith({ decision: "deny", requestId: "req-1", threadId: "thread-1" });
    });

    it("leaves the default tap, which opens the app, alone", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerHostPermissionFromTap(tap("expo.modules.notifications.actions.DEFAULT", HOST_DATA), answer)).toBe(false);
        expect(answer).not.toHaveBeenCalled();
    });

    it("answers nothing for an alert of a cloud approval, or one missing its request or chat, or naming a malformed one", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerHostPermissionFromTap(tap("approve", ALERT_DATA), answer)).toBe(false);
        expect(await answerHostPermissionFromTap(tap("approve", { threadId: "thread-1" }), answer)).toBe(false);
        expect(await answerHostPermissionFromTap(tap("approve", { hostRequestId: "req-1" }), answer)).toBe(false);
        expect(await answerHostPermissionFromTap(tap("approve", { hostRequestId: "", threadId: "thread-1" }), answer)).toBe(false);
        const tooLong = tap("approve", { hostRequestId: "r".repeat(129), threadId: "thread-1" });

        expect(await answerHostPermissionFromTap(tooLong, answer)).toBe(false);
        expect(await answerHostPermissionFromTap(tap("approve", { hostRequestId: "req-1", threadId: "../other" }), answer)).toBe(false);
        expect(await answerHostPermissionFromTap(tap("approve", undefined), answer)).toBe(false);
        expect(answer).not.toHaveBeenCalled();
    });

    it("is not answered by the cloud reader, which needs an approval id", async () => {
        const answer = vi.fn(async () => undefined);

        expect(await answerApprovalFromTap(tap("approve", HOST_DATA), answer)).toBe(false);
        expect(answer).not.toHaveBeenCalled();
    });

    it("reports a skipped answer as not answered, and lets a failed one reach the caller", async () => {
        expect(await answerHostPermissionFromTap(tap("deny", HOST_DATA), async () => false)).toBe(false);
        await expect(
            answerHostPermissionFromTap(tap("deny", HOST_DATA), async () => {
                throw new Error("offline");
            }),
        ).rejects.toThrow("offline");
    });
});

describe("a form question's alert", () => {
    it("carries only the notification and chat ids, so no tap on it is an answer; its default tap opens the chat", async () => {
        const answer = vi.fn(async () => undefined);
        const data = { notificationId: "n1", threadId: "thread-1" };

        const results = await Promise.all(
            ["approve", "deny", "expo.modules.notifications.actions.DEFAULT"].map(async (action) => [
                await answerApprovalFromTap(tap(action, data), answer),
                await answerHostPermissionFromTap(tap(action, data), answer),
            ]),
        );

        expect(results.flat()).not.toContain(true);
        expect(answer).not.toHaveBeenCalled();
    });
});
