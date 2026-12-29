/**
 * What a tap on a coding agent's permission alert does: Deny declines the named request, Approve selects the allow-once option of that
 * same request as the chat lists it now, and a request that is gone or refused fails like a stale cloud approval (thrown, so the
 * listener tells the person the answer was not sent). A request that runs a command is never approved from the alert.
 */
import { TransportError } from "@lunora/client";
import { describe, expect, it, vi } from "vitest";

import type { HostPermissionClient, PendingHostRequest } from "./host-permission-answer";
import { answerHostPermission, HOST_ANSWER_UNKNOWN, HOST_COMMAND, HOST_PLAN, HOST_REQUEST_GONE, HOST_RESUMED, HOST_UNREACHABLE, HostPermissionError, PENDING_READ_TIMEOUT_MS } from "./host-permission-answer";

const ALLOW = { kind: "allow_once", optionId: "allow-1" };
const REJECT = { kind: "reject_once", optionId: "reject-1" };

const MACHINE_CODE = /^[A-Z][A-Z0-9_]{0,39}$/u;

const clientWith = (pending: ReadonlyArray<PendingHostRequest>, answered?: { reason?: string; sent: boolean }) => {
    const result = answered ?? { sent: true };

    return {
        answer: vi.fn(async (_call: unknown) => result),
        pending: vi.fn(async (_threadId: string, _signal: AbortSignal) => pending),
    } satisfies HostPermissionClient;
};

const failureOf = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
        await run();
    } catch (error) {
        return error;
    }

    return undefined;
};

describe("answerHostPermission", () => {
    it("declines the named request on Deny, naming no option and reading nothing first", async () => {
        const client = clientWith([]);

        await answerHostPermission(client, { decision: "deny", requestId: "req-1", threadId: "thread-1" });

        expect(client.answer).toHaveBeenCalledWith({ channel: "push-action", decline: true, requestId: "req-1", threadId: "thread-1" });
        expect(client.pending).not.toHaveBeenCalled();
    });

    it("allows the named request once on Approve, with the option the chat lists for that request", async () => {
        const client = clientWith([
            { options: [{ kind: "allow_once", optionId: "other-allow" }], requestId: "req-0" },
            { options: [REJECT, ALLOW], requestId: "req-1" },
        ]);

        await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" });

        expect(client.pending).toHaveBeenCalledWith("thread-1", expect.any(AbortSignal));
        expect(client.answer).toHaveBeenCalledWith({ channel: "push-action", optionId: "allow-1", requestId: "req-1", threadId: "thread-1" });
    });

    it("fails an Approve for a request that is not pending any more, and allows nothing else", async () => {
        const client = clientWith([{ options: [ALLOW], requestId: "req-2" }]);
        const failure = await failureOf(async () => await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" }));

        expect(failure).toBeInstanceOf(HostPermissionError);
        expect(failure).toMatchObject({ code: HOST_REQUEST_GONE });
        expect(client.answer).not.toHaveBeenCalled();
    });

    it("refuses an Approve for a request that runs a command before sending anything, and still declines it on Deny", async () => {
        const client = clientWith([{ command: "npm test", options: [REJECT, ALLOW], requestId: "req-1" }]);
        const failure = await failureOf(async () => await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" }));

        expect(failure).toMatchObject({ code: HOST_COMMAND });
        expect(client.answer).not.toHaveBeenCalled();

        await answerHostPermission(client, { decision: "deny", requestId: "req-1", threadId: "thread-1" });

        expect(client.answer).toHaveBeenCalledWith({ channel: "push-action", decline: true, requestId: "req-1", threadId: "thread-1" });
    });

    it("refuses an Approve for an execute-kind request that names no command, and still takes an edit-kind one", async () => {
        const execute = clientWith([{ options: [REJECT, ALLOW], requestId: "req-1", toolKind: "execute" }]);
        const failure = await failureOf(async () => await answerHostPermission(execute, { decision: "approve", requestId: "req-1", threadId: "thread-1" }));

        expect(failure).toMatchObject({ code: HOST_COMMAND });
        expect(execute.answer).not.toHaveBeenCalled();

        const edit = clientWith([{ options: [ALLOW], requestId: "req-1", toolKind: "edit" }]);

        await answerHostPermission(edit, { decision: "approve", requestId: "req-1", threadId: "thread-1" });

        expect(edit.answer).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["its plan", { plan: "1. Delete everything", toolKind: "switch_mode" }],
        ["the kind alone, from an older computer", { toolKind: "switch_mode" }],
    ])("refuses an Approve for a request that proposes a plan (%s), and still declines it on Deny", async (_case, extra) => {
        const client = clientWith([{ ...extra, options: [REJECT, ALLOW], requestId: "req-1" }]);
        const failure = await failureOf(async () => await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" }));

        expect(failure).toMatchObject({ code: HOST_PLAN });
        expect(client.answer).not.toHaveBeenCalled();

        await answerHostPermission(client, { decision: "deny", requestId: "req-1", threadId: "thread-1" });

        expect(client.answer).toHaveBeenCalledTimes(1);
    });

    it("refuses an Approve for a request of a resumed session, which the alert does not say", async () => {
        const client = clientWith([{ options: [REJECT, ALLOW], requestId: "req-1", resumed: true }]);
        const failure = await failureOf(async () => await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" }));

        expect(failure).toMatchObject({ code: HOST_RESUMED });
        expect(client.answer).not.toHaveBeenCalled();
    });

    it("still approves a request that names only a target, the alert's stated limit", async () => {
        const client = clientWith([{ options: [ALLOW], requestId: "req-1" }]);

        await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" });

        expect(client.answer).toHaveBeenCalledWith({ channel: "push-action", optionId: "allow-1", requestId: "req-1", threadId: "thread-1" });
    });

    it("fails an Approve once the request lists no allow-once option", async () => {
        const client = clientWith([{ options: [REJECT], requestId: "req-1" }]);

        expect(await failureOf(async () => await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" }))).toMatchObject({
            code: HOST_REQUEST_GONE,
        });
        expect(client.answer).not.toHaveBeenCalled();
    });

    it.each([
        ["not_waiting", "HOST_REQUEST_GONE"],
        ["busy", "HOST_BUSY"],
        ["offline", "HOST_OFFLINE"],
        ["outdated", "HOST_OUTDATED"],
        ["something-new", "HOST_REFUSED"],
        [undefined, "HOST_REFUSED"],
    ])("fails a Deny the server did not send (%s)", async (reason, code) => {
        const client = clientWith([], reason === undefined ? { sent: false } : { reason, sent: false });

        expect(await failureOf(async () => await answerHostPermission(client, { decision: "deny", requestId: "req-1", threadId: "thread-1" }))).toMatchObject({
            code,
        });
    });

    it("gives up an Approve whose pending read does not answer, aborting it and sending nothing", async () => {
        vi.useFakeTimers();

        try {
            let signal: AbortSignal | undefined;
            const client = clientWith([]);

            client.pending.mockImplementationOnce(async (_threadId, given) => {
                signal = given;

                return await new Promise<never>(() => {
                    // Never answers: the connection is not there.
                });
            });

            const failing = failureOf(async () => await answerHostPermission(client, { decision: "approve", requestId: "req-1", threadId: "thread-1" }));

            await vi.advanceTimersByTimeAsync(PENDING_READ_TIMEOUT_MS);

            expect(await failing).toMatchObject({ code: HOST_UNREACHABLE });
            expect(signal?.aborted).toBe(true);
            expect(client.answer).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("lets a failing read reach the caller: nothing was sent", async () => {
        const reading = clientWith([]);

        reading.pending.mockRejectedValueOnce(new Error("offline"));
        await expect(answerHostPermission(reading, { decision: "approve", requestId: "req-1", threadId: "thread-1" })).rejects.toThrow("offline");
        expect(reading.answer).not.toHaveBeenCalled();
    });

    it("reports an answer call that failed without a server refusal as an unknown outcome, since it may have been queued", async () => {
        const deny = { decision: "deny", requestId: "req-1", threadId: "thread-1" } as const;

        const failures = await Promise.all(
            [new Error("Unavailable offline"), new TypeError("Network request failed"), new TransportError("no envelope")].map(async (error) => {
                const answering = clientWith([]);

                answering.answer.mockRejectedValueOnce(error);

                return await failureOf(async () => await answerHostPermission(answering, deny));
            }),
        );

        for (const failure of failures) {
            expect(failure).toMatchObject({ code: HOST_ANSWER_UNKNOWN });
        }
    });

    it.each(["BAD_REQUEST", "CONFLICT", "FORBIDDEN", "NOT_FOUND", "TOO_MANY_REQUESTS", "UNAUTHORIZED"])(
        "lets the server's %s refusal reach the caller with its own code: nothing was queued",
        async (code) => {
            const answering = clientWith([]);
            const refusal = Object.assign(new Error("refused"), { code });

            answering.answer.mockRejectedValueOnce(refusal);

            expect(await failureOf(async () => await answerHostPermission(answering, { decision: "deny", requestId: "req-1", threadId: "thread-1" }))).toBe(refusal);
        },
    );

    it("reports a server error that is not a listed refusal as unknown, since it can come after the answer was queued", async () => {
        const answering = clientWith([]);

        answering.answer.mockRejectedValueOnce(Object.assign(new Error("boom"), { code: "INTERNAL" }));

        expect(await failureOf(async () => await answerHostPermission(answering, { decision: "deny", requestId: "req-1", threadId: "thread-1" }))).toMatchObject({
            code: HOST_ANSWER_UNKNOWN,
        });
    });

    it("tells the client's refusal before sending from the same code wrapping a send that failed", async () => {
        const deny = { decision: "deny", requestId: "req-1", threadId: "thread-1" } as const;
        const beforeSend = Object.assign(new Error("not queued"), { code: "OFFLINE_NOT_QUEUED" });
        const afterSend = Object.assign(new Error("not queued", { cause: new TypeError("Network request failed") }), { code: "OFFLINE_NOT_QUEUED" });
        const first = clientWith([]);
        const second = clientWith([]);

        first.answer.mockRejectedValueOnce(beforeSend);
        second.answer.mockRejectedValueOnce(afterSend);

        expect(await failureOf(async () => await answerHostPermission(first, deny))).toBe(beforeSend);
        expect(await failureOf(async () => await answerHostPermission(second, deny))).toMatchObject({ code: HOST_ANSWER_UNKNOWN });
    });

    describe("when the account that tapped is no longer the signed-in one", () => {
        const approve = { decision: "approve", requestId: "req-1", threadId: "thread-1" } as const;

        it("sends nothing and says it was skipped when the sign-out began during the pending read", async () => {
            let isCurrent = true;
            const client = clientWith([{ options: [ALLOW], requestId: "req-1" }]);

            client.pending.mockImplementationOnce(async () => {
                isCurrent = false;

                return [{ options: [ALLOW], requestId: "req-1" }];
            });

            expect(await answerHostPermission(client, approve, () => isCurrent)).toBe(false);
            expect(client.answer).not.toHaveBeenCalled();
        });

        it("sends nothing before reading when it is already gone for a Deny", async () => {
            const client = clientWith([]);

            expect(await answerHostPermission(client, { ...approve, decision: "deny" }, () => false)).toBe(false);
            expect(client.answer).not.toHaveBeenCalled();
        });

        it("does not report the request gone or a command when the read's result belongs to a sign-out", async () => {
            const client = clientWith([]);

            expect(await answerHostPermission(client, approve, () => false)).toBe(false);
        });

        it("answers and says so while the account stays current", async () => {
            const client = clientWith([{ options: [ALLOW], requestId: "req-1" }]);

            expect(await answerHostPermission(client, approve, () => true)).toBe(true);
            expect(client.answer).toHaveBeenCalledTimes(1);
        });
    });

    it("gives every failure it throws a machine code and nothing of the request", async () => {
        const approve = { decision: "approve", requestId: "req-1", threadId: "thread-1" } as const;
        const refused = await Promise.all(
            ["not_waiting", "busy", "offline", "outdated", "unknown"].map(
                async (reason) => await failureOf(async () => await answerHostPermission(clientWith([], { reason, sent: false }), { ...approve, decision: "deny" })),
            ),
        );
        const failures = [
            await failureOf(async () => await answerHostPermission(clientWith([]), approve)),
            await failureOf(async () => await answerHostPermission(clientWith([{ command: "rm -rf x", options: [ALLOW], requestId: "req-1" }]), approve)),
            ...refused,
        ];

        expect(failures).toHaveLength(7);

        for (const failure of failures) {
            expect(failure).toBeInstanceOf(HostPermissionError);
            expect((failure as HostPermissionError).code).toMatch(MACHINE_CODE);
            expect((failure as HostPermissionError).message).toBe((failure as HostPermissionError).code);
        }
    });
});
