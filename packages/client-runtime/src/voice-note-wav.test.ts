import { describe, expect, it } from "vitest";

// The server's own check of the uploaded bytes: a header it refuses would refuse every voice note.
import { contentMatchesType } from "../../../backend/lunora/lib/content-sniff";
import { VOICE_NOTE_SAMPLE_RATE, voiceNoteWav } from "./voice-note-wav";

describe("voice note WAV", () => {
    it("is what the server takes as a recording", () => {
        expect(contentMatchesType(voiceNoteWav([new Uint8Array(64)]), "audio/wav")).toBe(true);
    });

    it("holds the samples in order after a header that states their length", () => {
        const wav = voiceNoteWav([Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5, 6)]);
        const view = new DataView(wav.buffer);

        expect([...wav.subarray(44)]).toStrictEqual([1, 2, 3, 4, 5, 6]);
        expect(view.getUint32(40, true)).toBe(6);
        expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
        expect(view.getUint32(28, true)).toBe(VOICE_NOTE_SAMPLE_RATE * 2);
    });
});
