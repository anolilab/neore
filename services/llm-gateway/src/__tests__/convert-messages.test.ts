/**
 * What the model actually receives for a chat request with a tool round trip.
 * The capture wraps the mock model, so the assertions are on the provider prompt
 * the AI SDK built, not on the gateway's intermediate messages.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";

import { createMockLanguageModel } from "../providers/mock-model.js";
import { convertMessages, findImageError, imageUrlError, inspectImages } from "../routes/v1/completions.js";

const CALL = { function: { arguments: '{"city":"Oslo"}', name: "get_weather" }, id: "call_1", type: "function" as const };

/** Runs the messages through the AI SDK against the mock, and returns the prompt the model was called with. */
const promptFor = async (messages: Parameters<typeof convertMessages>[0]): Promise<LanguageModelV3CallOptions["prompt"]> => {
    const base = createMockLanguageModel();
    const seen: LanguageModelV3CallOptions[] = [];
    const model = {
        ...base,
        doGenerate: async (options: LanguageModelV3CallOptions) => {
            seen.push(options);

            return base.doGenerate(options);
        },
    };

    await generateText({ messages: convertMessages(messages), model });

    return seen[0]!.prompt;
};

describe("convertMessages — tool round trip", () => {
    it("gives the model the assistant's call and the name and output of its result", async () => {
        const prompt = await promptFor([
            { content: "Weather in Oslo?", role: "user" },
            { content: null, role: "assistant", tool_calls: [CALL] },
            { content: '{"temp":5}', role: "tool", tool_call_id: "call_1" },
        ]);

        expect(prompt).toContainEqual(
            expect.objectContaining({
                content: [expect.objectContaining({ input: { city: "Oslo" }, toolCallId: "call_1", toolName: "get_weather", type: "tool-call" })],
                role: "assistant",
            }),
        );
        expect(prompt).toContainEqual(
            expect.objectContaining({
                content: [
                    expect.objectContaining({
                        output: { type: "text", value: '{"temp":5}' },
                        toolCallId: "call_1",
                        toolName: "get_weather",
                        type: "tool-result",
                    }),
                ],
                role: "tool",
            }),
        );
    });

    it("gives the model the text of a tool result sent as parts, not their JSON", () => {
        const [, tool] = convertMessages([
            { content: null, role: "assistant", tool_calls: [CALL] },
            { content: [{ text: '{"temp":5}', type: "text" }], role: "tool", tool_call_id: "call_1" },
        ]);

        expect(tool).toMatchObject({ content: [{ output: { type: "text", value: '{"temp":5}' } }] });
    });

    it("joins several text parts and keeps JSON only for parts that carry no text", () => {
        const [first, second] = convertMessages([
            {
                content: [
                    { text: "a", type: "text" },
                    { text: "b", type: "text" },
                ],
                role: "tool",
                tool_call_id: "x",
            },
            { content: [{ image_url: { url: "https://example.com/a.png" }, type: "image_url" }], role: "tool", tool_call_id: "y" },
        ]);

        expect(first).toMatchObject({ content: [{ output: { value: "ab" } }] });
        expect(second).toMatchObject({ content: [{ output: { value: '[{"image_url":{"url":"https://example.com/a.png"},"type":"image_url"}]' } }] });
    });

    it("keeps an assistant's text beside its calls, as a text part before them", () => {
        const [assistant] = convertMessages([{ content: "Checking.", role: "assistant", tool_calls: [CALL] }]);

        expect(assistant).toEqual({
            content: [
                { text: "Checking.", type: "text" },
                { input: { city: "Oslo" }, toolCallId: "call_1", toolName: "get_weather", type: "tool-call" },
            ],
            role: "assistant",
        });
    });

    it("passes arguments that are not JSON through as the string they were", () => {
        const [assistant] = convertMessages([{ content: null, role: "assistant", tool_calls: [{ ...CALL, function: { arguments: "{oops", name: "f" } }] }]);

        expect(assistant).toMatchObject({ content: [{ input: "{oops", type: "tool-call" }] });
    });

    it("takes a result's name from the call with its id, and falls back to the message name", () => {
        const converted = convertMessages([
            { content: null, role: "assistant", tool_calls: [CALL] },
            { content: "{}", role: "tool", tool_call_id: "call_1" },
            { content: "{}", role: "tool", tool_call_id: "call_1" },
            { content: "{}", name: "lookup", role: "tool", tool_call_id: "unknown" },
        ]);
        const [named, unnamed] = converted.slice(2);

        expect(named).toMatchObject({ content: [{ toolName: "get_weather" }] });
        expect(unnamed).toMatchObject({ content: [{ toolName: "lookup" }] });
    });

    it("names each result from the call before it when two turns reuse one call id", () => {
        const converted = convertMessages([
            { content: null, role: "assistant", tool_calls: [{ ...CALL, function: { arguments: "{}", name: "get_weather" } }] },
            { content: "{}", role: "tool", tool_call_id: "call_1" },
            { content: "Now the time?", role: "user" },
            { content: null, role: "assistant", tool_calls: [{ ...CALL, function: { arguments: "{}", name: "get_time" } }] },
            { content: "{}", role: "tool", tool_call_id: "call_1" },
        ]);

        expect(converted[1]).toMatchObject({ content: [{ toolName: "get_weather" }] });
        expect(converted[4]).toMatchObject({ content: [{ toolName: "get_time" }] });
    });

    it("treats a null content on a plain assistant message as empty text", () => {
        expect(convertMessages([{ content: null, role: "assistant" }])).toEqual([{ content: "", role: "assistant" }]);
    });
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";

describe("convertMessages — images", () => {
    it("gives the model an inline image as a file with its type, beside the text", async () => {
        const prompt = await promptFor([
            {
                content: [
                    { text: "What is this?", type: "text" },
                    { image_url: { url: PNG }, type: "image_url" },
                ],
                role: "user",
            },
        ]);

        const user = prompt.find((message) => message.role === "user");

        expect(user?.content).toEqual([
            expect.objectContaining({ text: "What is this?", type: "text" }),
            expect.objectContaining({ mediaType: "image/png", type: "file" }),
        ]);
    });

    it("takes the bare-string form some clients send, and never hands on an address", () => {
        const [message] = convertMessages([{ content: [{ image_url: PNG, type: "image_url" }], role: "user" }]);

        expect(message?.content).toEqual([{ image: PNG, type: "image" }]);
        // A remote address was fetched into an inline image before this; one that was not is never passed on.
        expect(() => convertMessages([{ content: [{ image_url: "https://cdn.example.com/a.png", type: "image_url" }], role: "user" }])).toThrow(
            "must be an inline image",
        );
    });

    it("leaves a message with only text, and text parts, as they were", () => {
        expect(convertMessages([{ content: "hi", role: "user" }])).toEqual([{ content: "hi", role: "user" }]);
        expect(convertMessages([{ content: [{ text: "hi", type: "text" }], role: "user" }])).toEqual([
            { content: [{ text: "hi", type: "text" }], role: "user" },
        ]);
    });
});

describe("image_url validation", () => {
    it.each([PNG, "data:image/jpeg;base64,/9j/4AAQ", "data:image/webp;base64,UklGRg==", "data:image/gif;base64,R0lGODlh", "https://cdn.example.com/a.png?x=1"])(
        "accepts %s",
        (url) => {
            expect(imageUrlError(url)).toBeUndefined();
        },
    );

    const NEEDS_URL = "An image_url part needs a url";
    const NOT_INLINE_IMAGE = "An inline image must be a base64 data: URL of a gif, jpeg, png or webp";

    it.each([
        [undefined, NEEDS_URL],
        ["", NEEDS_URL],
        ["data:text/html;base64,PGgxPg==", NOT_INLINE_IMAGE],
        ["data:image/svg+xml;base64,PHN2Zz4=", NOT_INLINE_IMAGE],
        ["data:image/png,not-base64", NOT_INLINE_IMAGE],
        ["data:image/png;base64,iVBOR w0KGgo=", NOT_INLINE_IMAGE],
        ["data:image/png;base64,A", "An inline image is not valid base64"],
        ["data:image/png;base64,iVBORw0KGgoAA", "An inline image is not valid base64"],
        ["data:image/png;base64,iVBORw0KGg=", "An inline image is not valid base64"],
        // eslint-disable-next-line unicorn/prefer-https -- the case under test: a plain http address
        ["http://cdn.example.com/a.png", "image_url rejected: Webhook URLs must use https"],
        ["https://localhost/a.png", "image_url rejected: localhost URLs are not allowed"],
        ["https://127.0.0.1/a.png", "image_url rejected: Private/reserved IP 127.0.0.1 is not allowed"],
        ["https://10.0.0.5/a.png", "image_url rejected: Private/reserved IP 10.0.0.5 is not allowed"],
        ["https://169.254.169.254/latest/meta-data", "image_url rejected: Private/reserved IP 169.254.169.254 is not allowed"],
        ["https://[::1]/a.png", "image_url rejected: IPv6 loopback is not allowed"],
        ["https://metadata.google.internal/x", "image_url rejected: Cloud metadata hosts are not allowed"],
        ["file:///etc/passwd", "image_url rejected: Webhook URLs must use https"],
        ["ftp://example.com/a.png", "image_url rejected: Webhook URLs must use https"],
        ["not a url", "image_url rejected: Invalid URL"],
    ])("refuses %j, saying why", (url, reason) => {
        expect(imageUrlError(url)).toBe(reason);
    });

    it("accepts an unpadded base64 payload of a decodable length", () => {
        expect(imageUrlError("data:image/png;base64,iVBORw0KGgo")).toBeUndefined();
        expect(imageUrlError("data:image/png;base64,iVBORw0KGg")).toBeUndefined();
        expect(imageUrlError("data:image/png;base64,iVBORw0KGgoAA")).toBe("An inline image is not valid base64");
    });

    it("refuses an inline image over the size limit", () => {
        expect(imageUrlError(`data:image/png;base64,${"A".repeat(20_000_000)}`)).toBe("An inline image is too large");
    });

    it("finds the first bad image in a user message, and ignores the arrays of other roles", () => {
        expect(findImageError([{ content: "hi", role: "user" }])).toBeUndefined();
        expect(findImageError([{ content: [{ image_url: { url: PNG }, type: "image_url" }], role: "user" }])).toBeUndefined();
        expect(
            findImageError([
                { content: [{ image_url: { url: PNG }, type: "image_url" }], role: "user" },
                { content: [{ image_url: { url: "https://10.0.0.5/a.png" }, type: "image_url" }], role: "user" },
            ]),
        ).toBe("image_url rejected: Private/reserved IP 10.0.0.5 is not allowed");
        // A tool result is replayed as text, so what it holds is never fetched and never refused.
        expect(
            findImageError([{ content: [{ image_url: { url: "https://10.0.0.5/a.png" }, type: "image_url" }], role: "tool", tool_call_id: "c" }]),
        ).toBeUndefined();
    });
});

describe("inspectImages", () => {
    const user = (...urls: string[]) => {
        return {
            content: urls.map((url) => {
                return { image_url: { url }, type: "image_url" };
            }),
            role: "user" as const,
        };
    };
    // 10,666,668 base64 characters decode to 8,000,001 bytes.
    const EIGHT_MB = `data:image/png;base64,${"A".repeat(10_666_668)}`;

    it("counts the images of a request and what its inline images leave of the 20 MB budget", () => {
        expect(inspectImages([user(PNG, "https://cdn.example.com/a.png")])).toMatchObject({ count: 2 });
        expect(inspectImages([user(EIGHT_MB)]).remainingBytes).toBeLessThan(12_000_000);
        expect(inspectImages([user(EIGHT_MB)]).remainingBytes).toBeGreaterThan(11_900_000);
        expect(inspectImages([{ content: "hi", role: "user" }])).toEqual({ count: 0, remainingBytes: 20_000_000 });
    });

    it("refuses images that together pass the budget, each being under the per-image limit", () => {
        expect(inspectImages([user(EIGHT_MB, EIGHT_MB, EIGHT_MB)]).error).toBe("The images of a request may total at most 20 MB");
    });

    it("refuses more than eight images of any kind", () => {
        // eslint-disable-next-line e18e/prefer-array-fill -- the callback form is the one unicorn/no-array-from-fill asks for
        const urls = Array.from({ length: 9 }, () => PNG);

        expect(inspectImages([user(...urls)]).error).toBe("A request may carry at most 8 images");
        expect(inspectImages([user(...urls.slice(0, 8))]).error).toBeUndefined();
    });

    it("refuses a native AI SDK image or file part, which would reach the model unchecked", () => {
        for (const type of ["image", "file"]) {
            expect(inspectImages([{ content: [{ data: PNG, image: PNG, type }], role: "user" }]).error).toBe("Send an image as an image_url part");
        }

        // Another role's array is replayed as text and is not looked at.
        expect(inspectImages([{ content: [{ image: PNG, type: "image" }], role: "tool", tool_call_id: "c" }]).error).toBeUndefined();
    });
});
