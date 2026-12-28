import { describe, expect, it, vi } from "vitest";

import type { BlobRead } from "./file-at-head";
import { FILE_MAX_BYTES, readFileAtHead } from "./file-at-head";
import type { HostRequest } from "./origin-fetch";
import { HostApiError } from "./origin-fetch";

const REF = { number: 7, repository: "octo/hello" };
const HEAD = "a".repeat(40);
const FILE = { headSha: HEAD, page: 2, path: "src/a.ts" };
const request = vi.fn() as unknown as HostRequest;
const at = (headSha: string) => {
    return { baseBranch: "main", baseSha: "b".repeat(40), headSha };
};

const driverWith = ({ blob, heads = [HEAD, HEAD], id = "blob-1" }: { blob?: BlobRead; heads?: string[]; id?: string | null } = {}) => {
    const readComparison = vi.fn();

    for (const head of heads) {
        readComparison.mockResolvedValueOnce(at(head));
    }

    return { changedFiles: { find: vi.fn(async () => id), readBlob: vi.fn(async () => blob) }, readComparison };
};

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("readFileAtHead", () => {
    it("reads the content the host names for the path, from the pull request's own repository", async () => {
        const driver = driverWith({ blob: bytes("one\r\ntwo\n") });

        await expect(readFileAtHead(driver, request, REF, FILE)).resolves.toEqual({ text: "one\r\ntwo\n" });
        expect(driver.changedFiles.find).toHaveBeenCalledWith(request, REF, at(HEAD), { page: 2, path: "src/a.ts" });
        expect(driver.changedFiles.readBlob).toHaveBeenCalledWith(request, "octo/hello", "blob-1", FILE_MAX_BYTES);
    });

    it("keeps a byte order mark, as the patch does", async () => {
        await expect(readFileAtHead(driverWith({ blob: bytes("\u{FEFF}one") }), request, REF, FILE)).resolves.toEqual({ text: "\u{FEFF}one" });
    });

    it("shows a pointer to a large file as what it is: the text in the repository", async () => {
        const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a\nsize 12345\n";

        await expect(readFileAtHead(driverWith({ blob: bytes(pointer) }), request, REF, FILE)).resolves.toEqual({ text: pointer });
    });

    it("asks for no file when the commit is not the head any more", async () => {
        const driver = driverWith({ blob: bytes("x"), heads: ["c".repeat(40)] });

        await expect(readFileAtHead(driver, request, REF, FILE)).resolves.toEqual({ reason: "moved" });
        expect(driver.changedFiles.find).not.toHaveBeenCalled();
    });

    it("gives nothing away that was read while the pull request was pushed to", async () => {
        const driver = driverWith({ blob: bytes("x"), heads: [HEAD, "c".repeat(40)] });

        await expect(readFileAtHead(driver, request, REF, FILE)).resolves.toEqual({ reason: "moved" });
    });

    it.each([
        ["a path the pull request does not change", undefined, "not_changed"],
        ["a deleted file or a submodule", null, "not_a_file"],
    ])("reads no content for %s", async (_name, id, reason) => {
        const driver = { ...driverWith(), changedFiles: { find: async () => id, readBlob: vi.fn(async () => bytes("x")) } };

        await expect(readFileAtHead(driver, request, REF, FILE)).resolves.toEqual({ reason });
        expect(driver.changedFiles.readBlob).not.toHaveBeenCalled();
    });

    it.each<[string, BlobRead, string]>([
        ["an id that is no content", undefined, "not_a_file"],
        ["a file past the cap", "too_large", "too_large"],
        ["a binary file", new Uint8Array([80, 78, 71, 0, 1]), "not_text"],
        ["text that is not UTF-8", new Uint8Array([99, 97, 102, 0xe9]), "not_text"],
    ])("says why %s has no text", async (_name, blob, reason) => {
        await expect(readFileAtHead(driverWith({ blob }), request, REF, FILE)).resolves.toEqual({ reason });
    });

    it("leaves a refusal of the host to its caller", async () => {
        const refused = new HostApiError("Forbidden", 403);
        const driver = {
            ...driverWith(),
            changedFiles: {
                find: async () => "blob-1",
                readBlob: async () => {
                    throw refused;
                },
            },
        };

        await expect(readFileAtHead(driver, request, REF, FILE)).rejects.toBe(refused);
    });
});
