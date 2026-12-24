import { act, renderHook } from "@testing-library/react";
import type { ChangeEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { ORIGINAL_IMAGE_MAX_BYTES, ORIGINAL_IMAGE_MAX_EDGE } from "@/lib/upload/original-image-limits";

import { useAskUserAttachments } from "./use-ask-user-attachments";

// The unit-test transform does not compile Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const { downscaleOversizedImage, finalizeUpload, showError, uploadFile } = vi.hoisted(() => {
    return {
        downscaleOversizedImage: vi.fn(async (file: File) => file),
        finalizeUpload: vi.fn(async () => {
            return { fileId: "file-1" };
        }),
        showError: vi.fn(),
        uploadFile: vi.fn(async () => "upload-1"),
    };
});

const { session } = vi.hoisted(() => {
    return { session: { userId: "user-a" as string | undefined } };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: session.userId === undefined ? null : { user: { id: session.userId } } };
        },
    };
});

vi.mock(import("@/lib/lunora/crpc"), async (importOriginal) => {
    return { ...(await importOriginal()), useAction: (() => finalizeUpload) as never };
});

vi.mock(import("@/lib/toast"), async (importOriginal) => {
    return { ...(await importOriginal()), showError };
});

vi.mock(import("@/lib/upload/image-downscale"), async (importOriginal) => {
    return { ...(await importOriginal()), downscaleOversizedImage };
});

vi.mock(import("@/lib/upload/upload-file"), () => {
    return { uploadFile };
});

/** A PNG of the given pixel size: the signature and header, then filler up to `bytes`. */
const pngOf = (width: number, height: number, bytes = 64): File => {
    const data = new Uint8Array(Math.max(bytes, 33));
    const view = new DataView(data.buffer);

    data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    view.setUint32(16, width);
    view.setUint32(20, height);

    return new File([data], "photo.png", { type: "image/png" });
};

/** An opaque PNG whose chunks reach the image data, so the resizer would re-encode it once it is heavy enough. */
const opaquePngOf = (width: number, height: number, bytes: number): File => {
    const data = new Uint8Array(bytes);
    const view = new DataView(data.buffer);

    data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    view.setUint32(8, 13);
    data.set([...new TextEncoder().encode("IHDR")], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);
    data[24] = 8;
    data[25] = 2;
    view.setUint32(33, bytes - 45);
    data.set([...new TextEncoder().encode("IDAT")], 37);

    return new File([data], "photo.png", { type: "image/png" });
};

const picked = (file: File): ChangeEvent<HTMLInputElement> => ({ target: { files: [file], value: "x" } }) as unknown as ChangeEvent<HTMLInputElement>;

const switchOff = (userId = "user-a") => {
    useUIStateStore.setState((state) => {
        return { preferences: { ...state.preferences, resizeOffUsers: { [userId]: true } } };
    });
};

describe(useAskUserAttachments, () => {
    beforeEach(() => {
        downscaleOversizedImage.mockClear();
        finalizeUpload.mockClear();
        showError.mockClear();
        uploadFile.mockClear();
        session.userId = "user-a";
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        useUIStateStore.setState((state) => {
            return { preferences: { ...state.preferences, resizeOffUsers: undefined } };
        });
    });

    it("downscales a photo while resizing is on", async () => {
        const { result } = renderHook(() => useAskUserAttachments());
        const file = pngOf(3500, 2000);

        await act(async () => {
            await result.current.attachFiles(picked(file));
        });

        expect(downscaleOversizedImage).toHaveBeenCalledWith(file);
        expect(result.current.files).toHaveLength(1);
    });

    it("attaches the original and never downscales when resizing is off", async () => {
        switchOff();

        const { result } = renderHook(() => useAskUserAttachments());
        const file = pngOf(1500, 900);

        await act(async () => {
            await result.current.attachFiles(picked(file));
        });

        expect(downscaleOversizedImage).not.toHaveBeenCalled();
        expect(uploadFile).toHaveBeenCalledWith(file, expect.anything());
        expect(result.current.files).toHaveLength(1);
    });

    it.each([
        ["weight", () => pngOf(500, 500, ORIGINAL_IMAGE_MAX_BYTES + 1)],
        ["side", () => pngOf(ORIGINAL_IMAGE_MAX_EDGE + 1, 500)],
    ])("says resizing cannot shrink an image over the %s limit that it never re-encodes, and what to do", async (_name, make) => {
        switchOff();

        const { result } = renderHook(() => useAskUserAttachments());

        await act(async () => {
            await result.current.attachFiles(picked(make()));
        });

        expect(uploadFile).not.toHaveBeenCalled();
        expect(result.current.files).toHaveLength(0);
        expect(result.current.attachNotice).toContain("photo.png");
        expect(result.current.attachNotice).toContain("3.75 MB");
        expect(result.current.attachNotice).toContain("8000 pixels");
        expect(result.current.attachNotice).toContain("Attach smaller versions");
        expect(result.current.attachNotice).not.toContain("back on in Settings");
    });

    it("points to the setting only for an image resizing would shrink", async () => {
        switchOff();
        vi.stubGlobal("createImageBitmap", vi.fn());

        const { result } = renderHook(() => useAskUserAttachments());

        await act(async () => {
            await result.current.attachFiles(picked(opaquePngOf(1000, 1000, ORIGINAL_IMAGE_MAX_BYTES + 1)));
        });

        expect(result.current.attachNotice).toContain("Turn image resizing back on in Settings");
        expect(result.current.attachNotice).not.toContain("Attach smaller versions");
    });

    it("attaches a 4032 px photo as it is when resizing is off", async () => {
        switchOff();

        const { result } = renderHook(() => useAskUserAttachments());

        await act(async () => {
            await result.current.attachFiles(picked(pngOf(4032, 3024)));
        });

        expect(result.current.files).toHaveLength(1);
    });

    it("keeps resizing on for another account on the same browser, and for none signed in", async () => {
        switchOff("user-a");
        session.userId = "user-b";

        const { result: secondResult } = renderHook(() => useAskUserAttachments());

        await act(async () => {
            await secondResult.current.attachFiles(picked(pngOf(1500, 900)));
        });

        session.userId = undefined;

        const { result: guestResult } = renderHook(() => useAskUserAttachments());

        await act(async () => {
            await guestResult.current.attachFiles(picked(pngOf(1500, 900)));
        });

        expect(downscaleOversizedImage).toHaveBeenCalledTimes(2);
    });
});
