import { beforeEach, describe, expect, it, vi } from "vitest";

import { sendSessions } from "../chat/send-sessions";
import { settleQuietly } from "../offline/quietly";
import { sendRecording, textOfAnswer } from "./send-recording";
import { VOICE_NETWORK_CODE } from "./voice-input";

const { token, uploads } = vi.hoisted(() => {
    return {
        token: vi.fn<() => Promise<string | null>>(),
        uploads: { made: [] as { options: { headers: Record<string, string>; signal: AbortSignal }; url: string }[], run: vi.fn<() => Promise<{ body: string; status: number }>>() },
    };
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-file-system"), () => {
    // Called with `new`, so functions, not arrows.
    const File = function File(uri: string) {
        return { uri };
    };
    const UploadTask = function UploadTask(_file: unknown, url: string, options: { headers: Record<string, string>; signal: AbortSignal }) {
        uploads.made.push({ options, url });

        return { uploadAsync: uploads.run };
    };

    return { File, UploadTask, UploadType: { BINARY_CONTENT: 0 } } as never;
});
// eslint-disable-next-line no-restricted-syntax -- the token mint is a network call
vi.mock(import("../auth/grant"), () => ({ fetchAccessToken: token } as never));
// eslint-disable-next-line no-restricted-syntax -- secure storage is a native module
vi.mock(import("../auth/secure-store"), () => ({ secureGrantStore: {} } as never));
// eslint-disable-next-line no-restricted-syntax -- the build config is read from Expo's native constants
vi.mock(import("../lib/config"), () => {
    const config = { lunoraUrl: "https://lunora" };

    return { loadConfig: () => config } as never;
});

const send = async (signal = new AbortController().signal) => await sendRecording({ durationMs: 61_234.5, signal, uri: "file:///clip.m4a" });

describe(sendRecording, () => {
    beforeEach(() => {
        vi.clearAllMocks();
        uploads.made = [];
        token.mockResolvedValue("jwt");
        uploads.run.mockResolvedValue({ body: "   {\"text\":\"hello\"}", status: 200 });
    });

    it("sends the file under the person's sign-in and reads the text behind the spaces of a long wait", async () => {
        await expect(send()).resolves.toBe("hello");
        expect(uploads.made).toMatchObject([{ options: { headers: { Authorization: "Bearer jwt" } }, url: "https://lunora/voice/transcribe?durationMs=61235" }]);
    });

    it("tells an upload that got no answer from one that was refused", async () => {
        uploads.run.mockRejectedValueOnce(new Error("The Internet connection appears to be offline."));

        await expect(send()).rejects.toMatchObject({ code: VOICE_NETWORK_CODE });

        uploads.run.mockResolvedValueOnce({ body: "{\"error\":{\"code\":\"TOO_MANY_REQUESTS\",\"message\":\"Tomorrow.\"}}", status: 429 });

        await expect(send()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", message: "Tomorrow." });
    });

    it("sends nothing for a recording that was dropped, or without a sign-in", async () => {
        const controller = new AbortController();

        token.mockImplementationOnce(async () => {
            controller.abort();

            return "jwt";
        });

        await expect(send(controller.signal)).rejects.toThrow("not sent");

        token.mockResolvedValueOnce(null);

        await expect(send()).rejects.toThrow("not sent");
        expect(uploads.made).toStrictEqual([]);
    });

    it("is stopped by a sign-out", async () => {
        uploads.run.mockImplementationOnce(async () => await new Promise(() => {}));
        // It never settles here: only its signal is of interest.
        settleQuietly(send());
        await vi.waitFor(() => {
            expect(uploads.made).toHaveLength(1);
        });
        sendSessions.signOut();

        expect(uploads.made[0]?.options.signal.aborted).toBe(true);

        sendSessions.open();
    });
});

describe(textOfAnswer, () => {
    it.each([
        ["a failure after the transcription began", { body: "  {\"error\":{\"code\":\"TRANSCRIPTION_FAILED\",\"message\":\"no\"}}", status: 200 }, "TRANSCRIPTION_FAILED"],
        ["an answer cut off by a lost connection", { body: " ".repeat(3), status: 200 }, undefined],
        ["an error page", { body: "<html>", status: 502 }, undefined],
        ["a body past the server's cap", { body: "{\"error\":\"Request body too large\"}", status: 413 }, undefined],
    ])("rejects %s", (_case, answer, code) => {
        expect(() => textOfAnswer(answer)).toThrow(expect.objectContaining({ code }));
    });

    it("takes silence for an answer", () => {
        expect(textOfAnswer({ body: "{\"text\":\"\"}", status: 200 })).toBe("");
    });
});
