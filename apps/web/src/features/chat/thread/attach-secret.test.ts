import { containsSecret } from "@neore/ai/utils";
import { describe, expect, it } from "vitest";

import { guessProvider, offeredSecret, withSecretChip } from "./attach-secret";

describe("guessProvider", () => {
    it.each([
        ["sk-ant-api03-abc", "anthropic"],
        ["sk-or-v1-abc", "openrouter"],
        ["gsk_abc", "groq"],
        ["xai-abc", "xai"],
        ["sk-proj-abc", "openai"],
    ])("reads %s as %s, the specific prefix before the bare sk-", (value, provider) => {
        expect(guessProvider(value)).toBe(provider);
    });

    it("leaves a value with no known prefix to the person", () => {
        expect(guessProvider("Bearer abc")).toBeUndefined();
        expect(guessProvider("")).toBeUndefined();
    });
});

describe("offeredSecret", () => {
    it("offers the word that is a secret, not the label before it", () => {
        expect(offeredSecret("password: hunter2hunter2", () => false)).toBe("password: hunter2hunter2");
        expect(offeredSecret("use sk-live-1234567890abcdef", (word) => word.startsWith("sk-"))).toBe("sk-live-1234567890abcdef");
        expect(offeredSecret("  a key  ", (word) => containsSecret(word))).toBe("a key");
    });

    it("offers nothing that could not be stored", () => {
        expect(offeredSecret("x".repeat(10_001), () => false)).toBe("");
    });
});

describe("withSecretChip", () => {
    it("replaces every copy of the value, taking no replacement pattern from the chip", () => {
        expect(withSecretChip("a KEY b KEY", ["KEY"], "$& saved")).toBe("a $& saved b $& saved");
        expect(withSecretChip("a KEY b OTHER", ["", "KEY", "OTHER"], "saved")).toBe("a saved b saved");
    });

    it("adds the chip after a draft the value has left", () => {
        expect(withSecretChip("hello", ["gone"], "saved")).toBe("hello saved");
        expect(withSecretChip("hello ", [""], "saved")).toBe("hello saved");
        expect(withSecretChip("", [], "saved")).toBe("saved");
    });
});
