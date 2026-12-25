/** Which sandbox files `sendSecret` hands over, and what it takes for the secret in them. */
import { describe, expect, it, vi } from "vitest";

import { SENT_SECRET_MAX_BYTES } from "../tools/send-secret-constants";
import type { SecretFileSandbox } from "./secret-file";
import { readSecretFile } from "./secret-file";

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const sandboxWith = (bytes: Uint8Array, info: Record<string, unknown> = {}) => {
    const read = vi.fn(async () => bytes);

    return {
        read,
        sandbox: {
            files: {
                getInfo: async () => {
                    return { size: bytes.length, type: "file", ...info };
                },
                read,
            },
        } as unknown as SecretFileSandbox,
    };
};

const read = async (text: string) => await readSecretFile(sandboxWith(bytesOf(text)).sandbox, "/tmp/secret");

describe(readSecretFile, () => {
    it("takes the text as it is, less the one line break a command writes after a value", async () => {
        expect(await read("value\n")).toEqual({ ok: true, value: "value" });
        expect(await read("value\r\n")).toEqual({ ok: true, value: "value" });
        expect(await read(" va lue ")).toEqual({ ok: true, value: " va lue " });
        expect(await read("line one\nline two\n")).toEqual({ ok: true, value: "line one\nline two\n" });
        expect(await read("\u{FEFF}value")).toEqual({ ok: true, value: "\u{FEFF}value" });
    });

    it("refuses what holds no text", async () => {
        expect(await read("")).toEqual({ ok: false, problem: "empty" });
        expect(await read(" \n")).toEqual({ ok: false, problem: "empty" });
        expect(await read("a\0b")).toEqual({ ok: false, problem: "not_text" });
        expect(await readSecretFile(sandboxWith(new Uint8Array([0xff, 0xfe, 0x41])).sandbox, "/tmp/secret")).toEqual({ ok: false, problem: "not_text" });
    });

    it("reads no link, no folder, nothing over the limit and nothing from the output folder", async () => {
        const link = sandboxWith(bytesOf("value"), { symlinkTarget: "/etc/passwd" });
        const folder = sandboxWith(bytesOf("value"), { type: "dir" });
        const large = sandboxWith(bytesOf("value"), { size: SENT_SECRET_MAX_BYTES + 1 });
        const output = sandboxWith(bytesOf("value"));

        expect(await readSecretFile(link.sandbox, "/tmp/secret")).toEqual({ ok: false, problem: "not_a_file" });
        expect(await readSecretFile(folder.sandbox, "/tmp/secret")).toEqual({ ok: false, problem: "not_a_file" });
        expect(await readSecretFile(large.sandbox, "/tmp/secret")).toEqual({ ok: false, problem: "too_large" });
        expect(await readSecretFile(output.sandbox, "/home/user/output/secret")).toEqual({ ok: false, problem: "output_folder" });

        for (const { read: opened } of [link, folder, large, output]) {
            expect(opened).not.toHaveBeenCalled();
        }
    });

    it("refuses a file that grew past the limit after it was looked at", async () => {
        const { sandbox } = sandboxWith(new Uint8Array(SENT_SECRET_MAX_BYTES + 1).fill(65), { size: 1 });

        expect(await readSecretFile(sandbox, "/tmp/secret")).toEqual({ ok: false, problem: "too_large" });
    });

    it("tells a missing file from a sandbox that does not answer", async () => {
        const failing = (error: Error): SecretFileSandbox =>
            ({
                files: {
                    getInfo: async () => {
                        throw error;
                    },
                    read: vi.fn(),
                },
            }) as unknown as SecretFileSandbox;

        class FileNotFoundError extends Error {
            public override name = "FileNotFoundError";
        }

        const missing = new FileNotFoundError("no such file");

        expect(await readSecretFile(failing(missing), "/tmp/secret")).toEqual({ ok: false, problem: "missing" });
        await expect(readSecretFile(failing(new Error("timeout")), "/tmp/secret")).rejects.toThrow("timeout");
    });
});
