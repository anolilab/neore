import { describe, expect, it } from "vitest";

import { decodeTextBytes } from "./decode-text";

describe(decodeTextBytes, () => {
    it("decodes UTF-16LE from its byte-order mark, without the mark", () => {
        expect(decodeTextBytes(new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0x62, 0x00]))).toBe("a,b");
    });

    it("decodes UTF-16BE from its byte-order mark", () => {
        expect(decodeTextBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x61, 0x00, 0x2c, 0x00, 0x62]))).toBe("a,b");
    });

    it("decodes UTF-8, with or without a UTF-8 byte-order mark", () => {
        expect(decodeTextBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x2c, 0x62]))).toBe("a,b");
        expect(decodeTextBytes(new TextEncoder().encode("a,€"))).toBe("a,€");
    });
});

describe("decodeTextBytes without a byte-order mark", () => {
    const hex = (value: string) => Uint8Array.from(value.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));

    // Bytes as the Windows and legacy editors of each language write them.
    it.each([
        [
            "GBK",
            "c4e3bac3a3acbbb6d3adc0b4b5bdd6d0b9faa1a3bdf1ccecccecc6f8badcbac3a3acced2c3c7d2bbc6f0c8a5d1a7d0a3a1a3",
            "你好，欢迎来到中国。今天天气很好，我们一起去学校。",
        ],
        ["a short GBK text", "c4e3bac3", "你好"],
        ["Shift_JIS", "82b182f182c982bf82cd814190a28a4581428da193fa82cd82a282a293568b4382c582b78142", "こんにちは、世界。今日はいい天気です。"],
        ["EUC-JP", "a4b3a4f3a4cba4c1a4cfa1a2baa3c6fca4cfa4a4a4a4c5b7b5a4a4c7a4b9a4cda1a3", "こんにちは、今日はいい天気ですね。"],
        ["EUC-KR", "bec8b3e7c7cfbcbcbfe42e20bfc0b4c3c0ba20b3afbebeb0a120c1c1bdc0b4cfb4d92e", "안녕하세요. 오늘은 날씨가 좋습니다."],
        [
            "Big5",
            "a741a66ea141c577aaefa8d3a8eca578c657a143a4b5a4d1a4d1aef0abdca66ea141a7daadcca440b05fa568bec7aed5a143",
            "你好，歡迎來到台灣。今天天氣很好，我們一起去學校。",
        ],
        [
            "a German windows-1252 text",
            "4772fcdf6520617573204dfc6e6368656e3a20dc626572206469652053747261df6520676568656e20776972207a757220c47066656c73747261df652e",
            "Grüße aus München: Über die Straße gehen wir zur Äpfelstraße.",
        ],
        ["a short German word", "53747261df65", "Straße"],
    ])("reads %s", (_name, bytes, text) => {
        expect(decodeTextBytes(hex(bytes))).toBe(text);
    });

    it("reads UTF-16 without a mark", () => {
        const text = "Grüße, 世界";
        const bytes = new Uint8Array(text.length * 2);

        for (const [index, character] of [...text].entries()) {
            const code = character.codePointAt(0) as number;

            bytes[index * 2] = code & 0xff;
            bytes[index * 2 + 1] = code >> 8;
        }

        expect(decodeTextBytes(bytes)).toBe(text);
    });

    it("keeps UTF-8 text, and the good text of UTF-8 with one stray byte", () => {
        const text = "Grüße aus München, 你好，こんにちは、안녕하세요. ".repeat(10);

        expect(decodeTextBytes(new TextEncoder().encode(text))).toBe(text);

        const stray = new Uint8Array([...new TextEncoder().encode(text), 0xff]);

        expect(decodeTextBytes(stray)).toBe(`${text}\u{FFFD}`);
    });
});
