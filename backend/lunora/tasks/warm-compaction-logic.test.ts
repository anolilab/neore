/** When compacting right after a run pays, and that the request it sends starts with the run's own request, unchanged. */
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { SUMMARY_HEADER } from "../chat/lib/compressed-history";
import type { ModelRequest } from "../chat/lib/last-model-request";
import { answerText, WARM_SUMMARY_INSTRUCTION, warmCompactionPays, warmContext, warmSummaryRequest } from "./warm-compaction-logic";

const HOUR = 3_600_000;
const NOW = 1_000_000_000;

const text = (role: "assistant" | "user", value: string) => {
    return { content: [{ text: value, type: "text" as const }], role };
};
const PROMPT: LanguageModelV3Prompt = [
    { content: "You are helpful", role: "system" },
    text("user", "Report 1"),
    text("assistant", "Done 1"),
    text("user", "Report 2"),
];
const REASONED: LanguageModelV3Prompt = [
    ...PROMPT,
    {
        content: [
            { text: "Let me look", type: "reasoning" },
            { input: { q: "x" }, toolCallId: "c1", toolName: "webSearch", type: "tool-call" },
        ],
        role: "assistant",
    },
    { content: [{ output: { type: "text", value: "y".repeat(40_000) }, toolCallId: "c1", toolName: "webSearch", type: "tool-result" }], role: "tool" },
];

const request = ({
    answer = {},
    at = NOW,
    cacheRead = 48_000,
    cacheWrite = 2000,
    prompt = PROMPT,
}: { answer?: Record<string, unknown>; at?: number; cacheRead?: number; cacheWrite?: number; prompt?: LanguageModelV3Prompt } = {}): ModelRequest =>
    ({
        answer: {
            content: [{ text: "Done 2", type: "text" }],
            finishReason: { raw: "stop", unified: "stop" },
            usage: { inputTokens: { cacheRead, cacheWrite, total: 50_000 }, outputTokens: { total: 1000 } },
            warnings: [],
            ...answer,
        },
        at,
        model: {},
        options: { maxOutputTokens: 9000, prompt, tools: [{ inputSchema: {}, name: "webSearch", type: "function" }] },
    }) as unknown as ModelRequest;

describe("what is still in the provider's cache", () => {
    it("is the request, with the answer read at full price", () => {
        expect(warmContext(request(), NOW)).toStrictEqual({ contextTokens: 51_000, freshTokens: 1000, reasoningTokens: 0 });
    });

    it("is without the run's own steps when they hold reasoning, which some models drop later", () => {
        expect(warmContext(request({ prompt: REASONED }), NOW)?.freshTokens).toBeGreaterThan(10_000);
    });

    it.each([
        ["the provider cached little of it", request({ cacheRead: 10_000 })],
        ["the cache is about to expire", request({ at: NOW - 4.5 * 60_000 })],
        ["the run stopped at a tool call", request({ answer: { finishReason: { raw: "tool_use", unified: "tool-calls" } } })],
        ["the request was shortened to fit", request({ prompt: [text("user", `${SUMMARY_HEADER}\n…`), ...PROMPT] })],
    ])("is nothing to build on when %s", (_name, warm) => {
        expect(warmContext(warm, NOW)).toBeUndefined();
    });
});

describe("whether a compaction pays", () => {
    const large = { contextTokens: 51_000, foldedTokens: 30_000, freshTokens: 1000, idleMs: HOUR, reasoningTokens: 0 };

    it("does when the next run comes after the cache has expired and the cut is large", () => {
        expect(warmCompactionPays(large)).toBe(true);
    });

    it("does not within the cache's lifetime, below the size threshold, or for a small cut", () => {
        expect(warmCompactionPays({ ...large, idleMs: 5 * 60_000 })).toBe(false);
        expect(warmCompactionPays({ ...large, contextTokens: 19_000, foldedTokens: 18_000 })).toBe(false);
        expect(warmCompactionPays({ ...large, foldedTokens: 8000 })).toBe(false);
    });

    it("does not when so much would be read at full price, or reasoned, that it costs more than it saves", () => {
        expect(warmCompactionPays({ ...large, freshTokens: 30_000 })).toBe(false);
        expect(warmCompactionPays({ ...large, reasoningTokens: 6000 })).toBe(false);
    });
});

describe("the summary's request", () => {
    it("is the run's request, its answer and one message, with every setting as it was", () => {
        const warm = request();
        const { abortSignal, prompt, ...settings } = warmSummaryRequest(warm, AbortSignal.timeout(1000));
        const { prompt: sent, ...runSettings } = warm.options;

        expect(abortSignal).toBeInstanceOf(AbortSignal);
        expect(settings).toStrictEqual(runSettings);
        expect(prompt.slice(0, sent.length)).toStrictEqual(sent);
        expect(prompt.slice(sent.length)).toStrictEqual([text("assistant", "Done 2"), text("user", WARM_SUMMARY_INSTRUCTION)]);
    });

    it("marks the task's prompt for the cache when the run reasoned between its steps, and changes nothing else", () => {
        const { prompt } = warmSummaryRequest(request({ prompt: REASONED }), AbortSignal.timeout(1000));

        expect(prompt[3]).toStrictEqual({ ...REASONED[3], providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } });
        expect(prompt.slice(0, REASONED.length).toSpliced(3, 1)).toStrictEqual(REASONED.toSpliced(3, 1));
    });

    it("takes no answer that calls a tool or was cut off", () => {
        const answer = { content: [{ text: "Notes", type: "text" as const }], finishReason: { raw: undefined, unified: "stop" as const } };

        expect(answerText(answer)).toBe("Notes");
        expect(answerText({ ...answer, finishReason: { raw: undefined, unified: "length" } })).toBe("");
        expect(answerText({ ...answer, content: [...answer.content, { input: "{}", toolCallId: "c", toolName: "webSearch", type: "tool-call" }] })).toBe("");
    });
});
