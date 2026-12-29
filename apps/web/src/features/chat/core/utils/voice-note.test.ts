import { describe, expect, it } from "vitest";

import { clockOf, peaksOf, secondsOf, voiceNoteRefusal, voiceTranscriptOf } from "./voice-note";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const note = (transcript: string) => {
    return { voiceNote: { transcript } };
};

describe(voiceTranscriptOf, () => {
    it("is what the draft's notes say, and nothing for files and notes without words", () => {
        expect(voiceTranscriptOf(undefined)).toBeUndefined();
        expect(voiceTranscriptOf([{}, note("  ")])).toBeUndefined();
        expect(voiceTranscriptOf([{}, note(" first "), note("second")])).toBe("first\n\nsecond");
    });

    it("stays within what the server takes", () => {
        const long = note("a".repeat(9000));

        expect(voiceTranscriptOf([long, long])).toHaveLength(10_000);
    });

    it("never ends on half an emoji where the limit falls", () => {
        const transcript = voiceTranscriptOf([note(`${"a".repeat(9999)}😀 and more`)]);

        expect(transcript).not.toMatch(LONE_SURROGATE);
    });
});

describe(voiceNoteRefusal, () => {
    it("holds a note that would reach the model as nothing at all", () => {
        for (const reach of ["terms", "transcript", "varies"] as const) {
            expect(voiceNoteRefusal({ attachments: [note("")], text: " " }, reach)).toBe("empty");
            expect(voiceNoteRefusal({ attachments: [note("words")], text: "" }, reach)).toBeUndefined();
            expect(voiceNoteRefusal({ attachments: [note("")], text: "typed" }, reach)).toBeUndefined();
        }
    });

    it("lets a model that hears have it without a transcript", () => {
        expect(voiceNoteRefusal({ attachments: [note("")], text: "" }, "heard")).toBeUndefined();
    });

    it("refuses any note where none can go, and leaves a draft without one alone", () => {
        expect(voiceNoteRefusal({ attachments: [note("words")], text: "typed" }, "refused")).toBe("refused");
        expect(voiceNoteRefusal({ attachments: [{}], text: "" }, "refused")).toBeUndefined();
    });
});

describe("a recording's length and waveform", () => {
    it("reads the length from the size", () => {
        expect(secondsOf(44 + 32_000 * 65)).toBe(65);
        expect(secondsOf(0)).toBe(0);
        expect(clockOf(65.4)).toBe("1:05");
    });

    it("reads the loudest sample of each stretch, either side of zero", () => {
        const wav = new ArrayBuffer(44 + 8);
        const view = new DataView(wav);

        for (const [index, sample] of [0, 0x40_00, -0x80_00, 0].entries()) {
            view.setInt16(44 + index * 2, sample, true);
        }

        expect(peaksOf(wav, 2)).toStrictEqual([0.5, 1]);
        expect(peaksOf(new ArrayBuffer(44))).toStrictEqual([]);
        expect(peaksOf(new ArrayBuffer(0))).toStrictEqual([]);
    });
});
