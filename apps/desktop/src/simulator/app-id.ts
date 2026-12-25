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
/** In a field of two bytes this says "look in the other, larger directory", which is not read here. */
const ELSEWHERE = 0xff_ff;
const LARGE_LOCATOR = 20;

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
    const tailSize = Math.min(size, LARGE_LOCATOR + END_OF_DIRECTORY + ELSEWHERE);
    const tail = await readAt(file, size - tailSize, tailSize);
    const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

    // The last end record is the one everybody finds, and it has to end the file: with something after it, readers begin to differ.
    need(at !== -1 && at + END_OF_DIRECTORY + tail.readUInt16LE(at + 20) === tail.length);

    // Nor may anything lead to that other directory: not a field, and not a locator before the record, wherever it is hidden.
    need(tail.readUInt16LE(at + 20) !== ELSEWHERE && tail.readUInt16LE(at + 10) !== ELSEWHERE);
    need(at < LARGE_LOCATOR || tail.readUInt32LE(at - LARGE_LOCATOR) !== 0x07_06_4b_50);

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

/** Of a pool of strings, which has had no styles in any manifest. */
const POOL_HEADER = 28;
const UTF8 = 0x1_00;
const PLAIN = /^[\u{20}-\u{7E}]*$/u;

/**
 * A string of the pool that begins at `pool`. Everything looked at here is a short name in plain letters. One written in any other way, long, at an odd
 * place, without its end, is not passed over, since the device may read it as the very name that is looked for.
 */
const poolString = (xml: Buffer, pool: number, index: number): string => {
    need(index < xml.readUInt32LE(pool + 8));

    const offset = xml.readUInt32LE(pool + POOL_HEADER + index * 4);
    const start = pool + xml.readUInt32LE(pool + 20) + offset;
    // eslint-disable-next-line no-bitwise -- a flag
    const isUtf8 = (xml.readUInt32LE(pool + 16) & UTF8) !== 0;
    // Two lengths, in characters and in bytes, which are one for plain letters; or one length of two bytes.
    const length = isUtf8 ? xml.readUInt8(start) : xml.readUInt16LE(start);
    const width = isUtf8 ? 1 : 2;
    const end = start + 2 + length * width;

    need(length <= 0x7f && (isUtf8 ? xml.readUInt8(start + 1) === length : offset % 2 === 0));
    need(end + width <= pool + xml.readUInt32LE(pool + 4) && xml.readUIntLE(end, width) === 0);

    const text = xml.toString(isUtf8 ? "utf8" : "utf16le", start + 2, end);

    need(PLAIN.test(text));

    return text;
};

/** The `package` of the root element of a binary Android manifest. */
const packageOf = (xml: Buffer): string => {
    need(xml.readUInt16LE(0) === XML && xml.readUInt16LE(2) === 8 && xml.readUInt32LE(4) === xml.length);
    need(xml.readUInt16LE(8) === STRING_POOL);

    const pool = 8;
    const poolSize = xml.readUInt32LE(pool + 4);

    // No styles, and everything at a place that divides by four, as each part of the format is.
    need(xml.readUInt16LE(pool + 2) === POOL_HEADER && xml.readUInt32LE(pool + 12) === 0 && xml.readUInt32LE(pool + 20) % 4 === 0 && poolSize % 4 === 0);

    let at = pool + poolSize;

    while (xml.readUInt16LE(at) !== START_ELEMENT) {
        const kind = xml.readUInt16LE(at);
        const size = xml.readUInt32LE(at + 4);

        need((kind === RESOURCE_MAP || kind === NAMESPACE) && size >= 8 && size % 4 === 0);
        at += size;
    }

    const element = at + ELEMENT_HEADER;

    need(xml.readUInt16LE(at + 2) === ELEMENT_HEADER && poolString(xml, pool, xml.readUInt32LE(element + 4)) === "manifest");
    need(xml.readUInt16LE(element + 8) === ATTRIBUTE_SIZE && xml.readUInt16LE(element + 10) === ATTRIBUTE_SIZE);

    const count = xml.readUInt16LE(element + 12);

    need(xml.readUInt32LE(at + 4) === ELEMENT_HEADER + ATTRIBUTE_SIZE + count * ATTRIBUTE_SIZE);

    const attributes = Array.from({ length: count }, (_, index) => element + ATTRIBUTE_SIZE + index * ATTRIBUTE_SIZE).filter(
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
    const like = entries.filter(([key]) => key.toLowerCase().includes(BUNDLE_KEY.toLowerCase()));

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

const HOLDERS: ReadonlySet<string> = new Set(["array", "dict"]);
const TEXTS: ReadonlySet<string> = new Set(["data", "date", "integer", "key", "real", "string"]);
const OTHERS: ReadonlySet<string> = new Set(["/array", "/dict", "array/", "data/", "dict/", "false/", "string/", "true/"]);

interface XmlPart {
    tag: string;
    text: string;
}

/**
 * The parts after the start of the top dictionary. Only the form Apple's own tools write is taken, to the letter: these tags, with nothing else in them
 * and nothing between them. Whatever else XML allows, a system may read in its own way, a tag with a tab in it for one.
 */
const xmlParts = (list: string): XmlPart[] => {
    const head = XML_HEAD.exec(list) ?? refuse();
    const [before = "", ...pieces] = list.slice(head[0].length).split("<");
    const split = pieces.map((piece): XmlPart => {
        const end = piece.indexOf(">");

        // One `>` in each: a second one would stand in a text.
        need(end !== -1 && end === piece.lastIndexOf(">"));

        return { tag: piece.slice(0, end), text: piece.slice(end + 1) };
    });
    const last = split.pop();
    const parts: XmlPart[] = [];

    need(before.trim() === "" && last?.tag === "/plist" && last.text.trim() === "");

    for (let index = 0; index < split.length; index += 1) {
        const part = split[index] as XmlPart;

        if (TEXTS.has(part.tag)) {
            // Its end has to be the very next.
            index += 1;

            const end = split[index];

            need(end?.tag === `/${part.tag}` && end.text.trim() === "");
        } else {
            need((HOLDERS.has(part.tag) || OTHERS.has(part.tag)) && part.text.trim() === "");
        }

        parts.push(part);
    }

    return parts;
};

/** The text of a value that is one and stands there as it is. */
const plainText = ({ tag, text }: XmlPart): string | undefined => (tag === "string" && !text.includes("&") ? text : undefined);

/** The same of one written as XML. */
const xmlEntries = (list: string): (readonly [string, string | undefined])[] => {
    const entries: (readonly [string, string | undefined])[] = [];
    const holders = ["dict"];
    let key: string | undefined;

    for (const { tag, text } of xmlParts(list)) {
        // Nothing may follow the end of the top dictionary.
        need(holders.length > 0);

        if (tag.startsWith("/")) {
            need(holders.pop() === tag.slice(1));
        } else if (key === undefined && holders.length === 1) {
            // At the top keys and values take turns.
            need(tag === "key" && !text.includes("&"));
            key = text;
        } else if (holders.length === 1) {
            need(tag !== "key");

            entries.push([key ?? refuse(), plainText({ tag, text })]);
            key = undefined;
        }

        if (HOLDERS.has(tag)) {
            holders.push(tag);
        }
    }

    need(holders.length === 0 && key === undefined);

    return entries;
};

/** The text of a list, if it is what these bytes say and nothing had to be mended. */
const textOf = (list: Buffer): string => {
    const text = list.toString("utf8");

    need(!text.includes("\0") && Buffer.from(text, "utf8").equals(list));

    return text;
};

/** Places where some system looks for another `Info.plist` than the one at the top. */
const OTHER_INFO = /^(?:Info[-~]|Contents[/\\]|Resources[/\\]|Support Files[/\\])/iu;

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
    const id = bundleOf(list.toString("latin1", 0, 8) === "bplist00" ? binaryEntries(list) : xmlEntries(textOf(list)));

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
