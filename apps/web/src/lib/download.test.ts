// @vitest-environment jsdom

import type { Doc } from "@neore/backend/dataModel";
import JsZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CONTEXT_RESET_NOTE, formatAsMarkdown, handleDownload } from "./download";

const thread = { _creationTime: Date.UTC(2026, 9, 19), title: "Plan" } as Doc<"threads">;
const toolRow = {
    _creationTime: 3,
    message: { content: [{ output: { type: "json", value: { ok: true } }, type: "tool-result" }], role: "tool" },
    text: undefined,
    tool: true,
};
const messages = [
    toolRow,
    { _creationTime: 1, message: { role: "user" }, text: "First line\nSecond line" },
    { _creationTime: 2, message: { role: "assistant" }, text: "Done." },
] as unknown as Doc<"messages">[];

/** Runs an export and returns the blob it handed to the browser. */
const exported = async (format: Parameters<typeof handleDownload>[2], rows: Doc<"messages">[] = messages): Promise<Blob> => {
    const createObjectURL = vi.fn((_blob: Blob) => "blob:test");

    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    await handleDownload(thread, rows, format);

    return createObjectURL.mock.calls[0]![0];
};

describe("chat export", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("puts every line of a text export on its own line", async () => {
        const blob = await exported("txt");
        const text = await blob.text();

        expect(text).toContain("User: First line\nSecond line\nAssistant: Done.");
        expect(text).not.toContain(String.raw`\n`);
    });

    it("never exports a command's report as something the user said", async () => {
        const report = {
            _creationTime: 4,
            message: { content: [{ providerOptions: { neore: { commandOutput: true } }, text: "[Background command ended]", type: "text" }], role: "user" },
            text: "[Background command ended]",
        } as unknown as Doc<"messages">;

        const blob = await exported("txt", [report]);

        await expect(blob.text()).resolves.toContain("Command Report: [Background command ended]");
        expect(formatAsMarkdown(thread, [report])).toContain("> **Command Report**\n> [Background command ended]");
        expect(formatAsMarkdown(thread, [report])).not.toContain("### User");
    });

    it("exports a tool result's output, not a placeholder", async () => {
        const blob = await exported("txt");
        const text = await blob.text();

        expect(text).toContain('Tool Output: {"ok":true}');
        expect(text).not.toContain("No result");
    });

    it("exports every result part of a tool message, in order", async () => {
        const multi = {
            _creationTime: 4,
            message: {
                content: [
                    { output: { type: "text", value: "first" }, type: "tool-result" },
                    { output: { type: "text", value: "second" }, type: "tool-result" },
                ],
                role: "tool",
            },
            text: undefined,
            tool: true,
        } as unknown as Doc<"messages">;

        const blob = await exported("txt", [multi]);

        expect(await blob.text()).toContain("Tool Output: first\nsecond");
    });

    it("writes a null tool output as null, not as a placeholder", async () => {
        const nullOutput = {
            _creationTime: 6,
            message: { content: [{ output: { type: "json", value: null }, type: "tool-result" }], role: "tool" },
            text: undefined,
            tool: true,
        } as unknown as Doc<"messages">;

        const blob = await exported("txt", [nullOutput]);

        expect(await blob.text()).toContain("Tool Output: null");
        expect(await blob.text()).not.toContain("No result");
    });

    it("writes the reason of a denied tool call, not a placeholder", async () => {
        const denied = {
            _creationTime: 8,
            message: { content: [{ output: { reason: "Not allowed to delete files", type: "execution-denied" }, type: "tool-result" }], role: "tool" },
            text: undefined,
            tool: true,
        } as unknown as Doc<"messages">;

        const blob = await exported("txt", [denied]);
        const text = await blob.text();

        expect(text).toContain("Tool Output: Not allowed to delete files");
        expect(text).not.toContain("No result");
    });

    it("names an image in a tool output instead of exporting its bytes", async () => {
        const image = {
            _creationTime: 7,
            message: {
                content: [
                    {
                        output: {
                            type: "content",
                            value: [
                                { text: "Chart ready", type: "text" },
                                { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", mediaType: "image/png", type: "image-data" },
                            ],
                        },
                        type: "tool-result",
                    },
                ],
                role: "tool",
            },
            text: undefined,
            tool: true,
        } as unknown as Doc<"messages">;

        const blob = await exported("txt", [image]);
        const text = await blob.text();

        expect(text).toContain("Chart ready\n[image: image/png]");
        expect(text).not.toContain("iVBORw0KGgo");
    });

    it("labels an assistant message that made a tool call as the assistant, not as tool output", async () => {
        const call = {
            _creationTime: 5,
            message: { content: [{ type: "tool-call" }], role: "assistant" },
            text: "Let me check.",
            tool: true,
        } as unknown as Doc<"messages">;

        const blob = await exported("txt", [call]);

        expect(await blob.text()).toContain("Assistant: Let me check.");
        expect(await blob.text()).not.toContain("Tool Output");
    });

    it("exports a /clear divider as its note, not a blank system line", async () => {
        expect.assertions(3);

        const cleared = [
            { _creationTime: 1, message: { content: "hello", role: "user" }, text: "hello" },
            { _creationTime: 2, message: { content: "", role: "system" }, providerMetadata: { neoreContextReset: { reason: "clear" } }, tool: false },
            { _creationTime: 3, message: { content: "again", role: "user" }, text: "again" },
        ] as unknown as Doc<"messages">[];
        const blob = await exported("txt", cleared);
        const text = await blob.text();
        const markdown = formatAsMarkdown(thread, cleared);

        expect(text).toContain(`User: hello\nSystem: ${CONTEXT_RESET_NOTE}\nUser: again`);
        expect(markdown).toContain(`_${CONTEXT_RESET_NOTE}_`);
        expect(markdown).not.toContain("### System");
    });

    describe("a thread that was switched to another model", () => {
        const divider = {
            _creationTime: 2,
            message: { content: "", role: "system" },
            providerMetadata: {
                neoreAgentSwitch: {
                    from: { kind: "model", model: "openai/gpt-4.1-mini" },
                    mode: "full",
                    startMessageId: "m1",
                    to: { kind: "model", model: "custom/unlisted" },
                },
            },
            tool: false,
        } as unknown as Doc<"messages">;
        const switched = [
            { _creationTime: 1, message: { content: "hello", role: "user" }, text: "hello" },
            divider,
            { _creationTime: 3, message: { role: "assistant" }, text: "Hi again." },
        ] as unknown as Doc<"messages">[];

        it("exports the divider as a line in text, Markdown and Word instead of failing", async () => {
            const textBlob = await exported("txt", switched);
            const text = await textBlob.text();
            const markdown = formatAsMarkdown(thread, switched);
            const docxBlob = await exported("docx", switched);
            const zip = await JsZip.loadAsync(await docxBlob.arrayBuffer());
            const xml = (await zip.file("word/document.xml")?.async("string")) ?? "";

            expect(text).toContain("User: hello\nSystem: Switched from GPT-4.1 Mini to custom/unlisted\nAssistant: Hi again.");
            expect(markdown).toContain("_Switched from GPT-4.1 Mini to custom/unlisted_");
            expect(markdown).not.toContain("### System");
            expect(xml).toContain("Switched from GPT-4.1 Mini to custom/unlisted");
        });

        it("exports a fresh-context task run's divider as the line it stands for, not an empty system entry", async () => {
            const own = { ...divider, providerMetadata: { neoreOwnTurn: { agentLabel: "Claude Code" } } } as unknown as Doc<"messages">;

            expect(formatAsMarkdown(thread, [own])).toContain("_Claude Code continued on its own_");

            const reset = { ...divider, providerMetadata: { neoreContextReset: { reason: "task_run" } } } as unknown as Doc<"messages">;
            const rows = [switched[0], reset, switched[2]] as Doc<"messages">[];
            const textBlob = await exported("txt", rows);
            const text = await textBlob.text();

            expect(text).toContain("System: New task run · earlier messages were not sent to the model");
            expect(formatAsMarkdown(thread, rows)).toContain("_New task run · earlier messages were not sent to the model_");
        });

        it("names a retired model as it was called then", () => {
            const old = {
                ...divider,
                providerMetadata: {
                    neoreAgentSwitch: {
                        from: { kind: "model", model: "openai/o3" },
                        mode: "full",
                        startMessageId: "m1",
                        to: { kind: "model", model: "x-ai/grok-code-fast-1" },
                    },
                },
            } as unknown as Doc<"messages">;

            expect(formatAsMarkdown(thread, [old])).toContain("_Switched from o3 to Grok Code_");
        });

        it.each(["portable", "delta"] as const)("annotates a %s handoff divider too", (mode) => {
            const handoff = {
                ...divider,
                providerMetadata: {
                    neoreAgentSwitch: {
                        from: { kind: "model", model: "openai/gpt-4.1-mini" },
                        mode,
                        startMessageId: "m1",
                        to: { kind: "model", model: "custom/unlisted" },
                    },
                },
            } as unknown as Doc<"messages">;

            expect(formatAsMarkdown(thread, [handoff])).toContain("_Switched from GPT-4.1 Mini to custom/unlisted_");
        });

        it("keeps a row whose stored content is not a list out of the way of its neighbours", async () => {
            const bare = { _creationTime: 2, message: { content: "", role: "system" }, tool: false } as unknown as Doc<"messages">;
            const blob = await exported("txt", [bare]);

            expect(await blob.text()).toContain("System: ");
            expect(formatAsMarkdown(thread, [bare])).toContain("### System");
        });
    });

    it("writes a Word document with the thread's messages", async () => {
        const blob = await exported("docx");
        const zip = await JsZip.loadAsync(await blob.arrayBuffer());
        const xml = (await zip.file("word/document.xml")?.async("string")) ?? "";

        expect(blob.type).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        expect(xml).toContain("Plan");
        expect(xml).toContain(">Second line</w:t>");
        expect(xml).toContain(">Assistant</w:t>");
    });
});
