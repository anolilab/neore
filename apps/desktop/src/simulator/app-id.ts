/**
 * Which app is in a build, for the question before it is installed. The build is an agent's file and nobody has agreed to anything yet, so no tool
 * of the SDK or of the system parses it: this reads the one name, within bounds, and knows nothing else of the formats. A name read here but not
 * by the device would be worse than none: whatever two readers could take differently is answered with "cannot tell", never with a guess.
 */
import type { FileHandle } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

import type { Build } from "./build-copy.js";
import { readListed } from "./build-copy.js";
import { SimulatorError } from "./simulator-error.js";

/** Without the flag `i`: together with `u` it makes `\w` and `[a-z]` take the Kelvin sign and the long s, which look like other letters. */
export const ANDROID_PACKAGE = /^[A-Za-z]\w*(?:\.[A-Za-z]\w*)+$/u;
export const IOS_BUNDLE = /^[A-Za-z0-9][\w-]*(?:\.[\w-]+)+$/u;
const MAX_ID = 200;

const MAX_DIRECTORY = 16 * 1024 * 1024;
const MAX_DOCUMENT = 4 * 1024 * 1024;
const END_OF_DIRECTORY = 22;
const MAX_COMMENT = 65_535;

/** Something this reader does not take. */
const refuse = (): never => {
    throw new RangeError("not a build this reads");
};

const need = (isSo: boolean): void => {
    if (!isSo) {
        refuse();
    }
};

const readAt = async (file: FileHandle, offset: number, length: number): Promise<Buffer> => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, offset);

    need(bytesRead === length);

    return buffer;
};

/** The one file of this name in a zip archive. */
const zipEntry = async (file: FileHandle, size: number, wanted: string): Promise<Buffer> => {
    const tailSize = Math.min(size, END_OF_DIRECTORY + MAX_COMMENT);
    const tail = await readAt(file, size - tailSize, tailSize);
    const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

    // The last end record is the one everybody finds, and it has to end the file: with something after it, readers begin to differ.
    need(at !== -1 && at + END_OF_DIRECTORY + tail.readUInt16LE(at + 20) === tail.length);

    const count = tail.readUInt16LE(at + 10);
    const directorySize = tail.readUInt32LE(at + 12);
    const directoryAt = tail.readUInt32LE(at + 16);

    need(tail.readUInt32LE(at + 4) === 0 && tail.readUInt16LE(at + 8) === count && directorySize <= MAX_DIRECTORY);
    need(directoryAt + directorySize === size - tailSize + at);

    const directory = await readAt(file, directoryAt, directorySize);
    const found: number[] = [];
    let position = 0;

    for (let index = 0; index < count; index += 1) {
        need(directory.readUInt32LE(position) === 0x02_01_4b_50);

        const nameSize = directory.readUInt16LE(position + 28);

        if (directory.toString("latin1", position + 46, position + 46 + nameSize) === wanted) {
            found.push(position);
        }

        position += 46 + nameSize + directory.readUInt16LE(position + 30) + directory.readUInt16LE(position + 32);
    }

    need(position === directory.length && found.length === 1);

    const entry = directory.subarray(found[0]);
    const method = entry.readUInt16LE(10);
    const packedSize = entry.readUInt32LE(20);
    const fullSize = entry.readUInt32LE(24);
    const localAt = entry.readUInt32LE(42);

    // Not encrypted, and packed the one way or not at all.
    // eslint-disable-next-line no-bitwise -- the first flag
    need((entry.readUInt16LE(8) & 1) === 0 && (method === 8 || (method === 0 && packedSize === fullSize)) && packedSize <= MAX_DOCUMENT && fullSize <= MAX_DOCUMENT);

    const local = await readAt(file, localAt, 30 + wanted.length);

    need(local.readUInt32LE(0) === 0x04_03_4b_50 && local.readUInt16LE(26) === wanted.length && local.toString("latin1", 30) === wanted);

    const packed = await readAt(file, localAt + 30 + wanted.length + local.readUInt16LE(28), packedSize);
    const full = method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: MAX_DOCUMENT });

    need(full.length === fullSize);

    return full;
};

const NONE = 0xff_ff_ff_ff;
const STRING_POOL = 0x00_01;
const XML = 0x00_03;
const NAMESPACE = 0x01_00;
const START_ELEMENT = 0x01_02;
const RESOURCE_MAP = 0x01_80;
const TYPE_STRING = 3;
/** Of one attribute, and of the header of an element. The format has not had another in its life. */
const ATTRIBUTE_SIZE = 20;
const ELEMENT_HEADER = 16;

/** A string of the pool that begins at `pool`. Names are short: a long one is not what is looked for. */
const poolString = (xml: Buffer, pool: number, index: number): string => {
    const start = pool + xml.readUInt32LE(pool + 20) + xml.readUInt32LE(pool + xml.readUInt16LE(pool + 2) + index * 4);

    need(index < xml.readUInt32LE(pool + 8) && start < pool + xml.readUInt32LE(pool + 4));

    // eslint-disable-next-line no-bitwise -- the flag for UTF-8
    if ((xml.readUInt32LE(pool + 16) & 0x1_00) === 0) {
        const length = xml.readUInt16LE(start);

        return length > MAX_ID ? "" : xml.toString("utf16le", start + 2, start + 2 + length * 2);
    }

    // Two lengths, in characters and in bytes; those of a longer string take two bytes each.
    const bytes = xml.readUInt8(start + 1);

    return xml.readUInt8(start) > 0x7f || bytes > 0x7f ? "" : xml.toString("utf8", start + 2, start + 2 + bytes);
};

/** The `package` of the root element of a binary Android manifest. */
const packageOf = (xml: Buffer): string => {
    need(xml.readUInt16LE(0) === XML && xml.readUInt16LE(2) === 8 && xml.readUInt32LE(4) === xml.length);
    need(xml.readUInt16LE(8) === STRING_POOL);

    const pool = 8;
    let at = pool + xml.readUInt32LE(pool + 4);

    while (xml.readUInt16LE(at) !== START_ELEMENT) {
        const kind = xml.readUInt16LE(at);
        const size = xml.readUInt32LE(at + 4);

        need((kind === RESOURCE_MAP || kind === NAMESPACE) && size >= 8);
        at += size;
    }

    const element = at + ELEMENT_HEADER;

    need(xml.readUInt16LE(at + 2) === ELEMENT_HEADER && poolString(xml, pool, xml.readUInt32LE(element + 4)) === "manifest");
    need(xml.readUInt16LE(element + 8) === ATTRIBUTE_SIZE && xml.readUInt16LE(element + 10) === ATTRIBUTE_SIZE);

    const attributes = Array.from({ length: xml.readUInt16LE(element + 12) }, (_, index) => element + ATTRIBUTE_SIZE + index * ATTRIBUTE_SIZE).filter(
        (attribute) => poolString(xml, pool, xml.readUInt32LE(attribute + 4)) === "package",
    );
    const [attribute = -1] = attributes;

    // One, in no namespace, a string, and the same string in both places it stands.
    need(attributes.length === 1);

    const value = xml.readUInt32LE(attribute + 16);

    need(xml.readUInt32LE(attribute) === NONE && xml.readUInt8(attribute + 15) === TYPE_STRING && xml.readUInt32LE(attribute + 8) === value);

    return poolString(xml, pool, value);
};

const BUNDLE_KEY = "CFBundleIdentifier";

/** The id among the entries of the top dictionary. A key like it with an ending counts for some devices only (`…~ipad`). */
const bundleOf = (entries: ReadonlyArray<readonly [key: string, value: string | undefined]>): string => {
    const like = entries.filter(([key]) => key.startsWith(BUNDLE_KEY));

    need(like.length === 1 && like[0]?.[0] === BUNDLE_KEY);

    return like[0]?.[1] ?? refuse();
};

/** The top dictionary of a binary property list, with the values that are plain text. */
const binaryEntries = (list: Buffer): (readonly [string, string | undefined])[] => {
    const trailer = list.length - 32;
    const offsetSize = list.readUInt8(trailer + 6);
    const refSize = list.readUInt8(trailer + 7);
    const objects = Number(list.readBigUInt64BE(trailer + 8));
    const top = Number(list.readBigUInt64BE(trailer + 16));
    const table = Number(list.readBigUInt64BE(trailer + 24));

    need(offsetSize >= 1 && offsetSize <= 4 && refSize >= 1 && refSize <= 4 && table + objects * offsetSize === trailer);

    const objectAt = (index: number): number => {
        need(index < objects);

        return list.readUIntBE(table + index * offsetSize, offsetSize);
    };
    /** The count in a marker, or in the number after it, and where what it counts begins. */
    const counted = (at: number): { count: number; start: number } => {
        const count = list.readUInt8(at) % 16;

        if (count < 15) {
            return { count, start: at + 1 };
        }

        const width = 2 ** (list.readUInt8(at + 1) - 0x10);

        need([1, 2, 4].includes(width));

        return { count: list.readUIntBE(at + 2, width), start: at + 2 + width };
    };
    const textAt = (at: number): string | undefined => {
        const kind = Math.floor(list.readUInt8(at) / 16);

        if (kind !== 5 && kind !== 6) {
            return undefined;
        }

        const { count, start } = counted(at);
        const end = start + count * (kind === 5 ? 1 : 2);

        need(end <= table);

        // The wide form is only used for what is not plain ASCII, which no id is.
        return kind === 5 ? list.toString("latin1", start, end) : Buffer.from(list.subarray(start, end)).swap16().toString("utf16le");
    };
    const dictionary = objectAt(top);

    need(Math.floor(list.readUInt8(dictionary) / 16) === 0xd);

    const { count, start } = counted(dictionary);

    need(start + count * refSize * 2 <= table);

    return Array.from({ length: count }, (_, index) => {
        const key = textAt(objectAt(list.readUIntBE(start + index * refSize, refSize)));

        return [key ?? refuse(), textAt(objectAt(list.readUIntBE(start + (count + index) * refSize, refSize)))] as const;
    });
};

const XML_HEAD = /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<!DOCTYPE plist PUBLIC "-\/\/Apple(?: Computer)?\/\/DTD PLIST 1\.0\/\/EN" "https?:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">\s*<plist version="1\.0">\s*<dict>/u;

/** The same of one written as XML, as Apple's own tools write it: with a comment, a declaration or a reference of any kind in it, it is refused. */
const xmlEntries = (list: string): (readonly [string, string | undefined])[] => {
    const head = XML_HEAD.exec(list) ?? refuse();
    const parts = list.slice(head[0].length).split("<");
    const entries: (readonly [string, string | undefined])[] = [];
    let depth = 1;

    for (const [index, part] of parts.entries()) {
        const [tag = "", text = ""] = part.split(">", 2);

        need(!tag.startsWith("!") && !tag.startsWith("?") && !tag.includes(" "));

        if (tag === "dict" || tag === "array") {
            depth += 1;
        } else if (tag === "/dict" || tag === "/array") {
            depth -= 1;
        } else if (tag === "key" && depth === 1) {
            need(!text.includes("&"));

            const value = parts[index + 2] ?? "";

            entries.push([text, value.startsWith("string>") && !value.includes("&") ? value.slice("string>".length) : undefined]);
        }

        // What follows the end of the dictionary is not read, and has to be the end.
        if (depth === 0) {
            need(parts.slice(index + 1).join("<").trim() === "/plist>");

            return entries;
        }
    }

    return refuse();
};

/** Places where some system looks for another `Info.plist` than the one at the top. */
const OTHER_INFO = /^(?:Info[-~]|Contents[/\\]|Support Files[/\\])/iu;

const idIn = async (build: Build): Promise<string> => {
    if (build.path.endsWith(".apk")) {
        const manifest = await readListed(build, "", async (file, size) => await zipEntry(file, size, "AndroidManifest.xml"));
        const id = packageOf(manifest);

        need(ANDROID_PACKAGE.test(id));

        return id;
    }

    need(build.files.every(({ name }) => !OTHER_INFO.test(name)));

    const list = await readListed(build, "Info.plist", async (file, size) => {
        need(size <= MAX_DOCUMENT);

        return await readAt(file, 0, size);
    });
    const id = bundleOf(list.toString("latin1", 0, 8) === "bplist00" ? binaryEntries(list) : xmlEntries(list.toString("utf8")));

    need(IOS_BUNDLE.test(id));

    return id;
};

/** The id of the app in a build, or `undefined` when it cannot be told for sure. */
export const appOf = async (build: Build): Promise<string | undefined> => {
    try {
        const id = await idIn(build);

        return id.length > MAX_ID ? undefined : id;
    } catch (error) {
        // The build changed while it was read: that is no question of a format.
        if (error instanceof SimulatorError) {
            throw error;
        }

        return undefined;
    }
};
