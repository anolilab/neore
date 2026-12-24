/** What each model is sent for a voice note, at the last step before the gateway: a recording never reaches a model that cannot hear. */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { computeTaint } from "../../devices/lib/taint";
import { GatewayLanguageModel } from "./gateway-language-model";
import { createSensitiveTermMask } from "./sensitive-terms";
import { createModelInputFilter } from "./sensitive-terms-model";
import { hearsVoiceNotes, statelessPromptWithNote, UNHEARD_VOICE_NOTE, voiceNoteTextOf, voiceTranscriptPart, withVoiceNotesFor } from "./voice-note";

const recording = (name: string) => {
    return { data: `storage:agent-files/${name}`, filename: `${name}.wav`, mediaType: "audio/wav", type: "file" as const };
};
const typed = (text: string) => {
    return { text, type: "text" as const };
};
const call = (...turns: object[][]): LanguageModelV3CallOptions =>
    ({
        prompt: [
            { content: "Be brief.", role: "system" },
            ...turns.map((content) => {
                return { content, role: "user" };
            }),
        ],
    }) as unknown as LanguageModelV3CallOptions;
const turnsOf = (options: LanguageModelV3CallOptions, isHearing: boolean) =>
    withVoiceNotesFor(options.prompt, isHearing)
        .slice(1)
        .map((message) => message.content);

describe(withVoiceNotesFor, () => {
    const twoNotes = call(
        [voiceTranscriptPart("Book the room"), recording("first")],
        [typed("And this?"), voiceTranscriptPart("Make it two"), recording("second")],
    );

    it("keeps the newest recording for a model that hears, and every transcript", () => {
        expect(turnsOf(twoNotes, true)).toStrictEqual([
            [voiceTranscriptPart("Book the room")],
            [typed("And this?"), voiceTranscriptPart("Make it two"), recording("second")],
        ]);
    });

    it("keeps no recording for any other model", () => {
        expect(turnsOf(twoNotes, false)).toStrictEqual([[voiceTranscriptPart("Book the room")], [typed("And this?"), voiceTranscriptPart("Make it two")]]);
    });

    it("says that a note without a transcript was left out, instead of dropping it silently", () => {
        expect(turnsOf(call([recording("only")]), false)).toStrictEqual([[voiceTranscriptPart(UNHEARD_VOICE_NOTE)]]);
    });

    it("leaves messages without a recording alone", () => {
        const { prompt } = call([typed("Hello"), { data: "storage:agent-files/pdf", mediaType: "application/pdf", type: "file" }]);

        expect(withVoiceNotesFor(prompt, false)).toBe(prompt);
    });
});

describe(statelessPromptWithNote, () => {
    const marks = { impersonated: true } as never;

    it("keeps what the note says apart and attached, so a tool call it prompts is not trusted", () => {
        const prompt = statelessPromptWithNote("What did I say?", {}, "Book the room");

        expect(prompt).toStrictEqual([{ content: [typed("What did I say?"), voiceTranscriptPart("Book the room")], role: "user" }]);
        expect(computeTaint(prompt as never)).toStrictEqual(["files"]);
    });

    it("sends a note alone, and carries the not-typed marks on every part", () => {
        const [message] = statelessPromptWithNote("", marks, "Book the room") as { content: object[] }[];

        expect(message?.content).toStrictEqual([
            { ...voiceTranscriptPart("Book the room"), providerOptions: { neore: { notTyped: marks, voiceTranscript: true } } },
        ]);
    });

    it("is the plain prompt for a message without a note", () => {
        expect(statelessPromptWithNote("Hello", {}, undefined)).toBe("Hello");
    });
});

describe(voiceNoteTextOf, () => {
    it("says that a recording has no transcript, and nothing for a message without one", () => {
        expect(voiceNoteTextOf([typed("Hi"), voiceTranscriptPart("Book the room"), recording("a")])).toBe("Book the room");
        expect(voiceNoteTextOf([typed("Hi"), recording("a")])).toBe(UNHEARD_VOICE_NOTE);
        expect(voiceNoteTextOf([typed("Hi")])).toBeUndefined();
    });
});

describe("a person with sensitive terms", () => {
    it("has the recording left out, since a term said aloud cannot be masked, and the masked transcript sent", () => {
        const filter = createModelInputFilter(createSensitiveTermMask([{ id: "a1b2c3d4", term: "Falcon" }]));
        const [message] = filter({ messages: [{ content: [voiceTranscriptPart("Falcon ships in May"), recording("note")], role: "user" }] } as never).messages;

        expect(JSON.stringify(message)).not.toContain("Falcon");
        expect(JSON.stringify(message)).not.toContain("audio/wav");
        expect(JSON.stringify(message)).toContain("ships in May");
    });
});

describe(hearsVoiceNotes, () => {
    it("is off for a model with no flag and for a custom endpoint, which the registry does not know", () => {
        expect(hearsVoiceNotes("google/gemini-3-flash-preview")).toBe(true);
        expect(hearsVoiceNotes("anthropic/claude-sonnet-4.6")).toBe(false);
        expect(hearsVoiceNotes("custom:my-endpoint:some-model")).toBe(false);
    });
});

describe("the call a gateway model makes", () => {
    it.each(["doGenerate", "doStream"] as const)("%s carries the transcript always and the recording only for a model that hears", async (method) => {
        const options = call([voiceTranscriptPart("Book the room"), recording("note")]);
        const bodies: string[] = [];

        for (const modelId of ["google/gemini-3-flash-preview", "anthropic/claude-sonnet-4.6"]) {
            const model = new GatewayLanguageModel({
                gateway: async (_input: unknown, init?: { body?: unknown }) => {
                    bodies.push(String(init?.body));

                    return new Response("{}", { status: 500 });
                },
                modelApiId: modelId,
                modelId,
                provider: "openrouter",
            } as never);

            await model[method](options).catch(() => undefined);
        }

        expect(bodies.map((body) => [body.includes("audio/wav"), body.includes("Book the room")])).toStrictEqual([
            [true, true],
            [false, true],
        ]);
    });
});
