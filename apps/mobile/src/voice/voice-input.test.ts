import { describe, expect, it, vi } from "vitest";

import type { VoiceClient } from "./voice-input";
import { appendTranscript, canSendAgain, MAX_CLIP_MS, readVoiceAllowance, VOICE_NETWORK_CODE, VoiceError, voiceErrorMessage } from "./voice-input";

const CHECK_CONNECTION = /still on this phone: check your connection/u;
const KEPT = /could not be turned into text\. It is still on this phone/u;

describe(appendTranscript, () => {
    it.each([
        ["", " hello ", "hello"],
        ["Hi", "there", "Hi there"],
        ["Hi ", "there", "Hi there"],
        ["Hi\n", "there", "Hi\nthere"],
        ["Keep me", " ".repeat(3), "Keep me"],
    ])("adds %j + %j as %j", (draft, text, expected) => {
        expect(appendTranscript(draft, text)).toBe(expected);
    });
});

describe(voiceErrorMessage, () => {
    it("shows the server's own words for a guest or a spent allowance, and says of anything else that the recording is kept", () => {
        const refusal = new VoiceError("Create an account to use voice input.", "FORBIDDEN");
        const allowanceSpent = Object.assign(new Error("You've used today's voice input allowance."), { data: { code: "TOO_MANY_REQUESTS" } });
        const failure = new VoiceError("Transcription gateway error: 502 upstream", "TRANSCRIPTION_FAILED");

        expect(voiceErrorMessage(refusal)).toBe("Create an account to use voice input.");
        expect(voiceErrorMessage(allowanceSpent)).toBe("You've used today's voice input allowance.");
        expect(voiceErrorMessage(failure)).toMatch(KEPT);
        expect(voiceErrorMessage(failure)).not.toContain("502");
        expect(voiceErrorMessage(new TypeError("Network request failed"))).toMatch(CHECK_CONNECTION);
        expect(voiceErrorMessage(new VoiceError("no answer", VOICE_NETWORK_CODE))).toMatch(CHECK_CONNECTION);
        expect([refusal, allowanceSpent, failure].map((error) => canSendAgain(error))).toStrictEqual([false, true, true]);
    });
});

describe(readVoiceAllowance, () => {
    const answered = async (secondsLeft: number) => await readVoiceAllowance({ action: vi.fn().mockResolvedValue({ secondsLeft }) } as unknown as VoiceClient);
    const failed = async (error: Error) => await readVoiceAllowance({ action: vi.fn().mockRejectedValue(error) } as unknown as VoiceClient);

    it("holds a recording to what is left of the day, and to the longest one", async () => {
        await expect(answered(90)).resolves.toStrictEqual({ limitMs: 90_000 });
        await expect(answered(9999)).resolves.toStrictEqual({ limitMs: MAX_CLIP_MS });
    });

    it("passes a refusal on, and refuses nothing when there is no answer", async () => {
        await expect(failed(new VoiceError("Create an account to use voice input.", "FORBIDDEN"))).resolves.toStrictEqual({ refusal: "Create an account to use voice input." });
        await expect(failed(new TypeError("Network request failed"))).resolves.toStrictEqual({ limitMs: MAX_CLIP_MS });
    });
});
