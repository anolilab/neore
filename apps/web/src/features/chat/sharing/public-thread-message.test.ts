import { describe, expect, it } from "vitest";

import type { PublicThreadMessage } from "./public-thread-message";
import { formatToolName, toolLabel, toPublicThreadRenderable } from "./public-thread-message";

describe("toPublicThreadRenderable", () => {
    it("routes tool and attachment parts out of the rendered message", () => {
        const source: PublicThreadMessage = {
            createdAt: 1,
            id: "m1",
            parts: [
                { mediaType: "image/png", type: "attachment" },
                { toolName: "web_search", type: "tool" },
                { text: "Answer", type: "text" },
                { title: "Docs", type: "source-url", url: "https://example.com" },
                { mediaType: "image/png", type: "file", url: "https://files.example.com/a.png" },
            ],
            role: "assistant",
        };

        const { attachments, message, tools } = toPublicThreadRenderable(source);

        expect(attachments).toEqual(["image/png"]);
        expect(tools).toEqual(["web_search"]);
        expect(message).toEqual({
            _creationTime: 1,
            id: "m1",
            parts: [
                { text: "Answer", type: "text" },
                { sourceId: "m1-source-3", title: "Docs", type: "source-url", url: "https://example.com" },
                { filename: undefined, mediaType: "image/png", type: "file", url: "https://files.example.com/a.png" },
            ],
            role: "assistant",
            status: "success",
        });
    });
});

describe("toPublicThreadRenderable tool details", () => {
    it("carries the input and output of a snapshot's tool call, and nothing for a live public thread's", () => {
        const { toolDetails, tools } = toPublicThreadRenderable({
            createdAt: 1,
            id: "m1",
            parts: [
                { input: '{"query":"key"}', output: '{"found":"x"}', toolName: "web_search", type: "tool" },
                { output: "only output", toolName: "fetch", type: "tool" },
            ],
            role: "assistant",
        });

        expect(toolDetails).toEqual([
            { input: '{"query":"key"}', output: '{"found":"x"}', toolName: "web_search" },
            { output: "only output", toolName: "fetch" },
        ]);
        expect(tools).toEqual(["web_search", "fetch"]);

        const { toolDetails: liveDetails, tools: liveTools } = toPublicThreadRenderable({
            createdAt: 1,
            id: "m2",
            parts: [{ toolName: "web_search", type: "tool" }],
            role: "assistant",
        });

        expect(liveDetails).toEqual([]);
        expect(liveTools).toEqual(["web_search"]);
    });
});

describe("formatToolName", () => {
    it("turns identifiers into words", () => {
        expect(formatToolName("web_search")).toBe("web search");
        expect(formatToolName("github__list-issues")).toBe("github list issues");
    });
});

describe("toolLabel", () => {
    it("words a tool whose name went with a deleted account's server, and formats every other", () => {
        expect(toolLabel("mcp_removed__tool", "Outil")).toBe("Outil");
        expect(toolLabel("mcp_removed__search_mail", "Outil")).toBe("search mail");
        expect(toolLabel("web_search", "Outil")).toBe("web search");
    });
});
