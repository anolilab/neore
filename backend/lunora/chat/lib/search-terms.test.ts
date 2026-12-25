import { describe, expect, it } from "vitest";

import { documentTerms, documentTermsAt, hasCjkPair, matchesPhrases, phraseTermsOf } from "./search-terms";

// Text whose terms depend on how it is normalised: case and accents, decomposed marks, final sigma, Cyrillic marks,
// Chinese, Japanese and Korean pairs, Hangul jamo, emoji, invisible characters, an overlong word and other scripts.
const EDGE_CASES = [
    "Café crème, NOIR et Ünïcödé",
    "cafénoir",
    "ΟΔΟΣ οδός Σίσυφος ΣΟΦΟΣ.",
    "Йогурт й й Ёлка",
    "中文分词测试 日本語のテキスト 한국어 텍스트",
    "mixed中文abc日本def",
    "emoji 😀 test 👩‍👩‍👧 done",
    "foo​bar a<b c&d",
    `${"x".repeat(300)} short`,
    "İstanbul DİYARBAKIR",
    "각 jamo",
    "naïve façade coöperate",
    "ﬁne ligature",
    "１２３ fullwidth ＡＢＣ",
    "देवनागरी हिन्दी",
    "مرحبا بالعالم",
];

describe("documentTerms and documentTermsAt", () => {
    it("read the same terms, so a search and an excerpt never disagree on what matched", () => {
        for (const text of EDGE_CASES) {
            expect(
                documentTermsAt(text).map(({ term }) => term),
                text,
            ).toStrictEqual(documentTerms(text));
        }
    });
});

describe("hasCjkPair", () => {
    it.each(["日本", "你好", "한국", "テスト", "release 日本語", "a 你好 b"])("is true for %s", (text) => {
        expect(hasCjkPair(text)).toBe(true);
    });

    it.each(["", "ab", "go", "日", "日 本", "a日b", "deploy", "。。", "「日", "〜〜"])("is false for %s", (text) => {
        expect(hasCjkPair(text)).toBe(false);
    });
});

describe("quoted phrases", () => {
    const matches = (text: string, query: string): boolean => matchesPhrases(text, phraseTermsOf(query));

    it.each([
        ["The Rollout, date: Friday", '"rollout date"'],
        ["Le café crème est froid", "«cafe creme»"],
        ["Der Starttermin steht fest", "„starttermin steht“"],
        ["Deploy the rollout date", '"rollout da'],
        ["東京都庁へ行く", '"都庁へ"'],
        ["no quotes at all", "rollout date"],
        ["an empty quote asks for nothing", '"" rollout'],
    ])("%s holds %s", (text, query) => {
        expect(matches(text, query)).toBe(true);
    });

    it.each([
        ["the date of the rollout", '"rollout date"'],
        ["rollout dates", '"rollout date"'],
        ["the rollout and its date", '"rollout date"'],
        ["go live on Friday", '"go live" "on Monday"'],
    ])("%s does not hold %s", (text, query) => {
        expect(matches(text, query)).toBe(false);
    });
});
