/** The files of a message, as the chat shows them: what a person attached, and what an agent on a computer sent with its reply. */

export interface ChatFile {
    /** The server is still checking the picture, or has flagged it: neither drawn nor opened, as on the web. */
    held?: "blocked" | "checking";
    /** Whether it is shown as a picture in the chat: any other file is a card. */
    isImage: boolean;
    /** A recording the person sent (`voice-note.tsx`): played in the chat. */
    isVoiceNote?: true;
    mediaType: string;
    name: string;
    /** The signed address the server gave with the message. It ends after some hours, so it is never saved on the phone. */
    url: string;
}

/** What the phone can draw itself. HEIC is left out: Android shows none. */
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

/** The one format a voice note has (`VOICE_NOTE_MIME_TYPE` in the backend). */
const VOICE_NOTE_TYPE = "audio/wav";

const EXTENSIONS: Readonly<Record<string, string>> = {
    "application/pdf": "pdf",
    "audio/wav": "wav",
    "image/gif": "gif",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "text/csv": "csv",
    "text/markdown": "md",
    "text/plain": "txt",
};

/** File systems count bytes, commonly up to 255: a character can take four. */
const MAX_NAME_BYTES = 200;

const bytesOf = (character: string): number => {
    const code = character.codePointAt(0) ?? 0;

    if (code < 0x80) {
        return 1;
    }

    if (code < 0x8_00) {
        return 2;
    }

    return code < 0x1_00_00 ? 3 : 4;
};

/** The start of `name` that fits in `limit` bytes, cut between whole characters. */
const cutToBytes = (name: string, limit: number): string => {
    let bytes = 0;
    let cut = "";

    for (const character of name) {
        bytes += bytesOf(character);

        if (bytes > limit) {
            break;
        }

        cut += character;
    }

    return cut;
};

/** Path separators, control characters and the ones Android or iOS refuse in a file name. */
// eslint-disable-next-line no-control-regex -- control characters are what it takes out
const UNSAFE_IN_NAME = /[\u{0}-\u{1F}\u{7F}"*/:<>?\\|\u{202A}-\u{202E}\u{2066}-\u{2069}]+/gu;
const LEADING_DOTS = /^[\s.]+/u;

/**
 * The name to show and to write the file under. An agent chose it, so nothing of it can leave the folder it is written to, hide it, or
 * turn its extension around on screen.
 */
export const safeFileName = (name: string | undefined, mediaType: string): string => {
    const cleaned = (name ?? "").replaceAll(UNSAFE_IN_NAME, "_").replace(LEADING_DOTS, "").trim();
    const extension = EXTENSIONS[mediaType];

    if (cleaned === "") {
        return extension === undefined ? "file" : `file.${extension}`;
    }

    if (cutToBytes(cleaned, MAX_NAME_BYTES) === cleaned) {
        return cleaned;
    }

    const dot = cleaned.lastIndexOf(".");
    // At most 12 characters, so 48 bytes: there is always room for the name before it.
    const end = dot > 0 && cleaned.length - dot <= 12 ? cleaned.slice(dot) : "";

    return `${cutToBytes(cleaned, MAX_NAME_BYTES - 48)}${end}`;
};

const WEB_ADDRESS = /^https?:\/\//u;

interface FilePart {
    filename?: unknown;
    mediaType?: unknown;
    nsfwStatus?: unknown;
    type: "file";
    url: string;
}

/** A part the chat can show as a file: one with an address to get it from. */
export const isFilePart = (part: unknown): part is FilePart => {
    if (typeof part !== "object" || part === null) {
        return false;
    }

    const { type, url } = part as { type?: unknown; url?: unknown };

    return type === "file" && typeof url === "string" && WEB_ADDRESS.test(url);
};

const originOf = (url: string): string | undefined => {
    try {
        return new URL(url).origin;
    } catch {
        return undefined;
    }
};

/**
 * The files among a message's parts. A picture is drawn only from our own storage (`storageUrl`'s origin): one that lies elsewhere would
 * tell that place who reads the chat and when, so it is a card and is fetched only when the person asks for it. A recording in a person's
 * own message (`role`) is a voice note.
 */
export const filesOf = (parts: ReadonlyArray<unknown>, storageUrl: string, role?: string): ChatFile[] => {
    const storage = originOf(storageUrl);

    return parts.filter((part) => isFilePart(part)).map(({ filename, mediaType, nsfwStatus, url }) => {
        const type = typeof mediaType === "string" ? mediaType.toLowerCase() : "application/octet-stream";
        const isOurs = storage !== undefined && originOf(url) === storage;

        return {
            ...(nsfwStatus === "blocked" || nsfwStatus === "checking") && { held: nsfwStatus },
            isImage: IMAGE_TYPES.has(type) && isOurs,
            ...role === "user" && type === VOICE_NOTE_TYPE && isOurs && { isVoiceNote: true as const },
            mediaType: type,
            name: safeFileName(typeof filename === "string" ? filename : undefined, type),
            url,
        };
    });
};
