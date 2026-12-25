import { beforeEach, describe, expect, it, vi } from "vitest";

import { pickFiles } from "./pick-files";

const { camera, documents, library, permission } = vi.hoisted(() => {
    return {
        camera: vi.fn<(options: unknown) => Promise<unknown>>(),
        documents: vi.fn<(options: unknown) => Promise<unknown>>(),
        library: vi.fn<(options: unknown) => Promise<unknown>>(),
        permission: vi.fn<() => Promise<{ canAskAgain: boolean; granted: boolean }>>(),
    };
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-image-picker"), () => ({ launchCameraAsync: camera, launchImageLibraryAsync: library, requestCameraPermissionsAsync: permission } as never));
// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-document-picker"), () => ({ getDocumentAsync: documents } as never));

const PHOTO_NAME = /^photo-\d{4}-\d{2}-\d{2}-\d{6}\.jpg$/u;

describe(pickFiles, () => {
    beforeEach(() => {
        vi.clearAllMocks();
        permission.mockResolvedValue({ canAskAgain: true, granted: true });
    });

    it("opens the camera only once it is allowed, and names the photo by its time", async () => {
        permission.mockResolvedValueOnce({ canAskAgain: false, granted: false });

        await expect(pickFiles("camera", 3)).resolves.toStrictEqual({ canAskAgain: false, kind: "denied" });
        expect(camera).not.toHaveBeenCalled();

        camera.mockResolvedValue({ assets: [{ fileName: "B2F0.jpeg", mimeType: "image/jpeg", uri: "file:///cache/B2F0.jpeg" }], canceled: false });

        await expect(pickFiles("camera", 3)).resolves.toStrictEqual({
            files: [{ name: expect.stringMatching(PHOTO_NAME) as string, type: "image/jpeg", uri: "file:///cache/B2F0.jpeg" }],
            kind: "picked",
        });
    });

    it("asks for no more photos than the message still takes, without a permission", async () => {
        library.mockResolvedValue({ assets: [{ fileName: null, uri: "file:///cache/a.heic" }], canceled: false });

        await expect(pickFiles("photos", 1)).resolves.toStrictEqual({ files: [{ name: "a.heic", type: "", uri: "file:///cache/a.heic" }], kind: "picked" });
        expect(library).toHaveBeenLastCalledWith(expect.objectContaining({ allowsMultipleSelection: false, selectionLimit: 1 }));

        await pickFiles("photos", 5);

        expect(library).toHaveBeenLastCalledWith(expect.objectContaining({ allowsMultipleSelection: true, selectionLimit: 5 }));
        expect(permission).not.toHaveBeenCalled();
    });

    it("answers no files for a picker that was closed", async () => {
        const closed = { assets: null, canceled: true };

        camera.mockResolvedValue(closed);
        library.mockResolvedValue(closed);
        documents.mockResolvedValue(closed);

        await expect(Promise.all([pickFiles("camera", 2), pickFiles("photos", 2), pickFiles("files", 2)])).resolves.toStrictEqual(
            Array.from({ length: 3 }, () => {
                return { files: [], kind: "picked" };
            }),
        );
    });

    it("takes documents under their own names", async () => {
        documents.mockResolvedValue({ assets: [{ mimeType: "application/pdf", name: "plan.pdf", size: 5, uri: "file:///cache/x" }], canceled: false });

        await expect(pickFiles("files", 2)).resolves.toStrictEqual({ files: [{ name: "plan.pdf", type: "application/pdf", uri: "file:///cache/x" }], kind: "picked" });
    });
});
