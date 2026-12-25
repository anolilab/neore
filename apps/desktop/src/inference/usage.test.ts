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

describe(createUsageReader, () => {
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
