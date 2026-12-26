import type { UPLOAD_ALLOWED_MIME } from "@neore/backend/upload-file-types";

type AllowedType = (typeof UPLOAD_ALLOWED_MIME)[number];

/**
 * The file extensions of every type the server takes (`UPLOAD_ALLOWED_MIME`), with the dot. A dropzone offers them beside the type, since a
 * browser reports no type for many of these files. The record names every allowed type, so a type added to the list does not compile
 * until it is placed here; a type with no extension a browser may leave unnamed has an empty list.
 */
const EXTENSIONS_BY_TYPE: Readonly<Record<AllowedType, ReadonlyArray<string>>> = {
    "application/epub+zip": [".epub"],
    "application/javascript": [],
    "application/json": [".json"],
    "application/msword": [".doc"],
    "application/pdf": [".pdf"],
    "application/rtf": [".rtf"],
    "application/typescript": [],
    "application/vnd.ms-excel": [".xls"],
    "application/vnd.ms-powerpoint": [".ppt"],
    "application/vnd.oasis.opendocument.presentation": [".odp"],
    "application/vnd.oasis.opendocument.spreadsheet": [".ods"],
    "application/vnd.oasis.opendocument.text": [".odt"],
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": [".pptx"],
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
    "application/xml": [".xml"],
    "image/bmp": [".bmp"],
    "image/gif": [".gif"],
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/svg+xml": [".svg"],
    "image/webp": [".webp"],
    "image/x-icon": [".ico"],
    "text/css": [".css"],
    "text/csv": [".csv"],
    "text/html": [".html", ".htm"],
    "text/javascript": [".js", ".mjs"],
    "text/markdown": [".md", ".markdown", ".mdx"],
    "text/plain": [".txt", ".rst"],
    "text/tab-separated-values": [".tsv"],
    "text/xml": [],
    "text/yaml": [".yaml", ".yml"],
};

const TYPE_BY_EXTENSION: ReadonlyMap<string, AllowedType> = new Map(
    (Object.entries(EXTENSIONS_BY_TYPE) as [AllowedType, ReadonlyArray<string>][]).flatMap(([type, extensions]) =>
        extensions.map((extension): [string, AllowedType] => [extension, type]),
    ),
);

/** A type that says what the bytes are, so the file's name does not overrule it: a photo named `notes.txt` is no text. */
const MEDIA_TYPE = /^(?:audio|image|video)\//u;

/**
 * A dropzone's `accept` for `types`: each type with its extensions, so a file the browser gives no type is let through by its name.
 * Pass the server's list, or a typed part of it, and nothing is offered that the server refuses.
 */
export const uploadAccept = (types: ReadonlyArray<AllowedType>): Record<string, string[]> =>
    Object.fromEntries(types.map((type) => [type, [...EXTENSIONS_BY_TYPE[type]]]));

/**
 * The type a picked file is uploaded as: the one its extension names, since a browser reports a `.md` or `.odt` with none and a `.csv`
 * as Excel, else the browser's own. A type that is media is kept as the browser gave it. The server still checks the bytes.
 */
export const uploadContentType = (file: { name: string; type: string }): string => {
    if (MEDIA_TYPE.test(file.type)) {
        return file.type;
    }

    const dot = file.name.lastIndexOf(".");

    return (dot === -1 ? undefined : TYPE_BY_EXTENSION.get(file.name.slice(dot).toLowerCase())) ?? file.type;
};

/** The first extension of each type, upper case, without the dot and in alphabetical order: how a dropzone names its formats to a person. */
export const uploadFormatLabels = (types: ReadonlyArray<AllowedType>): string[] =>
    types
        .flatMap((type) => {
            const [extension] = EXTENSIONS_BY_TYPE[type];

            return extension ? [extension.slice(1).toUpperCase()] : [];
        })
        .toSorted((first, second) => first.localeCompare(second));
