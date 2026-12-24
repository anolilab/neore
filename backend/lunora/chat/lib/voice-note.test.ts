/** What each model is sent for a voice note, at the last step before the gateway: a recording never reaches a model that cannot hear. */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { GatewayLanguageModel } from "./gateway-language-model";
import { hearsVoiceNotes, UNHEARD_VOICE_NOTE, voiceTranscriptPart, withVoiceNotesFor } from "./voice-note";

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
const turnsOf = (options: LanguageModelV3CallOptions) => options.prompt.slice(1).map((message) => message.content);

describe(withVoiceNotesFor, () => {
    const twoNotes = call(
        [voiceTranscriptPart("Book the room"), recording("first")],
        [typed("And this?"), voiceTranscriptPart("Make it two"), recording("second")],
    );

    it("sends a model that hears the newest recording, and an older one as its transcript", () => {
        expect(turnsOf(withVoiceNotesFor(twoNotes, true))).toStrictEqual([[voiceTranscriptPart("Book the room")], [typed("And this?"), recording("second")]]);
    });

    it("sends any other model the transcripts and no recording", () => {
        expect(turnsOf(withVoiceNotesFor(twoNotes, false))).toStrictEqual([
            [voiceTranscriptPart("Book the room")],
            [typed("And this?"), voiceTranscriptPart("Make it two")],
        ]);
    });

    it("says that a note without a transcript was not heard, instead of dropping it silently", () => {
        expect(turnsOf(withVoiceNotesFor(call([recording("only")]), false))).toStrictEqual([[typed(UNHEARD_VOICE_NOTE)]]);
    });

    it("leaves a call without a recording alone", () => {
        const plain = call([typed("Hello"), { data: "storage:agent-files/pdf", mediaType: "application/pdf", type: "file" }]);

        expect(withVoiceNotesFor(plain, false)).toBe(plain);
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
    it.each(["doGenerate", "doStream"] as const)("%s carries the recording only for a model that hears", async (method) => {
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
            [true, false],
            [false, true],
        ]);
    });
});
