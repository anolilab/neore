import { describe, expect, it, vi } from "vitest";

import { clearChatFiles, fileTools, forgetChatFiles } from "./file-tools";

const native = vi.hoisted(() => {
    return { deleted: 0, message: "" };
});
const voicePlayer = vi.hoisted(() => {
    return { close: vi.fn<() => void>(), forget: vi.fn<(isRefused: (threadId: string) => boolean) => void>() };
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("./phone-voice-player"), () => ({ voicePlayer } as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-crypto"), () => ({ randomUUID: () => "id" } as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-sharing"), () => ({ isAvailableAsync: async () => true, shareAsync: async () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-file-system"), () => {
    // Called with `new`.
    const Directory = function Directory() {
        return {
            create: () => {},
            delete: () => {
                native.deleted += 1;
            },
            exists: false,
        };
    };
    const File = function File() {
        return {};
    };

    Reflect.set(File, "downloadFileAsync", async () => {
        throw new Error(native.message);
    });

    return { Directory, File, Paths: { cache: "cache" } } as never;
});

describe("a voice note that plays", () => {
    it("stops with its chat when the server refuses it, and at sign-out", async () => {
        forgetChatFiles(["t1"]);

        const [isRefused] = voicePlayer.forget.mock.calls[0] ?? [];

        expect([isRefused?.("t1"), isRefused?.("t2")]).toStrictEqual([true, false]);
        expect(voicePlayer.close).not.toHaveBeenCalled();

        await clearChatFiles();

        expect(voicePlayer.close).toHaveBeenCalledTimes(1);
    });
});

describe("fileTools.download", () => {
    it.each([
        ["Unable to download a file: response has status: 403", "refused"],
        ["Unable to download a file: response has status 404", "refused"],
        ["Unable to download a file: response has status: 503", "failed"],
        ["Failed to connect to api.neore.test/1.2.3.4:443", "failed"],
    ])("tells the server's refusal from a failure: %s", async (message, kind) => {
        native.deleted = 0;
        native.message = message;

        await expect(fileTools.download("https://s.test/a", "a.pdf")).resolves.toStrictEqual({ kind });
        // Nothing of a download that broke stays.
        await vi.waitFor(() => expect(native.deleted).toBe(1));
    });
});
