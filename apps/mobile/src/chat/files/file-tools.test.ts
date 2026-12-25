import { describe, expect, it, vi } from "vitest";

import { fileTools } from "./file-tools";

const native = vi.hoisted(() => {
    return { deleted: 0, message: "" };
});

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
