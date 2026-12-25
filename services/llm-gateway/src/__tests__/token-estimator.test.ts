/**
 * Tests for token estimation and middle-out compression.
 */
import { describe, expect, it } from "vitest";

import { applyMiddleOut, estimateInputTokensUpperBound, estimateMessageTokens, estimateTokens } from "../lib/token-estimator.js";

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

describe("estimateMessageTokens", () => {
    it("returns 0 for empty messages list with no system", () => {
        expect(estimateMessageTokens([])).toBe(0);
    });

    it("counts system prompt tokens", () => {
        const tokens = estimateMessageTokens([], "Hello world");

        // "Hello world" = 11 chars / 4 = 2.75 → ceil = 3, + 4 overhead = 7
        expect(tokens).toBe(7);
    });

    it("counts message content tokens with overhead", () => {
        const messages = [{ content: "Hello", role: "user" }];
        // "Hello" = 5 chars / 4 = 1.25 → ceil = 2, + 4 overhead = 6
        const tokens = estimateMessageTokens(messages);

        expect(tokens).toBe(6);
    });

    it("handles array content parts", () => {
        const messages = [
            {
                content: [
                    { text: "What is", type: "text" }, // 7 chars
                    { text: " this?", type: "text" }, // 6 chars
                ],
                role: "user",
            },
        ];
        // 13 chars / 4 = 3.25 → ceil = 4, + 4 = 8
        const tokens = estimateMessageTokens(messages);

        expect(tokens).toBe(8);
    });

    it("accumulates tokens across multiple messages", () => {
        const messages = [
            { content: "Hi", role: "user" }, // 2 chars → ceil(0.5)=1 + 4 = 5
            { content: "Hello", role: "assistant" }, // 5 chars → ceil(1.25)=2 + 4 = 6
        ];
        const tokens = estimateMessageTokens(messages);

        expect(tokens).toBe(11);
    });
});

describe("estimateMessageTokens — images", () => {
    it("counts an image as about a thousand tokens, not the length of the data that carries it", () => {
        const big = `data:image/png;base64,${"A".repeat(5_000_000)}`;
        const wire = estimateMessageTokens([
            {
                content: [
                    { text: "look", type: "text" },
                    { image_url: { url: big }, type: "image_url" },
                ],
                role: "user",
            },
        ]);
        const sdk = estimateMessageTokens([
            {
                content: [
                    { text: "look", type: "text" },
                    { image: big, type: "image" },
                ],
                role: "user",
            },
        ]);

        for (const tokens of [wire, sdk]) {
            expect(tokens).toBeGreaterThan(1000);
            expect(tokens).toBeLessThan(1100);
        }
    });
});

describe("estimateTokens", () => {
    it("returns withinLimit=true when under threshold", () => {
        const messages = [{ content: "Hi", role: "user" }];
        const result = estimateTokens(messages, 1000);

        expect(result.withinLimit).toBe(true);
        expect(result.overflowBy).toBe(0);
    });

    it("returns withinLimit=false and overflowBy>0 when over threshold", () => {
        // Generate a large message
        const largeContent = "a".repeat(4000); // ~1000 tokens
        const messages = [{ content: largeContent, role: "user" }];
        const result = estimateTokens(messages, 100, undefined, 0.95);

        expect(result.withinLimit).toBe(false);
        expect(result.overflowBy).toBeGreaterThan(0);
        expect(result.estimatedTokens).toBeGreaterThan(95); // 95% of 100
    });

    it("respects custom threshold", () => {
        const messages = [{ content: "a".repeat(400), role: "user" }]; // ~100 tokens
        // With threshold=0.5, limit = 50 tokens
        const result = estimateTokens(messages, 100, undefined, 0.5);

        expect(result.withinLimit).toBe(false);
    });

    it("includes system prompt in estimate", () => {
        const system = "a".repeat(4000); // ~1000 tokens
        const messages = [{ content: "Hi", role: "user" }];
        const result = estimateTokens(messages, 100, system, 0.95);

        expect(result.withinLimit).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// Middle-out compression
// ---------------------------------------------------------------------------

describe("applyMiddleOut", () => {
    it("drops a tool result together with the message that precedes it, never alone", () => {
        const messages = [
            { content: "small question", role: "user" },
            { content: "y".repeat(4000), role: "assistant" },
            { content: "tiny result", role: "tool" },
            { content: "latest", role: "user" },
            { content: "reply", role: "assistant" },
        ];

        // Dropping only the big assistant message would fit the budget and orphan the tool result.
        const result = applyMiddleOut(messages, 1000, 1);

        expect(result.compressed).toBe(true);
        expect(result.messages.some((message) => message.role === "tool")).toBe(false);
    });

    it("returns compressed=false when already within limit", () => {
        const messages = [
            { content: "Hello", role: "user" },
            { content: "Hi", role: "assistant" },
        ];
        const result = applyMiddleOut(messages, 100_000);

        expect(result.compressed).toBe(false);
        expect(result.messages).toEqual(messages);
    });

    it("removes middle messages to fit context window", () => {
        // 20 messages, each ~250 tokens → total ~5000 tokens
        const messages: { content: string; role: string }[] = [];

        for (let i = 0; i < 10; i++) {
            // ~125 tokens each
            messages.push({ content: "a".repeat(500), role: "user" }, { content: "b".repeat(500), role: "assistant" });
        }

        // contextWindow = 1000 tokens → 90% = 900 tokens
        const result = applyMiddleOut(messages, 1000);

        expect(result.compressed).toBe(true);
        expect(result.compressedTokens).toBeLessThanOrEqual(900);
        expect(result.originalTokens).toBeGreaterThan(900);
    });

    it("preserves the last keepPairs user/assistant pairs", () => {
        const messages: { content: string; role: string }[] = [];

        for (let i = 0; i < 6; i++) {
            messages.push(
                { content: `user message ${i} ${"a".repeat(400)}`, role: "user" },
                { content: `assistant reply ${i} ${"b".repeat(400)}`, role: "assistant" },
            );
        }

        const result = applyMiddleOut(messages, 1000, 3);

        // Last 3 pairs = last 6 messages
        const lastUserMessage = messages[messages.length - 2]!;
        const lastAssistantMessage = messages[messages.length - 1]!;

        const resultContent = result.messages.map((m) => m.content);

        expect(resultContent).toContain(lastUserMessage.content);
        expect(resultContent).toContain(lastAssistantMessage.content);
    });

    it("injects a compression notice when messages are removed", () => {
        const messages: { content: string; role: string }[] = [];

        for (let i = 0; i < 10; i++) {
            messages.push({ content: "a".repeat(500), role: "user" }, { content: "b".repeat(500), role: "assistant" });
        }

        const result = applyMiddleOut(messages, 1000);

        if (result.compressed) {
            const notice = result.messages[0];

            expect(notice?.role).toBe("system");
            expect(notice?.content).toContain("truncated");
        }
    });

    it("handles conversation shorter than keepPairs threshold", () => {
        // Only 1 pair — should not crash
        const messages = [
            { content: "a".repeat(300), role: "user" },
            { content: "b".repeat(300), role: "assistant" },
        ];
        // Very tight context window
        const result = applyMiddleOut(messages, 50, 3);

        // With only 1 pair and keepPairs=3, no middle messages to remove
        // compression notice still added but no messages removed
        expect(result).toBeDefined();
    });

    it("returns originalTokens and compressedTokens", () => {
        const messages: { content: string; role: string }[] = [];

        for (let i = 0; i < 10; i++) {
            messages.push({ content: "a".repeat(500), role: "user" }, { content: "b".repeat(500), role: "assistant" });
        }

        const result = applyMiddleOut(messages, 500);

        expect(result.originalTokens).toBeGreaterThan(0);
        expect(result.compressedTokens).toBeGreaterThan(0);

        if (result.compressed) {
            expect(result.originalTokens).toBeGreaterThan(result.compressedTokens);
        }
    });
});

describe("estimateInputTokensUpperBound", () => {
    const user = (content: unknown) => [{ content, role: "user" }];

    it("charges ASCII at two characters a token, above the four the pre-flight estimate assumes", () => {
        expect(estimateInputTokensUpperBound(user("a".repeat(1000)))).toBe(500 + 4);
        expect(estimateMessageTokens(user("a".repeat(1000)))).toBe(250 + 4);
    });

    it("charges a non-ASCII character at its UTF-8 bytes, which no tokenizer exceeds", () => {
        // 1,000 CJK characters are 3,000 bytes; chars/4 would say 250 tokens.
        expect(estimateInputTokensUpperBound(user("日".repeat(1000)))).toBe(3000 + 4);
        // Two-byte letters, and an emoji (a surrogate pair, 4 bytes).
        expect(estimateInputTokensUpperBound(user("é".repeat(10)))).toBe(20 + 4);
        expect(estimateInputTokensUpperBound(user("😀"))).toBe(4 + 4);
    });

    it("counts text parts, an image at the reserved 2,000, tool definitions, and the per-message overhead", () => {
        const parts = [
            { text: "hello", type: "text" },
            { image_url: { url: "data:image/png;base64,AAAA" }, type: "image_url" },
        ];
        const tools = [{ function: { name: "t" }, type: "function" }];

        expect(estimateInputTokensUpperBound(user(parts))).toBe(Math.ceil(5 / 2) + 2000 + 4);
        expect(estimateInputTokensUpperBound(user("x"), tools)).toBe(Math.ceil(JSON.stringify(tools).length / 2) + 1 + 4);
        expect(estimateInputTokensUpperBound([...user("x"), ...user("y")])).toBe(2 + 8);
    });
});
