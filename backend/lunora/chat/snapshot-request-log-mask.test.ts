/**
 * The request log must not hold a snapshot token or a copied chat's text.
 *
 * Runs the generated shard Durable Object's own `sensitiveArgNames` override (fed by `LUNORA_FUNCTIONS`, whose `sensitiveArgs` codegen
 * bakes in from each `v.sensitive(...)`, even while the handler is not loaded), then the same pure functions `ShardDO.recordRequestLog`
 * calls on its result: `maskSensitiveArgs`, then `buildRequestLogRow` (the persisted row) and `emitRequestLogEvent` (the console line). It
 * does not run `recordRequestLog` itself, which needs a Durable Object runtime.
 */
import { buildRequestLogRow, emitRequestLogEvent, maskSensitiveArgs, SENSITIVE_ARG_MASK } from "lunorash/observability";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createShardDO } from "../_generated/shard";
import { LUNORA_FUNCTIONS } from "../_generated/functions";

const TOKEN = "link-value-under-test";
const TURN_TEXT = "my private question about the merger";
const TITLE = "Merger notes";
const HASH = "digest-under-test";
const THREAD_ID = "thread_abc123";

const shardPrototype = createShardDO().prototype as unknown as { sensitiveArgNames: (functionPath: string) => ReadonlySet<string> };

/** `sensitiveArgNames` reads no instance state, so the real override runs without a Durable Object runtime. */
const sensitiveNamesOf = (functionPath: string): ReadonlySet<string> => shardPrototype.sensitiveArgNames.call({}, functionPath);

/** What the shard builds for the request log, run through the same functions it calls. */
const requestLogFor = (functionPath: string, args: Record<string, unknown>, outcome: "error" | "ok") => {
    const entry = {
        cacheHit: false,
        durationMs: 3,
        errorMessage: outcome === "error" ? "boom" : undefined,
        functionPath,
        identity: undefined,
        outcome,
        redactedArgs: maskSensitiveArgs(args, sensitiveNamesOf(functionPath)),
        shardKey: "shard-1",
        tablesRead: [],
        tablesWritten: [],
        traceId: "trace-1",
        ts: 1,
        userId: "user-1",
    };

    return { entry, row: JSON.stringify(buildRequestLogRow(entry)) };
};

const SNAPSHOT_FUNCTIONS = {
    chat_copy_shared_chat: ["copySharedChat", "copySnapshot", "readCopySource", "saveCopy"],
    chat_sharing: ["getPublicThread", "getPublicThreadOwner", "readPublicThread"],
    chat_snapshots: ["getSnapshot", "resolveSnapshot"],
} as const;

describe("snapshot call arguments in the request log", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("registers the sensitive names for every snapshot and shared-chat call", () => {
        expect(sensitiveNamesOf("chat_snapshots:getSnapshot")).toEqual(new Set(["token"]));
        expect(sensitiveNamesOf("chat_copy_shared_chat:copySnapshot")).toEqual(new Set(["token"]));
        expect(sensitiveNamesOf("chat_copy_shared_chat:copySharedChat")).toEqual(new Set(["publicAccessToken"]));
        expect(sensitiveNamesOf("chat_copy_shared_chat:saveCopy")).toEqual(new Set(["sourceSnapshotHash", "title", "turns"]));
        expect(sensitiveNamesOf("chat_snapshots:resolveSnapshot")).toEqual(new Set(["tokenHash"]));

        for (const [moduleId, names] of Object.entries(SNAPSHOT_FUNCTIONS)) {
            for (const name of names) {
                const registered = LUNORA_FUNCTIONS[`${moduleId}:${name}`];

                expect(registered, `${moduleId}:${name} is registered`).toBeDefined();
                expect(registered?.sensitiveArgs?.length ?? 0, `${moduleId}:${name} carries sensitiveArgs`).toBeGreaterThan(0);
            }
        }
    });

    it("keeps ids and the thread id readable", () => {
        // `revokeSnapshot`, `listSnapshots`, `previewSnapshot` and `createSnapshot` carry ids and flags, never a token or chat text.
        for (const path of [
            "chat_snapshots:revokeSnapshot",
            "chat_snapshots:listSnapshots",
            "chat_snapshots:previewSnapshot",
            "chat_snapshots:createSnapshot",
        ]) {
            expect(sensitiveNamesOf(path), path).toEqual(new Set());
        }

        expect(sensitiveNamesOf("chat_copy_shared_chat:saveCopy").has("sourceThreadId")).toBe(false);
        expect(sensitiveNamesOf("chat_copy_shared_chat:saveCopy").has("userId")).toBe(false);
    });

    it.each(["error", "ok"] as const)("masks a snapshot token in the persisted row and the console line (%s)", (outcome) => {
        const log = vi.spyOn(console, outcome === "error" ? "error" : "log").mockImplementation(() => undefined);
        const { entry, row } = requestLogFor("chat_snapshots:getSnapshot", { token: TOKEN }, outcome);

        emitRequestLogEvent(entry);

        // The mask is applied to the argument first; the row writer's own key-name redaction then renders a `token` key as `<TOKEN>`.
        expect(entry.redactedArgs).toEqual({ token: SENSITIVE_ARG_MASK });
        expect(row).not.toContain(TOKEN);

        const line = String(log.mock.calls[0]?.[0]);

        expect(line).not.toContain(TOKEN);
    });

    it("masks a copied chat's text, title and source hash, and leaves the ids", () => {
        const { entry, row } = requestLogFor(
            "chat_copy_shared_chat:saveCopy",
            {
                sourceSnapshotHash: HASH,
                sourceThreadId: THREAD_ID,
                title: TITLE,
                turns: [{ createdAt: 1, role: "user", text: TURN_TEXT }],
                userId: "user-1",
            },
            "ok",
        );

        for (const secret of [HASH, TITLE, TURN_TEXT]) {
            expect(row).not.toContain(secret);
        }

        expect(row).toContain(SENSITIVE_ARG_MASK);

        // Control: with no sensitive names the same call lands in the row in plaintext, so the assertions above can fail.
        const unmasked = JSON.stringify(buildRequestLogRow({ ...entry, redactedArgs: maskSensitiveArgs({ title: TITLE }, new Set()) }));

        expect(unmasked).toContain(TITLE);

        expect(entry.redactedArgs).toMatchObject({ sourceSnapshotHash: SENSITIVE_ARG_MASK, title: SENSITIVE_ARG_MASK, turns: SENSITIVE_ARG_MASK });
        expect(entry.redactedArgs).toMatchObject({ sourceThreadId: THREAD_ID, userId: "user-1" });
    });

    it.each([
        "chat_copy_shared_chat:copySharedChat",
        "chat_copy_shared_chat:readCopySource",
        "chat_sharing:getPublicThread",
        "chat_sharing:getPublicThreadOwner",
        "chat_sharing:readPublicThread",
    ])("masks a public-link token in %s", (functionPath) => {
        const { entry, row } = requestLogFor(functionPath, { publicAccessToken: TOKEN }, "ok");

        expect(entry.redactedArgs).toEqual({ publicAccessToken: SENSITIVE_ARG_MASK });
        expect(row).not.toContain(TOKEN);
    });

    it("masks the token hash a snapshot is resolved by", () => {
        const { entry, row } = requestLogFor("chat_snapshots:resolveSnapshot", { tokenHash: HASH, viewerId: "user-1" }, "ok");

        expect(entry.redactedArgs).toEqual({ tokenHash: SENSITIVE_ARG_MASK, viewerId: "user-1" });
        expect(row).not.toContain(HASH);
    });
});

describe("streamed reply text in the request log", () => {
    const STREAM_ID = "stream_abc123";
    const REPLY_TEXT = "my private streamed reply";
    const REASONING = "private reasoning";
    const PROGRESS_MESSAGE = "private tool progress";

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("registers the sensitive names of the streamed reply writes", () => {
        expect([...sensitiveNamesOf("chat_streaming_persistent_library:addChunk")].toSorted((a, b) => a.localeCompare(b))).toEqual([
            "reasoning",
            "text",
            "toolProgress",
        ]);
        expect([...sensitiveNamesOf("chat_streaming_persistent_library:finishStoppedReply")].toSorted((a, b) => a.localeCompare(b))).toEqual([
            "pendingReasoning",
            "pendingText",
        ]);
    });

    it("masks chunk text, reasoning and tool-progress messages but keeps the stream id", () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const { entry, row } = requestLogFor(
            "chat_streaming_persistent_library:addChunk",
            {
                final: false,
                reasoning: REASONING,
                streamId: STREAM_ID,
                text: REPLY_TEXT,
                toolProgress: { message: PROGRESS_MESSAGE, serverName: "Docs", toolCallId: "call_1", toolName: "index" },
            },
            "ok",
        );

        emitRequestLogEvent(entry);

        expect(entry.redactedArgs).toEqual({
            final: false,
            reasoning: SENSITIVE_ARG_MASK,
            streamId: STREAM_ID,
            text: SENSITIVE_ARG_MASK,
            toolProgress: SENSITIVE_ARG_MASK,
        });

        for (const secret of [REPLY_TEXT, REASONING, PROGRESS_MESSAGE]) {
            expect(row).not.toContain(secret);
        }

        expect(row).toContain(STREAM_ID);

        const line = String(log.mock.calls[0]?.[0]);

        for (const secret of [REPLY_TEXT, REASONING, PROGRESS_MESSAGE]) {
            expect(line).not.toContain(secret);
        }

        expect(line).toContain(STREAM_ID);
    });

    it("masks the owed reply text of a stopped run but keeps the stream id", () => {
        const { entry, row } = requestLogFor(
            "chat_streaming_persistent_library:finishStoppedReply",
            {
                continuation: false,
                order: 1,
                pendingReasoning: REASONING,
                pendingText: REPLY_TEXT,
                promptMessageId: "prompt_1",
                streamId: STREAM_ID,
            },
            "ok",
        );

        expect(entry.redactedArgs).toMatchObject({
            pendingReasoning: SENSITIVE_ARG_MASK,
            pendingText: SENSITIVE_ARG_MASK,
            streamId: STREAM_ID,
        });
        expect(row).not.toContain(REPLY_TEXT);
        expect(row).not.toContain(REASONING);
        expect(row).toContain(STREAM_ID);
    });
});

describe("share-link, invite and guest tokens in the request log", () => {
    // Every argument below is a bearer value: whoever holds it reads the page, workflow or thread, or joins it.
    it.each([
        ["agent_sharing:createThreadInvite", ["inviteToken"]],
        ["agent_sharing:getThreadInvite", ["inviteToken"]],
        ["agent_threads:getThreadByPublicToken", ["publicAccessToken"]],
        ["agent_threads:updateThreadVisibility", ["publicAccessToken"]],
        ["chat_guest_links:getGuestView", ["guestToken", "linkToken"]],
        ["chat_guest_links:postGuestMessage", ["guestToken", "linkToken"]],
        ["chat_sharing:acceptThreadInvite", ["inviteToken"]],
        ["pages_sharing:acceptPageInvite", ["token"]],
        ["pages_sharing:getPageInviteOwner", ["tokenHash"]],
        ["pages_sharing:getPublicPage", ["publicAccessToken"]],
        ["pages_sharing:getPublicPageOwner", ["publicAccessToken"]],
        ["pages_sharing:readPublicPage", ["publicAccessToken"]],
        ["pages_sharing:redeemPageInvite", ["token"]],
        ["workflow_gallery:getPublicWorkflow", ["publicAccessToken"]],
        ["workflow_gallery:getPublicWorkflowOwner", ["publicAccessToken"]],
        ["workflow_gallery:readPublicWorkflow", ["publicAccessToken"]],
    ] as const)("registers %s as sensitive", (functionPath, names) => {
        expect([...sensitiveNamesOf(functionPath)].toSorted((a, b) => a.localeCompare(b))).toEqual([...names]);
    });

    it("masks a guest link token and keeps the text of the post out of the mask", () => {
        const { entry, row } = requestLogFor(
            "chat_guest_links:postGuestMessage",
            { guestToken: TOKEN, linkToken: HASH, requestId: "req-1", text: "hello" },
            "ok",
        );

        expect(entry.redactedArgs).toMatchObject({ guestToken: SENSITIVE_ARG_MASK, linkToken: SENSITIVE_ARG_MASK, requestId: "req-1" });
        expect(row).not.toContain(TOKEN);
        expect(row).not.toContain(HASH);
    });
});
