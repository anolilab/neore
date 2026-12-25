import { chatAttachmentLimit, MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { UPLOAD_ALLOWED_MIME } from "@neore/backend/upload-file-types";
import { attachmentContentType } from "@neore/client-runtime";

/** A file on the phone that is to be attached. `type` is what the app it came from says it is; it can be missing or wrong. */
export interface LocalFile {
    name: string;
    size: number;
    type: string;
    uri: string;
}

/** Why a file is not attached. `unreadable`: it was gone, or could not be copied. */
export type FileRefusal = { maxMegabytes: number; reason: "tooLarge" } | { reason: "empty" | "tooMany" | "unreadable" | "unsupported" };

export type RefusedFile = FileRefusal & { name: string };

const ALLOWED_TYPES: ReadonlySet<string> = new Set(UPLOAD_ALLOWED_MIME);

/** Types an app may name a file by that the server knows under another name. */
const TYPE_ALIASES: Readonly<Record<string, string>> = { "image/jpg": "image/jpeg" };

/** Types by extension for a file whose app gives none, or one the server does not know: a phone's apps often say `application/octet-stream`. */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    json: "application/json",
    log: "text/plain",
    pdf: "application/pdf",
    png: "image/png",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    webp: "image/webp",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xml: "application/xml",
    yaml: "text/yaml",
    yml: "text/yaml",
};

/** A type that says what the bytes are, so the file's name does not overrule it: a video named `notes.pdf` is no PDF. */
const MEDIA_TYPE = /^(?:audio|image|video)\/[^*]/u;

const extensionOf = (name: string): string => {
    const dot = name.lastIndexOf(".");

    return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
};

/** The type the file is uploaded as, or `undefined` for one the server does not take. The server checks the bytes too. */
export const uploadTypeOf = ({ name, type }: Pick<LocalFile, "name" | "type">): string | undefined => {
    const [bare = ""] = type.split(";", 1);
    const lowered = bare.trim().toLowerCase();
    // The web app's rule first, then what only a phone meets.
    const sent = attachmentContentType({ name, type: TYPE_ALIASES[lowered] ?? lowered });

    if (ALLOWED_TYPES.has(sent)) {
        return sent;
    }

    const extension = extensionOf(name);

    return !MEDIA_TYPE.test(sent) && Object.hasOwn(EXTENSION_TYPES, extension) ? EXTENSION_TYPES[extension] : undefined;
};

const refusalOf = (file: LocalFile, type: string | undefined): FileRefusal | undefined => {
    if (type === undefined) {
        return { reason: "unsupported" };
    }

    if (file.size === 0) {
        return { reason: "empty" };
    }

    const { maxBytes } = chatAttachmentLimit(type);

    return file.size > maxBytes ? { maxMegabytes: Math.floor(maxBytes / (1024 * 1024)), reason: "tooLarge" } : undefined;
};

/** Splits files into the ones a message can carry beside the `attached` it has, under the type they are sent as, and the ones it cannot, each with its reason. */
export const admitFiles = (files: ReadonlyArray<LocalFile>, attached = 0): { admitted: LocalFile[]; refused: (LocalFile & RefusedFile)[] } => {
    const admitted: LocalFile[] = [];
    const refused: (LocalFile & RefusedFile)[] = [];

    for (const file of files) {
        const type = uploadTypeOf(file);
        const refusal = refusalOf(file, type) ?? (attached + admitted.length >= MAX_ATTACHED_FILES ? { reason: "tooMany" as const } : undefined);

        if (refusal) {
            refused.push({ ...file, ...refusal });
        } else {
            admitted.push({ ...file, type: type ?? file.type });
        }
    }

    return { admitted, refused };
};
