import { describe, expect, it } from "vitest";

import type { UIMessage } from "@/lib/agent";

import findPrompt from "./find-prompt";

const row = (id: string, role: "assistant" | "user", text: string, marks?: { commandOutput: boolean }): UIMessage =>
    ({ id, parts: [{ text, type: "text", ...(marks && { providerMetadata: { neore: marks } }) }], role, text }) as unknown as UIMessage;

describe(findPrompt, () => {
    const messages = [
        row("u1", "user", "run the tests"),
        row("a1", "assistant", "started"),
        row("u2", "user", "[Background command ended]", { commandOutput: true }),
        row("a2", "assistant", "they passed"),
    ];

    it("gives the prompt a reply answered", () => {
        expect(findPrompt(messages, "a1")).toBe("run the tests");
    });

    it("gives none for a reply to a command's report", () => {
        expect(findPrompt(messages, "a2")).toBe("");
    });
});
