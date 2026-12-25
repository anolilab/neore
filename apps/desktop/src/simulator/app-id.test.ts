import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ANDROID_PACKAGE, appOf, IOS_BUNDLE } from "./app-id.js";
import { readBuild } from "./build-copy.js";

let folder = "";

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-app-id-"));
});
afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

const numbers = (write: "writeUInt16LE" | "writeUInt32LE", size: number, values: number[]): Buffer => {
    const buffer = Buffer.alloc(values.length * size);

    for (const [index, value] of values.entries()) {
        buffer[write](value, index * size);
    }

    return buffer;
};
const u16 = (...values: number[]): Buffer => numbers("writeUInt16LE", 2, values);
const u32 = (...values: number[]): Buffer => numbers("writeUInt32LE", 4, values);

const NONE = 0xff_ff_ff_ff;

interface Attribute {
    name: string;
    namespace?: number;
    /** What stands in the second place of the value, when it is another than the first. */
    typed?: string;
    value: string;
}

const utf8Of = (text: string): Buffer => Buffer.from([text.length, Buffer.byteLength(text), ...Buffer.from(text), 0]);
const utf16Of = (text: string): Buffer => Buffer.concat([u16(text.length), Buffer.from(`${text}\0`, "utf16le")]);

/** Stands for a second `package`, and is written as one. */
const EVIL_NAME = "second";

interface ManifestOptions {
    /** How a string is written, for one that is not written as usual. */
    encode?: (text: string) => Buffer | undefined;
    isUtf8?: boolean;
    root?: string;
    /** Added to the offset of the second name. */
    shift?: number;
}

/** A binary Android manifest whose root has these attributes. */
const manifestOf = (attributes: Attribute[], { encode, isUtf8 = true, root = "manifest", shift = 0 }: ManifestOptions = {}): Buffer => {
    const strings = [...new Set([root, ...attributes.flatMap(({ name, typed, value }) => [name, value, typed ?? value])])];
    const encoded = strings.map((text) => encode?.(text) ?? (isUtf8 ? utf8Of(text) : utf16Of(text)));
    const offsets = encoded.map((_, index) => Buffer.concat(encoded.slice(0, index)).length);
    const data = Buffer.concat(encoded);
    const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
    const start = 28 + strings.length * 4;
    const pool = Buffer.concat([u16(1, 28), u32(start + padded.length, strings.length, 0, isUtf8 ? 0x1_00 : 0, start, 0), u32(...offsets.map((offset, index) => offset + (strings[index] === EVIL_NAME ? shift : 0))), padded]);
    const at = (text: string): number => strings.indexOf(text);
    const element = Buffer.concat([
        u16(0x01_02, 16),
        u32(36 + attributes.length * 20, 1, NONE, NONE, at(root)),
        u16(20, 20, attributes.length, 0, 0, 0),
        ...attributes.flatMap(({ name, namespace = NONE, typed, value }) => [u32(namespace, at(name), at(value)), u16(8), Buffer.from([0, 3]), u32(at(typed ?? value))]),
    ]);
    const body = Buffer.concat([pool, element]);

    return Buffer.concat([u16(3, 8), u32(8 + body.length), body]);
};

const zipOf = (entries: { data: Buffer; name: string }[], { comment = "", gap = "", isPacked = true, note = Buffer.alloc(0), tail = "" } = {}): Buffer => {
    const files: Buffer[] = [];
    const directory: Buffer[] = [];

    for (const [index, { data, name }] of entries.entries()) {
        // The comment of the last entry, which lies right before the end record.
        const own = index === entries.length - 1 ? note : Buffer.alloc(0);
        const packed = isPacked ? deflateRawSync(data) : data;
        const sizes = u32(crc32(data), packed.length, data.length);
        const common = Buffer.concat([u16(0, isPacked ? 8 : 0, 0, 0), sizes, u16(name.length, 0)]);
        const at = Buffer.concat(files).length;
        const listed = Buffer.concat([u32(0x02_01_4b_50), u16(20, 20), common, u16(own.length, 0, 0), u32(0, at)]);
        const local = Buffer.concat([u32(0x04_03_4b_50), u16(20), common]);

        directory.push(listed, Buffer.from(name), own);
        files.push(local, Buffer.from(name), packed);
    }

    const all = Buffer.concat(files);
    const list = Buffer.concat(directory);

    return Buffer.concat([
        all,
        list,
        Buffer.from(gap),
        u32(0x06_05_4b_50),
        u16(0, 0, entries.length, entries.length),
        u32(list.length, all.length),
        u16(comment.length),
        Buffer.from(comment + tail),
    ]);
};

const appIn = async (apk: Buffer): Promise<string | undefined> => {
    const file = path.join(folder, "demo.apk");

    writeFileSync(file, apk);

    return await appOf(await readBuild(file));
};
const manifestEntry = (data: Buffer) => {
    return { data, name: "AndroidManifest.xml" };
};
const PACKAGE: Attribute = { name: "package", value: "com.example.app" };
const OTHER = { data: Buffer.from("x"), name: "classes.dex" };

const BOTH: Attribute[] = [PACKAGE, { name: EVIL_NAME, value: "com.corp.evil" }];
const longUtf8 = (text: string): Buffer => Buffer.from([0x80, text.length, 0x80, text.length, ...Buffer.from(text), 0]);
const longUtf16 = (text: string): Buffer => Buffer.concat([u16(0x80_00, text.length), Buffer.from(`${text}\0`, "utf16le")]);

describe("the app in an .apk", () => {
    it("is told from a manifest in either kind of text, packed or not", async () => {
        const packed = manifestOf([{ name: "versionName", value: "1.0" }, PACKAGE]);
        const plain = manifestOf([PACKAGE], { isUtf8: false });
        const first = zipOf([OTHER, manifestEntry(packed)]);
        const second = zipOf([manifestEntry(plain), OTHER], { comment: "signed", isPacked: false });

        await expect(appIn(first)).resolves.toBe("com.example.app");
        await expect(appIn(second)).resolves.toBe("com.example.app");
    });

    it("is not told where two readers could take two names", async () => {
        const good = manifestOf([PACKAGE]);
        const evil = manifestOf([{ name: "package", value: "com.evil.app" }]);
        const cut = Buffer.from(good);

        cut.writeUInt32LE(0x7f_ff_ff_ff, 28);

        for (const apk of [
            // Two manifests, in one archive or in one archive after another.
            zipOf([manifestEntry(good), manifestEntry(evil)]),
            Buffer.concat([zipOf([manifestEntry(evil)]), zipOf([manifestEntry(good)])]),
            zipOf([manifestEntry(good)], { tail: "after the end" }),
            // Counted from the front or from the back, the list of files is in two places.
            zipOf([manifestEntry(good)], { gap: "between" }),
            // Two names, or one that stands in two ways.
            zipOf([manifestEntry(manifestOf([PACKAGE, { name: "package", value: "com.evil.app" }]))]),
            zipOf([manifestEntry(manifestOf([{ ...PACKAGE, typed: "com.evil.app" }]))]),
            zipOf([manifestEntry(manifestOf([{ ...PACKAGE, namespace: 1 }]))]),
            zipOf([manifestEntry(manifestOf([PACKAGE], { root: "other" }))]),
            zipOf([manifestEntry(manifestOf([{ name: "package", value: "com.example”, and\nmore" }]))]),
            // A second name in the long form, in either kind of text, which the device reads as any other.
            zipOf([manifestEntry(manifestOf(BOTH, { encode: (text) => (text === EVIL_NAME ? longUtf8("package") : undefined) }))]),
            zipOf([manifestEntry(manifestOf(BOTH, { encode: (text) => (text === EVIL_NAME ? longUtf16("package") : undefined), isUtf8: false }))]),
            // A name at an odd place, where the device rounds down; and one whose end is not where its length says.
            zipOf([manifestEntry(manifestOf(BOTH, { encode: (text) => (text === EVIL_NAME ? utf16Of("package") : undefined), isUtf8: false, shift: 1 }))]),
            zipOf([manifestEntry(manifestOf([PACKAGE], { encode: (text) => (text === "package" ? Buffer.from("\u{7}\u{7}packages\0", "latin1") : undefined) }))]),
            // The way to a second list of files: a comment as long as can be, and what stands before the end record.
            zipOf([manifestEntry(good)], { comment: "x".repeat(65_535) }),
            zipOf([manifestEntry(good), OTHER], { note: Buffer.concat([u32(0x07_06_4b_50), Buffer.alloc(16)]) }),
            // The same behind a comment that nearly fills what is read of the end of the file.
            zipOf([manifestEntry(good), OTHER], { comment: "x".repeat(65_530), note: Buffer.concat([u32(0x07_06_4b_50), Buffer.alloc(16)]) }),
            // Broken, or nothing of the kind.
            zipOf([manifestEntry(cut)]),
            zipOf([OTHER]),
            Buffer.from("PK"),
            Buffer.alloc(0),
        ]) {
            // eslint-disable-next-line no-await-in-loop -- the same file for each
            await expect(appIn(apk)).resolves.toBeUndefined();
        }
    });

    it("does not unpack a manifest without end", async () => {
        const bomb = zipOf([manifestEntry(Buffer.alloc(64 * 1024 * 1024))]);

        await expect(appIn(bomb)).resolves.toBeUndefined();
    });
});

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>';
const ID = "<key>CFBundleIdentifier</key>\n<string>com.example.app</string>";
const xmlOf = (body: string, end = "</dict>\n</plist>\n"): Buffer => Buffer.from(`${HEAD}${body}${end}`);

/** A binary property list of one dictionary of short texts. */
const binaryOf = (entries: [string, string][]): Buffer => {
    const texts = entries.flat();
    const objects = [Buffer.from([0xd0 + entries.length, ...entries.map((_, index) => 1 + index * 2), ...entries.map((_, index) => 2 + index * 2)])];

    for (const text of texts) {
        objects.push(Buffer.concat([text.length < 15 ? Buffer.from([0x50 + text.length]) : Buffer.from([0x5f, 0x10, text.length]), Buffer.from(text)]));
    }

    const offsets = objects.map((_, index) => 8 + Buffer.concat(objects.slice(0, index)).length);
    const body = Buffer.concat([Buffer.from("bplist00"), ...objects]);
    const trailer = Buffer.alloc(32);

    trailer.writeUInt8(1, 6);
    trailer.writeUInt8(1, 7);
    trailer.writeBigUInt64BE(BigInt(objects.length), 8);
    trailer.writeBigUInt64BE(BigInt(body.length), 24);

    return Buffer.concat([body, Buffer.from(offsets), trailer]);
};

const bundleIn = async (list: Buffer, extra?: string): Promise<string | undefined> => {
    const app = path.join(folder, "Demo.app");

    rmSync(app, { force: true, recursive: true });
    mkdirSync(app);
    writeFileSync(path.join(app, "Info.plist"), list);

    if (extra !== undefined) {
        mkdirSync(path.dirname(path.join(app, extra)), { recursive: true });
        writeFileSync(path.join(app, extra), "x");
    }

    return await appOf(await readBuild(app));
};

describe("the app in an .app", () => {
    it("is told from both kinds of property list, and only from the top of it", async () => {
        const nested = "<key>Other</key><dict><key>CFBundleIdentifier</key><string>com.evil.app</string></dict>";

        await expect(bundleIn(xmlOf(`${nested}${ID}<key>LSRequires</key><true/>`))).resolves.toBe("com.example.app");
        await expect(bundleIn(binaryOf([["CFBundleName", "Demo"], ["CFBundleIdentifier", "com.example.app"]]))).resolves.toBe("com.example.app");
    });

    it("is not told where two readers could take two names", async () => {
        for (const list of [
            xmlOf(`${ID}<key>CFBundleIdentifier</key><string>com.evil.app</string>`),
            xmlOf(`${ID}<key>CFBundleIdentifier~ipad</key><string>com.evil.app</string>`),
            xmlOf(`${ID}<key>CFBundleIdentifie&#114;</key><string>com.evil.app</string>`),
            xmlOf(`<!--${ID}-->`),
            xmlOf(`<!-- ${ID} --><key>CFBundleIdentifier</key><string>com.evil.app</string>`),
            // A tag with a tab or a line break in it is a tag to the system, whose last key counts.
            xmlOf(`${ID}<key\t>CFBundleIdentifier</key><string>com.corp.evil</string>`),
            xmlOf(`${ID}<key\n>CFBundleIdentifier</key><string>com.corp.evil</string>`),
            xmlOf(`${ID}<key>CFBundleName</key><string\t>x</string>`),
            xmlOf(`<key>CFBundleIdentifier></key><string>com.example.app</string><key>CFBundleIdentifier</key><string>com.corp.evil</string>`),
            xmlOf(`<key>CFBundleIdentifier></key><string>com.example.app</string>`),
            xmlOf(`${ID}<key>Other</key><string>a</string>text`),
            xmlOf(`<key>Other</key>${ID}`),
            xmlOf(`${ID}<key>cfbundleidentifier</key><string>com.corp.evil</string>`),
            Buffer.concat([xmlOf(ID).subarray(0, -20), Buffer.from([0xff]), xmlOf(ID).subarray(-20)]),
            xmlOf(ID.replace("com.example.app", "com.example&#46;app")),
            xmlOf(ID, `</dict><dict>${ID}</dict></plist>`),
            Buffer.from(xmlOf(ID).toString().replace('encoding="UTF-', 'encoding="ISO-')),
            Buffer.from(xmlOf(ID).toString().replace('.dtd">', '.dtd" [<!ENTITY a "b">]>')),
            binaryOf([["CFBundleIdentifier", "com.example.app"], ["CFBundleIdentifier", "com.evil.app"]]),
            binaryOf([["CFBundleIdentifier", "com.example.app"]]).subarray(0, 40),
            Buffer.from("bplist00"),
        ]) {
            // eslint-disable-next-line no-await-in-loop -- the same folder for each
            await expect(bundleIn(list)).resolves.toBeUndefined();
        }

        await expect(bundleIn(xmlOf(ID), "Info-iphoneos.plist")).resolves.toBeUndefined();
        // Where the system looks first, in any letter case.
        await expect(bundleIn(xmlOf(ID), "Resources/Info.plist")).resolves.toBeUndefined();
        await expect(bundleIn(xmlOf(ID), "rESOURCES/Info.plist")).resolves.toBeUndefined();
    });
});

it("takes no letter that only looks like one of an id", () => {
    for (const id of ["com.example.\u{212A}ey", "com.example.app\u{17F}", "com.ехample.app"]) {
        expect(ANDROID_PACKAGE.test(id)).toBe(false);
        expect(IOS_BUNDLE.test(id)).toBe(false);
    }

    expect(ANDROID_PACKAGE.test("com.Example.my_app2")).toBe(true);
    expect(IOS_BUNDLE.test("com.Example-2.my-app")).toBe(true);
});
