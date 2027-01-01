import { MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH } from "@neore/ai/constants";
import { v } from "lunorash/server";
import { describe, expect, it } from "vitest";

import { validate } from "../lib/validators";
import { userSettingsFieldsWithoutUserId } from "./fields";

const settings = v.object(userSettingsFieldsWithoutUserId);

describe("userSettings.threadTitleInstructions", () => {
    it("is optional", () => {
        expect(validate(settings, {})).toBe(true);
    });

    it("accepts text up to the cap", () => {
        expect(validate(settings, { threadTitleInstructions: "x".repeat(MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH) })).toBe(true);
    });

    it("accepts an empty string, which is how a client clears it", () => {
        expect(validate(settings, { threadTitleInstructions: "" })).toBe(true);
    });

    it("rejects text over the cap", () => {
        expect(validate(settings, { threadTitleInstructions: "x".repeat(MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH + 1) })).toBe(false);
    });

    it("carries no mark of who wrote them: the server alone writes `titleInstructionsByOthersAt`", () => {
        expect(Object.keys(userSettingsFieldsWithoutUserId)).not.toContain("titleInstructionsByOthersAt");
        expect(settings.parse({ threadTitleInstructions: "Short", titleInstructionsByOthersAt: 1 })).not.toHaveProperty("titleInstructionsByOthersAt");
    });
});

describe("userSettings.keyboardShortcuts.sendAndNextThread", () => {
    it("is kept by the input schema, not stripped as an unknown key", () => {
        expect(settings.parse({ keyboardShortcuts: { sendAndNextThread: "ctrl+enter" } }).keyboardShortcuts).toStrictEqual({ sendAndNextThread: "ctrl+enter" });
    });

    it("is refused when it is not a short string", () => {
        expect(validate(settings, { keyboardShortcuts: { sendAndNextThread: "x".repeat(501) } })).toBe(false);
        expect(validate(settings, { keyboardShortcuts: { sendAndNextThread: 5 } })).toBe(false);
    });
});

describe("userSettings.chatWidth", () => {
    it("takes the two widths and nothing else", () => {
        expect(settings.parse({ chatWidth: "wide" })).toStrictEqual({ chatWidth: "wide" });
        expect(validate(settings, { chatWidth: "standard" })).toBe(true);
        expect(validate(settings, { chatWidth: "full" })).toBe(false);
    });
});

describe("userSettings.keyboardShortcuts.nextWaitingChat", () => {
    it("is kept by the input schema, not stripped as an unknown key", () => {
        expect(settings.parse({ keyboardShortcuts: { nextWaitingChat: "ctrl+j" } }).keyboardShortcuts).toStrictEqual({ nextWaitingChat: "ctrl+j" });
    });
});
