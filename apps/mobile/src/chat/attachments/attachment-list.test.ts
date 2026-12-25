import { describe, expect, it, vi } from "vitest";

import { createAttachmentList } from "./attachment-list";
import { UploadError } from "./upload-file";

const file = (name: string) => {
    return { name, size: 10, type: "text/plain", uri: `file:///${name}` };
};

describe(createAttachmentList, () => {
    it("sends no message while a file has not uploaded, and tries only that one again", async () => {
        const discarded: string[] = [];
        const list = createAttachmentList([file("a"), file("b")], (uri) => {
            discarded.push(uri);
        });
        const send = vi.fn(async ({ name }: { name: string }) => {
            if (name === "a") {
                throw new Error("offline");
            }

            return `id-${name}`;
        });

        await expect(list.upload(send, new AbortController())).resolves.toBeUndefined();

        expect(list.list()).toMatchObject([{ failure: "failed", name: "a" }, { fileId: "id-b", name: "b" }]);
        // The copy of the one that did not upload is still needed.
        expect(discarded).toStrictEqual(["file:///b"]);

        send.mockImplementation(async ({ name }) => `id-${name}`);

        await expect(list.upload(send, new AbortController())).resolves.toStrictEqual([{ id: "id-a", name: "a" }, { id: "id-b", name: "b" }]);
        expect(send.mock.calls.map(([{ name }]) => name)).toStrictEqual(["a", "b", "a"]);
        expect(discarded).toStrictEqual(["file:///b", "file:///a"]);
    });

    it("sends without a refused file once it is removed", async () => {
        const discard = vi.fn();
        const list = createAttachmentList([file("a"), file("b")], discard);
        const send = async ({ name }: { name: string }) => {
            if (name === "a") {
                throw new UploadError("refused");
            }

            return `id-${name}`;
        };

        await list.upload(send, new AbortController());
        list.remove("file:///a");

        await expect(list.upload(send, new AbortController())).resolves.toStrictEqual([{ id: "id-b", name: "b" }]);
        expect(discard).toHaveBeenCalledWith("file:///a");
    });

    it("stops at once when it is cancelled, though what it waits for never answers, and keeps the file to try again", async () => {
        const discard = vi.fn();
        const list = createAttachmentList([file("a")], discard);
        const uploading = list.upload(async () => await new Promise<never>(() => {}), new AbortController());

        list.cancel();

        await expect(uploading).resolves.toBeUndefined();
        expect(list.isUploading()).toBe(false);
        expect(list.list()).toMatchObject([{ failure: undefined, name: "a" }]);
        expect(discard).not.toHaveBeenCalled();
    });

    it("sends no message without a file taken out during the upload", async () => {
        const list = createAttachmentList([file("a"), file("b")], () => {});

        await expect(list.upload(async ({ name }) => {
            list.remove("file:///b");

            return name;
        }, new AbortController())).resolves.toBeUndefined();
        expect(list.list().map(({ name }) => name)).toStrictEqual(["a"]);
    });

    it("stops when the chat is left mid-upload: nothing more goes out, and every copy is deleted", async () => {
        const discarded: string[] = [];
        const list = createAttachmentList([file("a"), file("b")], (uri) => {
            discarded.push(uri);
        });
        const send = vi.fn(async (_file: { name: string }, signal: AbortSignal) => {
            list.dispose();

            expect(signal.aborted).toBe(true);

            throw new Error("aborted");
        });

        await expect(list.upload(send, new AbortController())).resolves.toBeUndefined();
        expect(send).toHaveBeenCalledTimes(1);
        expect(discarded).toStrictEqual(["file:///a", "file:///b"]);
    });
});
