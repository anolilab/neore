/** What a caller with an API key reads of its runs and of the computers, and what its stop does. The rules of a start and a send are `key-chats.test.ts`'s. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OFFERS, type Row, state } from "../../test/key-chat-fixtures";
import { HOST_STOP_TEXT } from "./lib/host-stop";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.internalMock(await importOriginal());
});

const { keyChatFixtures } = await import("../../test/key-chat-fixtures");
const {
    clear,
    envelopeOf,
    firstCall,
    firstRow,
    insertUser,
    internally,
    messageOf,
    newestSession,
    patch,
    post,
    refusedStart,
    report,
    reset,
    rows,
    run,
    send,
    settle,
    start,
} = await keyChatFixtures();
const { patchRow } = await import("../lib/patch");
const { applyHostEvents } = await import("./ingest");
const { listComputers, readKeyRun, stopKeyRun } = await import("./key-runs");
const { onAcpCallEnded } = await import("./lib/calls");
const { expireHostStream } = await import("./lib/reap");
const { sendToHost } = await import("./send");

beforeEach(reset);

afterEach(() => {
    state.harness.close();
});

describe("what a caller reads and stops", () => {
    const readRun = async (ids: Row, fields: Row = {}): Promise<Row | null> =>
        (await run(
            async (ctx) => await ctx.runQuery(readKeyRun, { streamId: ids.streamId, threadId: ids.threadId, userId: state.ownerId, ...fields }),
        )) as Row | null;
    const stopRun = async (ids: Row): Promise<Row | null> =>
        (await internally(stopKeyRun, { streamId: ids.streamId, threadId: ids.threadId, userId: state.ownerId })) as Row | null;

    const listed = async (userId: string): Promise<Row[]> => (await run(async (ctx) => await ctx.runQuery(listComputers, { userId }))) as Row[];

    it("follows a run from the start to its reply, and tells only that a request waits", async () => {
        const ids = await start();

        await expect(readRun(ids)).resolves.toStrictEqual({ error: null, status: "accepted", streamId: ids.streamId, text: null, threadId: ids.threadId });

        await post(ids, [
            { kind: "turn_start", text: "Fix the build" },
            {
                command: "rm -rf dist",
                kind: "permission_request",
                options: [{ kind: "allow_once", name: "Allow", optionId: "y" }],
                requestId: "q1",
                tool: "Bash",
            },
        ]);

        const waiting = await readRun(ids);

        expect(waiting).toMatchObject({ status: "waiting_on_person", text: null });
        expect(JSON.stringify(waiting)).not.toContain("rm -rf");

        await post(
            ids,
            [
                { kind: "permission_resolved", outcome: "allowed", requestId: "q1" },
                { kind: "text", text: "Fixed." },
                { kind: "turn_end", reason: "finished" },
            ],
            2,
        );
        await expect(readRun(ids)).resolves.toMatchObject({ error: null, status: "done", text: "Fixed." });
    });

    it("reads no run the person started, none in a locked chat and none of another account", async () => {
        const ids = await start();

        await expect(readRun(ids, { userId: await insertUser() })).resolves.toBeNull();
        await patch("threads", ids.threadId as string, { lockedAt: 1 });
        await expect(readRun(ids)).resolves.toBeNull();
        await expect(stopRun(ids)).resolves.toBeNull();

        const locked = await firstRow("threads", { _id: ids.threadId });

        await run(async (ctx) => await patchRow(ctx.db, "threads", locked as never, { lockedAt: undefined }));
        await settle();

        const own = (await internally(sendToHost, { plan: "free", requestId: "own", text: "Mine", threadId: ids.threadId, userId: state.ownerId })) as Row;

        await expect(readRun({ streamId: own.streamId, threadId: ids.threadId })).resolves.toBeNull();
        await expect(stopRun({ streamId: own.streamId, threadId: ids.threadId })).resolves.toBeNull();
        await expect(rows("persistentStreams", { status: "pending" })).resolves.toHaveLength(1);
    });

    it("names the reason and the computer's words for a prompt the agent never got", async () => {
        const ids = await start();

        await post(ids, [
            { kind: "turn_start", text: "Fix the build" },
            { askingMode: "Manual", error: "/Users/ann: no.", kind: "turn_end", reason: "failed", stop: "agent_mode" },
        ]);

        await expect(readRun(ids)).resolves.toMatchObject({
            error: { code: "agent_mode", message: expect.stringContaining("was not sent. Choose the mode Manual for this chat in the Neore window") },
            status: "error",
        });
    });

    it("does not call a prompt unsent that the agent had before the app stopped, whether the computer posts it or signs it", async () => {
        const posted = await start();

        await post(posted, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "turn_end", reason: "failed", stop: "already_sent" },
        ]);
        await expect(readRun(posted)).resolves.toMatchObject({ error: { code: "already_sent" }, status: "error" });
        await settle();
        await clear("deviceCalls");

        const signed = await start();
        const call = await firstCall("acp_send");

        await run(
            async (ctx) =>
                await onAcpCallEnded(
                    { ...ctx, now: Date.now() } as never,
                    call as never,
                    { error: "already_sent", signed: true, status: "failed" } as never,
                    Date.now(),
                ),
        );
        await expect(readRun(signed)).resolves.toMatchObject({
            error: { code: "already_sent", message: expect.stringContaining("was not sent a second time") },
            status: "error",
        });
    });

    it("names the project when no agent was started for it there, and when its prompt stayed", async () => {
        const ids = await start();
        const { hostSessionId } = await newestSession(ids.threadId as string);

        await internally(applyHostEvents, {
            deviceId: state.deviceId,
            events: [{ code: "project_untrusted", kind: "start_failed" }],
            firstSeq: 0,
            sessionId: hostSessionId,
        } as never);
        await expect(readRun(ids)).resolves.toMatchObject({
            error: { code: "project_untrusted", message: expect.stringContaining("The person looks at it under Coding agents") },
            status: "error",
        });

        // The run has said so: the next message is not answered with it once more, and starts the agent.
        await expect(send(ids.threadId as string)).resolves.toMatchObject({ streamId: expect.any(String) });
        await settle();

        const second = await start();

        await post(second, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "turn_end", reason: "failed", stop: "names_command" },
        ]);
        await expect(readRun(second)).resolves.toMatchObject({ error: { code: "names_command" }, status: "error" });
    });

    it("tells no caller what the computer said, which the person reads in the chat", async () => {
        const raw = "ENOENT: /Users/ann/secret-project/x at run (/Users/ann/app.js:1)";

        for (const end of [
            { reason: "failed" },
            { reason: "failed", stop: "not_sent" },
            { reason: "failed", stop: "agent_mode" },
            { reason: "failed", stop: "max_tokens" },
            { reason: "failed", usageLimit: {} },
            { reason: "finished" },
        ]) {
            const ids = await start();

            await post(ids, [
                { kind: "turn_start", text: "Fix the build" },
                { error: raw, kind: "turn_end", ...end },
            ]);

            const told = await readRun(ids);

            expect(told?.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
            expect(JSON.stringify(told)).not.toContain("ann");
            expect(JSON.stringify(await messageOf(ids.threadId as string, "assistant"))).toContain("secret-project");
            await settle();
        }
    });

    it("does not call it safe to send again when the agent had been heard of, whatever refusal the computer names", async () => {
        const ids = await start();

        await post(ids, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "text", text: "On it" },
            { kind: "turn_end", reason: "failed", stop: "agent_mode" },
        ]);

        await expect(readRun(ids)).resolves.toMatchObject({ error: { code: "failed" }, status: "error" });
    });

    it("has no error while it goes on after a timeout that had ended it", async () => {
        const ids = await start();

        await post(ids, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "text", text: "On it" },
        ]);
        await run(async (ctx) => await expireHostStream(ctx, (await ctx.db.get("persistentStreams", ids.streamId)) as never, Date.now()));
        await expect(readRun(ids)).resolves.toMatchObject({ error: { code: "timeout" }, status: "error" });

        await post(ids, [{ kind: "text", text: ", done." }], 2);
        await expect(readRun(ids)).resolves.toMatchObject({ error: null, status: "running" });

        await post(ids, [{ kind: "turn_end", reason: "finished" }], 3);
        await expect(readRun(ids)).resolves.toMatchObject({ error: null, status: "done" });
    });

    it("stops a run with the switch off, once", async () => {
        const ids = await start();

        await report({ keyStarts: null });

        await expect(stopRun(ids)).resolves.toMatchObject({ status: "stopped", stopped: true });
        await expect(stopRun(ids)).resolves.toMatchObject({ status: "stopped", stopped: false });
        // The prompt the computer has not taken does not run any more.
        await expect(firstCall("acp_send")).resolves.toMatchObject({ status: "expired" });
    });

    it.each<[string, Row, Row]>([
        ["an answer that was declined", { reason: "finished", stop: "refusal" }, { code: "refusal", message: HOST_STOP_TEXT.refusal }],
        ["one cut at a limit", { reason: "failed", stop: "max_tokens" }, { code: "max_tokens", message: HOST_STOP_TEXT.max_tokens }],
        ["one that did not arrive", { error: "Some output was lost.", reason: "finished" }, { code: "lost", message: HOST_STOP_TEXT.lost }],
        [
            "a used up plan",
            { error: "Out of quota.", reason: "failed", usageLimit: {} },
            { code: "usage_limit", message: expect.stringContaining("usage limit") },
        ],
        [
            "a failure of the agent's",
            { error: "It crashed.", reason: "failed" },
            { code: "failed", message: expect.stringContaining("The chat says which one") },
        ],
        ["a restart", { reason: "interrupted" }, { code: "interrupted", message: expect.stringContaining("cut off") }],
    ])("tells a caller of %s, which may have changed files", async (_case, end, error) => {
        const ids = await start();

        await post(ids, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "reasoning", text: "Hm." },
            { kind: "turn_end", ...end },
        ]);

        await expect(readRun(ids)).resolves.toMatchObject({ error, status: "error" });
    });

    it("is done with no error when the agent ended without a word", async () => {
        const ids = await start();

        await post(ids, [
            { kind: "turn_start", text: "Fix the build" },
            { kind: "turn_end", reason: "finished" },
        ]);

        await expect(readRun(ids)).resolves.toMatchObject({ error: null, status: "done" });
    });

    it.each<[string, string, Row, Row, string]>([
        ["the computer signed that it refused the message", "acp_send", { claimedAt: 5 }, { error: "refused: no", signed: true, status: "failed" }, "not_sent"],
        ["the computer never took it", "acp_send", {}, { status: "expired" }, "not_sent"],
        [
            "the computer signed that it refused the start",
            "acp_start",
            { claimedAt: 5 },
            { error: "refused: no such agent", signed: true, status: "failed" },
            "not_sent",
        ],
        [
            "the computer signed that it takes none of a key's",
            "acp_send",
            { claimedAt: 5 },
            { error: "refused: key_starts_off", signed: true, status: "failed" },
            "key_starts_off",
        ],
        // It may have run all the same: no word to send it again.
        ["the computer took it and did not answer", "acp_send", { claimedAt: 5 }, { status: "expired" }, "failed"],
        ["it was taken once and is refused on a second look", "acp_send", { claimedAt: 5 }, { error: "key_revoked", status: "failed" }, "failed"],
        ["the start was taken and did not answer", "acp_start", { claimedAt: 5 }, { status: "expired" }, "not_sent"],
    ])("says whether it is safe to send again when %s", async (_case, tool, fields, end, code) => {
        const ids = await start();
        const call = await firstCall(tool);

        await run(async (ctx) => await onAcpCallEnded({ ...ctx, now: Date.now() } as never, { ...call, ...fields } as never, end as never, Date.now()));

        await expect(readRun(ids)).resolves.toMatchObject({ error: { code }, status: "error" });
    });

    it.each([
        ["idle", true],
        // Nothing can be queued before the agent has opened, and a worktree's setup that runs for it ends with the Stop.
        ["starting", undefined],
    ])("keeps what the person queued behind the run when the session is %s", async (status, keepQueue) => {
        const ids = await start();
        const { _id } = await firstRow("acpSessions");

        await patch("acpSessions", _id as string, { status });
        await stopRun(ids);

        const cancel = envelopeOf(await firstCall("acp_cancel"));

        expect((cancel.input as Row).keepQueue).toBe(keepQueue);
    });

    it("lists the models an agent reported there, starts on one of them, and refuses any other", async () => {
        const { threadId } = await start();
        const { _id } = await firstRow("acpSessions", { threadId });

        await settle();
        await expect(refusedStart({ model: "sonnet" })).resolves.toBe("HOST_START_MODEL_UNKNOWN");
        await patch("acpSessions", _id as string, {
            agentState: {
                configOptions: [
                    {
                        category: "model",
                        choices: [
                            { name: "Opus", value: "opus" },
                            { name: "Sonnet", value: "sonnet" },
                        ],
                        currentValue: "opus",
                        id: "model",
                        name: "Model",
                    },
                ],
            },
        });

        await expect(listed(state.ownerId)).resolves.toMatchObject([
            {
                agents: [
                    {
                        models: [
                            { id: "opus", name: "Opus" },
                            { id: "sonnet", name: "Sonnet" },
                        ],
                    },
                ],
            },
        ]);

        await expect(refusedStart({ model: "gone" })).resolves.toBe("HOST_START_MODEL_UNKNOWN");
        await expect(rows("threads")).resolves.toHaveLength(1);

        const chosen = await start({ model: "sonnet" });

        await expect(firstRow("acpSessions", { threadId: chosen.threadId })).resolves.toMatchObject({
            model: { name: "Sonnet", optionId: "model", valueId: "sonnet" },
        });
        expect(envelopeOf(await firstCall("acp_start")).input).toMatchObject({ model: { optionId: "model", valueId: "sonnet" } });
    });

    it("lists what can be started where, for the account's own desktop computers alone", async () => {
        await expect(listed(state.ownerId)).resolves.toStrictEqual([
            { agents: [{ ...OFFERS[0], models: [] }], id: state.deviceId, name: "Laptop", online: true, projectIds: null, startsFromKeys: true },
        ]);
        await expect(listed(await insertUser())).resolves.toStrictEqual([]);

        await report({ keyStarts: null });
        await expect(listed(state.ownerId)).resolves.toMatchObject([{ startsFromKeys: false }]);

        await patch("devices", state.deviceId, { transport: "headless" });
        await expect(listed(state.ownerId)).resolves.toStrictEqual([]);
    });
});
