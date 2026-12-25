/**
 * Decodes a complete text file, in this order: a byte-order mark (UTF-8, UTF-16LE, UTF-16BE); UTF-16 without a mark;
 * strict UTF-8; and only for a file that is not UTF-8 a guess among GB18030, Shift_JIS, EUC-JP, EUC-KR, Big5 and
 * windows-1252. The platform's `TextDecoder` does the decoding (`fatal: true` throws on a byte the charset does not
 * have), and a plausibility score decides between the charsets that decode: a charset is taken only when the text it
 * gives is made of that language's usual characters. A short or ambiguous file is windows-1252, which `services/
 * document-parser` (`shape::decode_text`) also falls back to.
 */
export const decodeTextBytes = (bytes: Uint8Array): string => {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder().decode(bytes.subarray(3));
    }

    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder("utf-16le").decode(bytes);
    }

    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder("utf-16be").decode(bytes);
    }

    // Before the UTF-8 check: UTF-16 of ASCII text is valid UTF-8, with a NUL after every letter.
    const utf16 = utf16WithoutMark(bytes);

    if (utf16) {
        return new TextDecoder(utf16).decode(bytes);
    }

    const strict = decodeStrict("utf8", bytes);

    if (strict !== undefined) {
        return strict;
    }

    const lossy = new TextDecoder().decode(bytes);

    if (!mostlyNotUtf8(lossy)) {
        // UTF-8 with a stray byte: the good text stays, the stray byte is a replacement character.
        return lossy;
    }

    return decodeLegacy(bytes);
};

const decodeStrict = (label: string, bytes: Uint8Array): string | undefined => {
    try {
        return new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        // A byte the charset does not have, or a platform without that decoder.
        return undefined;
    }
};

/** UTF-16 when every other byte of the first kilobytes is a NUL (Latin text) and the rest are not. */
const utf16WithoutMark = (bytes: Uint8Array): "utf-16be" | "utf-16le" | undefined => {
    const length = Math.min(bytes.length, 4096) & ~1;
    const pairs = length / 2;

    if (pairs < 2) {
        return undefined;
    }

    let even = 0;
    let odd = 0;

    for (let index = 0; index < length; index += 2) {
        even += bytes[index] === 0 ? 1 : 0;
        odd += bytes[index + 1] === 0 ? 1 : 0;
    }

    // A quarter of the pairs is enough for text with CJK mixed in; the other half must have none.
    if (odd * 4 >= pairs && even * 20 < pairs) {
        return "utf-16le";
    }

    return even * 4 >= pairs && odd * 20 < pairs ? "utf-16be" : undefined;
};

/** Invalid sequences over 2 % of the text, or no valid multi-byte character at all. */
const mostlyNotUtf8 = (lossy: string): boolean => {
    let invalid = 0;
    let multiByte = false;

    for (const character of lossy) {
        if (character === "\u{FFFD}") {
            invalid += 1;
        } else if (character > "\u{7F}") {
            multiByte = true;
        }
    }

    return invalid > 0 && (!multiByte || invalid * 50 > lossy.length);
};

const LEGACY_FALLBACK = "windows-1252";

/** The order breaks a tie: Chinese first, as it has the most text on the web. */
const LEGACY_CHARSETS: ReadonlyArray<{ label: string; plausibility: (text: string) => number }> = [
    { label: "gb18030", plausibility: (text) => share(text, isChinese(HANZI_SIMPLIFIED)) },
    { label: "shift_jis", plausibility: (text) => share(text, isJapanese) },
    { label: "euc-jp", plausibility: (text) => share(text, isJapanese) },
    { label: "euc-kr", plausibility: (text) => share(text, isKorean) },
    { label: "big5", plausibility: (text) => share(text, isChinese(HANZI_TRADITIONAL)) },
];

/** What share of a text's characters beyond ASCII a charset's language uses a lot; 0 when the text holds a character no text has. */
const share = (text: string, typical: (character: string) => boolean): number => {
    let beyondAscii = 0;
    let hits = 0;

    for (const character of text) {
        const code = character.codePointAt(0) as number;

        // A replacement, a private-use character (Shift_JIS user-defined rows) or a control beyond ASCII is never in real text.
        if (code === 0xff_fd || (code >= 0xe0_00 && code <= 0xf8_ff) || (code >= 0x80 && code <= 0x9f)) {
            return 0;
        }

        if (code > 0x7f) {
            beyondAscii += 1;
            hits += typical(character) ? 1 : 0;
        }
    }

    return beyondAscii >= 2 && hits >= 2 ? hits / beyondAscii : 0;
};

const decodeLegacy = (bytes: Uint8Array): string => {
    let best: { label: string; score: number } | undefined;

    for (const { label, plausibility } of LEGACY_CHARSETS) {
        const text = decodeStrict(label, bytes);
        const score = text === undefined ? 0 : plausibility(text);

        if (score >= MIN_SHARE[label]! && (!best || score > best.score)) {
            best = { label, score };
        }
    }

    return new TextDecoder(best?.label ?? LEGACY_FALLBACK).decode(bytes);
};

/** Real text of a language is mostly its usual characters; random bytes that happen to decode are not. Korean has the plainest test: syllables only. */
const MIN_SHARE: Record<string, number> = { big5: 0.3, "euc-jp": 0.4, "euc-kr": 0.8, gb18030: 0.3, shift_jis: 0.4 };

const HANZI_SIMPLIFIED =
    "的一是不了人我在有他这中大来上国个到说们为子和你地出道也时年得就那要下以生会自着去之过家学对可她里后小么心多天而能好都然没日于起还发成事只作当想看文无开手十用主行方又如前所本见经头面公同三已老从动两长知民样现分将外但身些与高意进把法此实回二理美点月明其种声全工话儿者向情部正名定女问力机给等几很业最间新什写相应关";
const HANZI_TRADITIONAL =
    "的一是不了人我在有他這中大來上國個到說們為子和你地出道也時年得就那要下以生會自著去之過家學對可她裡後小麼心多天而能好都然沒日於起還發成事只作當想看文無開手十用主行方又如前所本見經頭面公同三已老從動兩長知民樣現分將外但身些與高意進把法此實回二理美點月明其種聲全工話兒者向情部正名定女問力機給等幾很業最間新什寫相應關";
const HANZI_JAPANESE = "日本人大年出国会社中上下時間事何私今来行見言思者方生子手目分東京都市学校先月火水木金土円口前後語電話車駅";
const CHINESE_PUNCTUATION = "，。、！？：；“”‘’（）《》";
const JAPANESE_PUNCTUATION = "、。「」『』・ー〜！？（）";

const isChinese = (hanzi: string) => (character: string) => hanzi.includes(character) || CHINESE_PUNCTUATION.includes(character);

const isJapanese = (character: string): boolean => {
    const code = character.codePointAt(0) as number;

    // Hiragana and katakana, not the half-width katakana that Chinese bytes decode to.
    return (code >= 0x30_41 && code <= 0x30_ff) || HANZI_JAPANESE.includes(character) || JAPANESE_PUNCTUATION.includes(character);
};

const isKorean = (character: string): boolean => {
    const code = character.codePointAt(0) as number;

    return code >= 0xac_00 && code <= 0xd7_a3;
};
