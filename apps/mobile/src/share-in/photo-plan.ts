import type { LocalFile } from "@/chat/attachments/file-rules";

/** Above this a photo is made smaller before it is sent: the tightest provider takes 5 MB of base64 an image. The web app uses the same numbers (`apps/web/src/lib/upload/image-downscale.ts`). */
export const MAX_PHOTO_BYTES = Math.floor(3.4 * 1024 * 1024);

/** The longest side of a photo that is saved again. */
export const MAX_PHOTO_EDGE = 2048;

/** A picture with a side past this is made smaller whatever it weighs: a screenshot of a long page is light, and a model refuses one over 8000 px. */
export const MAX_KEPT_EDGE = 4096;

const HEIC_TYPES: ReadonlySet<string> = new Set(["image/heic", "image/heif"]);
const JPEG_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/jpg"]);
const HEIC_NAME = /\.hei[cf]$/iu;

/** The iPhone's own format, which the server does not take whatever its size. */
const isHeic = ({ name, type }: Pick<LocalFile, "name" | "type">): boolean => {
    const lowered = type.toLowerCase();

    return HEIC_TYPES.has(lowered) || (HEIC_NAME.test(name) && !JPEG_TYPES.has(lowered));
};

/** What a photo would be saved again as, or `undefined` for a file that is never opened. A PNG stays one, for its transparency. */
export const photoFormatOf = (file: Pick<LocalFile, "name" | "type">): "jpeg" | "png" | undefined => {
    const lowered = file.type.toLowerCase();

    if (isHeic(file) || JPEG_TYPES.has(lowered)) {
        return "jpeg";
    }

    return lowered === "image/png" ? "png" : undefined;
};

/** Whether an opened photo is saved again: one the server does not take, one too heavy, or one with a side too long. */
export const isSavedAgain = (file: Pick<LocalFile, "name" | "size" | "type">, { height, width }: { height: number; width: number }): boolean =>
    isHeic(file) || file.size > MAX_PHOTO_BYTES || Math.max(height, width) > MAX_KEPT_EDGE;

/** The size a photo is saved at: its own, or with its longest side at the limit. One side is given; the other follows. */
export const photoSizeOf = ({ height, width }: { height: number; width: number }): { height: number } | { width: number } | undefined => {
    if (Math.max(height, width) <= MAX_PHOTO_EDGE) {
        return undefined;
    }

    return width >= height ? { width: MAX_PHOTO_EDGE } : { height: MAX_PHOTO_EDGE };
};

/** The name of a photo that is a JPEG now. */
export const jpegNameOf = (name: string): string => name.replace(HEIC_NAME, ".jpg");
