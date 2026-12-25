import { describe, expect, it } from "vitest";

import { attachedImages } from "./prompt-images";

const file = new File(["x"], "a.png", { type: "image/png" });
const image = { file, fileId: "f1", type: "image" as const };
const urlOf = async (fileId: string) => (fileId === "gone" ? null : `https://files.test/${fileId}`);

describe(attachedImages, () => {
    it("takes the bytes at hand, and a link for a file restored after a reload", async () => {
        await expect(attachedImages([image, { ...image, fileId: "f2", restoredSize: 12 }], urlOf)).resolves.toStrictEqual({
            fileIds: ["f1", "f2"],
            images: [file, "https://files.test/f2"],
        });
    });

    it.each([
        ["a document", { ...image, type: "document" as const }],
        ["an image that did not upload", { ...image, fileId: undefined }],
        ["a restored image the owner can no longer read", { ...image, fileId: "gone", restoredSize: 12 }],
    ])("refuses the whole draft for %s", async (_label, attachment) => {
        await expect(attachedImages([image, attachment], urlOf)).resolves.toBeUndefined();
    });
});
