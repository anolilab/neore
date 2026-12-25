/**
 * Workers AI takes no document input: a PDF part reaches it as a line naming the file, so the call does not fail.
 * Images pass, and so does everything for a provider that reads documents.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { GatewayLanguageModel, withoutUnreadableDocuments, withProviderToolNames } from "./gateway-language-model";

const options = {
    prompt: [
        { content: "Be brief.", role: "system" },
        {
            content: [
                { text: "What does this say?", type: "text" },
                { data: "storage:agent-files/pdf", filename: "q3.pdf", mediaType: "application/pdf", type: "file" },
                { data: "storage:agent-files/png", mediaType: "image/png", type: "file" },
            ],
            role: "user",
        },
    ],
} as unknown as LanguageModelV3CallOptions;

describe(withoutUnreadableDocuments, () => {
    it("names a document instead of sending it to Workers AI, and keeps images", () => {
        const [, user] = withoutUnreadableDocuments(options, "cloudflare").prompt;

        expect(user?.content).toStrictEqual([
            { text: "What does this say?", type: "text" },
            { text: "[Attached file: q3.pdf (application/pdf) — this model cannot read it]", type: "text" },
            { data: "storage:agent-files/png", mediaType: "image/png", type: "file" },
        ]);
    });

    it("leaves the call alone for a provider that reads documents", () => {
        expect(withoutUnreadableDocuments(options, "openrouter")).toBe(options);
    });
});

describe(withProviderToolNames, () => {
    it("cleans the name of a call and of its result alike, and leaves a good name", () => {
        const call = (toolName: string) => {
            return { input: {}, toolCallId: "c1", toolName, type: "tool-call" };
        };
        const result = (toolName: string) => {
            return { output: { type: "text", value: "ok" }, toolCallId: "c1", toolName, type: "tool-result" };
        };
        const prompt = [
            { content: [{ text: "Listing.", type: "text" }, call("mcp_Files__files.list"), call("webSearch")], role: "assistant" },
            { content: [result("mcp_Files__files.list")], role: "tool" },
        ] as unknown as LanguageModelV3CallOptions["prompt"];

        expect(withProviderToolNames(prompt)).toStrictEqual([
            { content: [{ text: "Listing.", type: "text" }, call("mcp_Files__files_list"), call("webSearch")], role: "assistant" },
            { content: [result("mcp_Files__files_list")], role: "tool" },
        ]);
    });
});

describe("a call's images", () => {
    it("leaves out an image the provider would refuse, on every call the client makes", async () => {
        const bytes = new Uint8Array(33);

        bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        new DataView(bytes.buffer).setUint32(16, 600);
        new DataView(bytes.buffer).setUint32(20, 12_000);

        const sent: string[] = [];
        const model = new GatewayLanguageModel({
            gateway: async (_path: string, init: { body: string }) => {
                sent.push(init.body);

                return Response.json({ error: { message: "stop" } }, { status: 400 });
            },
            modelApiId: "anthropic/claude-sonnet-5",
            modelId: "claude-sonnet-5",
            provider: "openrouter",
        } as unknown as ConstructorParameters<typeof GatewayLanguageModel>[0]);
        const prompt = [{ content: [{ data: bytes, mediaType: "image/png", type: "file" }], role: "user" }] as unknown as LanguageModelV3CallOptions["prompt"];

        await model.doGenerate({ prompt }).catch(() => undefined);
        await model.doStream({ prompt }).catch(() => undefined);

        expect(sent).toHaveLength(2);

        for (const body of sent) {
            expect(body).toContain("left out");
            expect(body).not.toContain("uint8array");
        }
    });
});
