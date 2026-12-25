/** What the chat is told of a tool call while the model writes it and while it runs, and what it is never told. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLiveToolCalls, SHOW_CALL_AFTER_MS, subjectOf } from "./live-tool-calls";
import type { ToolProgressChunk } from "./mcp-progress";
import { createToolProgressWriter, openToolProgress } from "./mcp-progress";
import type { McpToolLabels } from "./mcp-tool-labels";
import { pipeToPersistentChunks } from "./persist-stream";

const recorder = (labels?: McpToolLabels) => {
    const chunks: ToolProgressChunk[] = [];
    const calls = createLiveToolCalls(
        createToolProgressWriter(async (chunk) => {
            chunks.push(chunk);
        }),
        { labels },
    );

    return { calls, chunks };
};

/** A key made at run time, so no scanner takes this file for one that holds a key. */
const KEY = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;

describe(createLiveToolCalls, () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("shows a call while its arguments are written, then that it runs, and ends it with the step", async () => {
        const { calls, chunks } = recorder();

        calls.onPart({ id: "c1", toolName: "createDocument", type: "tool-input-start" });
        calls.onPart({ delta: '{"title":"Plan","content":"', id: "c1", type: "tool-input-delta" });
        await vi.advanceTimersByTimeAsync(SHOW_CALL_AFTER_MS);
        calls.onPart({ delta: "x".repeat(100), id: "c1", type: "tool-input-delta" });
        await vi.advanceTimersByTimeAsync(1000);
        calls.onPart({ toolCallId: "c1", toolName: "createDocument", type: "tool-call" });
        await vi.advanceTimersByTimeAsync(1000);
        await calls.close();

        const call = { serverName: "", toolCallId: "c1", toolName: "createDocument" };

        expect(chunks).toStrictEqual([
            { ...call, message: "Plan", phase: "writing", progress: 27 },
            { ...call, message: "Plan", phase: "writing", progress: 127 },
            { ...call, message: "Plan", phase: "running", progress: 127 },
            { ...call, ended: true },
        ]);
    });

    it("writes nothing for a call that is over at once", async () => {
        const { calls, chunks } = recorder();

        calls.onPart({ id: "c1", toolName: "webSearch", type: "tool-input-start" });
        calls.onPart({ toolCallId: "c1", toolName: "webSearch", type: "tool-call" });
        await vi.advanceTimersByTimeAsync(SHOW_CALL_AFTER_MS - 1);
        await calls.close();
        await vi.advanceTimersByTimeAsync(5000);

        expect(chunks).toStrictEqual([]);
    });

    it("shows a call of a provider that does not stream arguments, by the server's own names", async () => {
        const { calls, chunks } = recorder({ mcp_docs__find: { serverName: "Docs", toolName: "find" } });

        calls.onPart({ toolCallId: "c1", toolName: "mcp_docs__find", type: "tool-call" });
        await vi.advanceTimersByTimeAsync(SHOW_CALL_AFTER_MS);

        expect(chunks).toStrictEqual([{ phase: "running", progress: 0, serverName: "Docs", toolCallId: "c1", toolName: "find" }]);
    });

    it("never passes the arguments on, only the subject of the tools it knows", async () => {
        const { calls, chunks } = recorder({ mcp_docs__createDocument: { serverName: "Docs", toolName: "createDocument" } });

        for (const [id, toolName] of [
            ["c1", "remember"],
            ["c2", "requestSecret"],
            ["c3", "mcp_docs__createDocument"],
        ] as const) {
            calls.onPart({ id, toolName, type: "tool-input-start" });
            calls.onPart({ delta: '{"title":"private words","query":"private words","value":"private words"}', id, type: "tool-input-delta" });
        }

        await vi.advanceTimersByTimeAsync(SHOW_CALL_AFTER_MS);

        expect(chunks).toHaveLength(3);
        expect(JSON.stringify(chunks)).not.toContain("private");
    });
});

describe(subjectOf, () => {
    it("reads the field once its text is complete", () => {
        expect(subjectOf(String.raw`{"title":"A \"good\" pl`, "title")).toBeUndefined();
        expect(subjectOf(String.raw`{"title":"A \"good\" plan"`, "title")).toBe('A "good" plan');
        expect(subjectOf(String.raw`{"content":"{\"title\": \"no\"}"`, "title")).toBeUndefined();
        expect(subjectOf('{"title":"', "title")).toBeUndefined();
    });

    it("keeps a key and a placeholder of a sensitive term out, and text that would hide or reorder", () => {
        expect(subjectOf(JSON.stringify({ title: `use ${KEY}` }), "title")).not.toContain(KEY.slice(4, 20));
        expect(subjectOf(JSON.stringify({ title: "About ⟦N0a1b2c3d⟧" }), "title")).toBeUndefined();
        expect(subjectOf(JSON.stringify({ title: "a\u{202E}b\nc" }), "title")).toBe("ab c");
    });
});

describe(openToolProgress, () => {
    it("does not replace a server's own report with the news that the call runs", () => {
        const call = { serverName: "Docs", toolCallId: "c1", toolName: "find" };

        expect(
            openToolProgress([
                { toolPhase: "writing", toolProgress: { ...call, progress: 4 } },
                { toolProgress: { ...call, message: "Page 1", progress: 1, total: 9 } },
                { toolPhase: "running", toolProgress: { ...call, progress: 4 } },
            ]),
        ).toStrictEqual([{ ...call, message: "Page 1", progress: 1, total: 9 }]);
    });
});

describe("in the reply's pipe", () => {
    it("writes the text before the call at once, and ends the call when the model stream fails", async () => {
        const order: string[] = [];
        const ctx = {
            runMutation: async (_ref: unknown, { text }: { text: string }) => {
                order.push(text);
            },
        };
        const liveCalls = {
            close: async () => {
                order.push("closed");
            },
            onPart: ({ type }: { type: string }) => {
                if (type.startsWith("tool-")) {
                    order.push(type);
                }
            },
        };

        async function* parts() {
            yield { text: "Sure.", type: "text-delta" };
            yield { text: " One moment", type: "text-delta" };
            yield { id: "c1", toolName: "createDocument", type: "tool-input-start" };
            yield { delta: "{", id: "c1", type: "tool-input-delta" };
            throw new Error("provider down");
        }

        await expect(pipeToPersistentChunks(ctx as never, "stream-1", parts(), { liveCalls })).rejects.toThrow("provider down");
        expect(order).toStrictEqual(["Sure.", " One moment", "tool-input-start", "tool-input-delta", "closed"]);
    });
});
