import { describe, expect, it } from "vitest";

import { createUsageReader } from "./usage";

const read = (text: string, size = 7) => {
    const reader = createUsageReader();
    const bytes = Buffer.from(text);

    for (let index = 0; index < bytes.length; index += size) {
        reader.push(bytes.subarray(index, index + size));
    }

    return reader.counts();
};

const stream = (events: ReadonlyArray<Record<string, unknown> & { type: string }>): string =>
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

/** A Messages stream: the usage of its `message_start`, the reply, and the usage of its `message_delta`. */
const messages = (start: Record<string, unknown>, delta: Record<string, unknown>): string =>
    stream([
        { message: { content: [], id: "msg_1", model: "m", role: "assistant", type: "message", usage: start }, type: "message_start" },
        { content_block: { text: "", type: "text" }, index: 0, type: "content_block_start" },
        { delta: { text: 'The "usage": {"input_tokens": 1} of it', type: "text_delta" }, index: 0, type: "content_block_delta" },
        { index: 0, type: "content_block_stop" },
        { delta: { stop_reason: "end_turn", stop_sequence: null }, type: "message_delta", usage: delta },
        { type: "message_stop" },
    ]);

const START = { cache_creation_input_tokens: 600, cache_read_input_tokens: 9000, input_tokens: 400, output_tokens: 1 };

describe(createUsageReader, () => {
    // As it comes over a slow and a fast network: the second holds the whole stream in one piece.
    describe.each([7, 1_000_000])("in pieces of %i bytes", (size) => {
        it.each([
            ["leaves the prompt out", START, { output_tokens: 40 }],
            ["repeats the prompt", START, { ...START, output_tokens: 40 }],
            ["repeats only what was not cached", START, { input_tokens: 400, output_tokens: 40 }],
            ["states an empty prompt", START, { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 0, output_tokens: 40 }],
            ["states no cache", START, { cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 40 }],
            ["is the first to know the prompt", { input_tokens: 0, output_tokens: 0 }, { ...START, output_tokens: 40 }],
            ["corrects an estimate", { input_tokens: 10_050, output_tokens: 0 }, { ...START, output_tokens: 40 }],
        ])("counts the whole Messages prompt once when the end %s", (_label, start, delta) => {
            expect(read(messages(start, delta), size)).toStrictEqual({ cachedTokens: 9000, completionTokens: 40, promptTokens: 10_000 });
        });

        it("adds nothing to a Responses prompt, which holds the cached tokens already", () => {
            const response = { id: "resp_1", object: "response", output: [], usage: null };
            const usage = {
                input_tokens: 10_000,
                input_tokens_details: { cached_tokens: 9000 },
                output_tokens: 40,
                output_tokens_details: { reasoning_tokens: 8 },
                total_tokens: 10_040,
            };
            const text = stream([
                { response, type: "response.created" },
                { delta: "Hi", type: "response.output_text.delta" },
                { response: { ...response, usage }, type: "response.completed" },
            ]);

            expect(read(text, size)).toStrictEqual({ cachedTokens: 9000, completionTokens: 40, promptTokens: 10_000 });
        });

        it("adds nothing to a Chat Completions prompt, also when the server names the cached tokens in both ways", () => {
            const usage = { cache_read_input_tokens: 9000, completion_tokens: 40, prompt_tokens: 10_000, prompt_tokens_details: { cached_tokens: 9000 } };
            const text = `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" }, index: 0 }], usage: null })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`;

            expect(read(text, size)).toStrictEqual({ cachedTokens: 9000, completionTokens: 40, promptTokens: 10_000 });
        });

        it("counts the whole prompt of a Messages answer that is not streamed", () => {
            const text = JSON.stringify({ content: [{ text: "Hi", type: "text" }], type: "message", usage: { ...START, output_tokens: 40 } });

            expect(read(text, size)).toStrictEqual({ cachedTokens: 9000, completionTokens: 40, promptTokens: 10_000 });
        });
    });

    it.each([
        [
            "Chat Completions",
            'data: {"choices":[{"delta":{"content":"\\"usage\\": {"}}],"usage":null}\n\ndata: {"choices":[],"usage":{"completion_tokens":3,"prompt_tokens":31,"prompt_tokens_details":{"cached_tokens":24}}}\n\ndata: [DONE]\n\n',
            { cachedTokens: 24, completionTokens: 3, promptTokens: 31 },
        ],
        [
            "Responses",
            'event: response.completed\ndata: {"response":{"usage":{"input_tokens":10,"input_tokens_details":{"cached_tokens":4},"output_tokens":5}}}\n\n',
            { cachedTokens: 4, completionTokens: 5, promptTokens: 10 },
        ],
        [
            "Messages",
            'data: {"message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":40}}\n\n',
            { completionTokens: 40, promptTokens: 12 },
        ],
        ["an answer that is not streamed", '{"choices":[],"usage":{"completion_tokens":1,"prompt_tokens":2}}', { completionTokens: 1, promptTokens: 2 }],
        ["an answer with no counts", 'data: {"choices":[]}\n\n', {}],
    ])("reads %s however the network cuts it", (_label, text, counts) => {
        expect(read(text)).toStrictEqual(counts);
    });

    it("reads the end of a very long line", () => {
        expect(read(`{"text":"${"x".repeat(600_000)}","usage":{"completion_tokens":9}}`, 65_536)).toStrictEqual({ completionTokens: 9 });
    });
});
