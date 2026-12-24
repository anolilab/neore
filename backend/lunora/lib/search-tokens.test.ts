import { searchTerms } from "lunorash/server";
import { describe, expect, it } from "vitest";

import { searchTokensOf } from "./search-tokens";

describe(searchTokensOf, () => {
    it("splits Han, kana and Hangul runs into overlapping pairs, as the search index does", () => {
        expect(searchTokensOf("北京大学は東京にある")).toContain("大学");
        expect(searchTokensOf("大学")).toEqual(["大学"]);
    });

    it("keeps the breve and diaeresis of a Cyrillic letter and drops other marks", () => {
        expect(searchTokensOf("Ёж и йод")).toEqual(["ёж", "и", "йод"]);
        expect(searchTokensOf("Café naïve")).toEqual(["cafe", "naive"]);
        expect(searchTokensOf("Café-Überblick ERR_CONN_RESET v2.1")).toEqual(["cafe", "uberblick", "err", "conn", "reset", "v2", "1"]);
    });

    // Case and accents, decomposed marks, final sigma, Cyrillic marks, Chinese, Japanese and Korean pairs, Hangul jamo, emoji, invisible
    // characters, an overlong word, other scripts, and a term written twice (a query keeps its last place).
    it.each([
        "Café crème, NOIR et Ünïcödé",
        "cafe\u{301}noir",
        "ΟΔΟΣ οδός Σίσυφος ΣΟΦΟΣ.",
        "Йогурт и\u{306} й Ёлка",
        "中文分词测试 日本語のテキスト 한국어 텍스트",
        "mixed中文abc日本def",
        "emoji 😀 test 👩\u{200D}👩\u{200D}👧 done",
        "foo\u{200B}bar a<b c&d",
        `${"x".repeat(300)} short`,
        "İstanbul DİYARBAKIR",
        "\u{1100}\u{1161}\u{11A8} jamo",
        "ﬁne ligature",
        "１２３ fullwidth ＡＢＣ",
        "देवनागरी हिन्दी",
        "مرحبا بالعالم",
        "deploy the api, then deploy again",
    ])("reads the terms Lunora counts in a query: %s", (text) => {
        const tokens = searchTokensOf(text);

        expect(tokens.filter((token, index) => tokens.lastIndexOf(token) === index)).toStrictEqual(searchTerms(text));
    });
});
