/** Which of the nine languages a mail is written in, chosen from text that anybody can send. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
    DEFAULT_EMAIL_LOCALE,
    EMAIL_LOCALES,
    emailLocaleFromAcceptLanguage,
    emailLocaleFromCookie,
    emailLocaleOf,
    isEmailLocale,
    requestEmailLocale,
    requestLocaleOf,
} from "./locale";

const REPOSITORY = join(import.meta.dirname, "..", "..", "..");

describe("the nine languages", () => {
    it("are the web app's, and the ones the stored field takes", () => {
        const web = readFileSync(join(REPOSITORY, "apps/web/src/lib/intl/shared.ts"), "utf8");
        const webLocales = [...web.slice(web.indexOf("export const locales")).matchAll(/^ {4}([a-z]{2}): "[A-Z]{2}",$/gmu)].map((match) => match[1]);
        const field = readFileSync(join(import.meta.dirname, "language.ts"), "utf8");
        const fieldLocales = [...field.slice(field.indexOf("const vAppLanguage")).matchAll(/v\.literal\("([a-z]{2})"\)/gu)].map((match) => match[1]);

        expect([...EMAIL_LOCALES]).toEqual(webLocales);
        expect(fieldLocales).toEqual([...EMAIL_LOCALES]);
        expect(DEFAULT_EMAIL_LOCALE).toBe("en");
    });

    it("are recognised only by their exact name", () => {
        expect(EMAIL_LOCALES.every((locale) => isEmailLocale(locale))).toBe(true);
        expect(isEmailLocale("de-AT")).toBe(false);
        expect(isEmailLocale("constructor")).toBe(false);
        expect(isEmailLocale(undefined)).toBe(false);
    });
});

describe("emailLocaleOf (a tag, untrusted)", () => {
    it.each([
        ["de", "de"],
        ["de-AT", "de"],
        ["de_CH", "de"],
        ["pt-BR", "pt"],
        ["pt-PT", "pt"],
        ["zh-TW", "zh"],
        ["zh-Hant-HK", "zh"],
        ["ZH-cn", "zh"],
        [" ja ", "ja"],
        ["en-GB", "en"],
    ])("%s is %s", (tag, expected) => {
        expect(emailLocaleOf(tag)).toBe(expected);
    });

    it.each([
        "",
        "ru",
        "nb-NO",
        "../",
        "../../etc/passwd",
        "de/../x",
        "__proto__",
        "constructor",
        "toString",
        "d",
        "deu",
        "de;q=1",
        `de-${"x".repeat(100)}`,
        "x".repeat(10_000),
    ])("%j is none of them", (tag) => {
        expect(emailLocaleOf(tag)).toBeUndefined();
    });

    it.each([null, undefined, 12, {}, ["de"]])("%j is not a tag", (tag) => {
        expect(emailLocaleOf(tag)).toBeUndefined();
    });
});

describe("the locale cookie", () => {
    it("is read as the web app writes it", () => {
        expect(emailLocaleFromCookie("locale=de")).toBe("de");
        expect(emailLocaleFromCookie("neore.session_token=abc; locale=pt; theme=dark")).toBe("pt");
        expect(emailLocaleFromCookie("locale=zh")).toBe("zh");
    });

    it.each(["locale=de-AT", "locale=../", "locale=", "xlocale=de", "locale=DE", `locale=${"a".repeat(5000)}`, "", "theme=dark"])(
        "%j names no language",
        (cookie) => {
            expect(emailLocaleFromCookie(cookie)).toBeUndefined();
        },
    );

    it("ignores a missing header", () => {
        expect(emailLocaleFromCookie(null)).toBeUndefined();
        expect(emailLocaleFromCookie(undefined)).toBeUndefined();
    });
});

describe("Accept-Language", () => {
    it.each([
        ["de", "de"],
        ["de-AT,de;q=0.9,en;q=0.8", "de"],
        ["pt-BR,pt;q=0.9", "pt"],
        ["zh-TW,zh;q=0.8,en-US;q=0.5", "zh"],
        ["ru, fr;q=0.7, de;q=0.9", "de"],
        ["en;q=0.5, ja;q=0.8", "ja"],
        ["*, it;q=0.1", "it"],
    ])("%s is %s", (header, expected) => {
        expect(emailLocaleFromAcceptLanguage(header)).toBe(expected);
    });

    it.each(["", "ru", "*", "de;q=0", "de;q=banana", "de;q=1.5", "../", "constructor, __proto__", ","])("%j names none of them", (header) => {
        expect(emailLocaleFromAcceptLanguage(header)).toBeUndefined();
    });

    it("reads a bounded part of a header of any size", () => {
        expect(emailLocaleFromAcceptLanguage(`${"ru,".repeat(1000)}de`)).toBeUndefined();
        expect(emailLocaleFromAcceptLanguage(`${"x".repeat(100_000)},de`)).toBeUndefined();
        expect(emailLocaleFromAcceptLanguage(`de,${"x".repeat(100_000)}`)).toBe("de");
    });
});

describe("the language of a request", () => {
    const headers = (init: Record<string, string>) => new Headers(init);

    it("is the cookie's, then Accept-Language's, then English", () => {
        expect(requestEmailLocale(headers({ "accept-language": "fr", cookie: "locale=de" }))).toBe("de");
        expect(requestEmailLocale(headers({ "accept-language": "fr" }))).toBe("fr");
        expect(requestEmailLocale(headers({ "accept-language": "ru" }))).toBeUndefined();
        expect(requestLocaleOf({ headers: headers({ "accept-language": "ru" }) })).toBe("en");
        expect(requestLocaleOf(undefined)).toBe("en");
        expect(requestLocaleOf(null)).toBe("en");
    });

    it("falls through a cookie that names nothing to the next one", () => {
        expect(requestEmailLocale(headers({ "accept-language": "it", cookie: "locale=../" }))).toBe("it");
        expect(requestEmailLocale(headers({ "accept-language": "it", cookie: `locale=${"x".repeat(9000)}` }))).toBe("it");
    });
});
