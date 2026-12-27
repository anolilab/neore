/**
 * The nine languages a mail can be written in, and how one is chosen from text we do not control.
 *
 * Same list as the web app (`apps/web/src/lib/intl/shared.ts`). `userSettings.language` is the language of the AI's
 * replies and is never read for a mail; the language of the app and of mails is `userSettings.appLanguage`
 * (`./language.ts`).
 */

export const EMAIL_LOCALES = ["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"] as const;

export type EmailLocale = (typeof EMAIL_LOCALES)[number];

export const DEFAULT_EMAIL_LOCALE: EmailLocale = "en";

export const isEmailLocale = (value: unknown): value is EmailLocale => typeof value === "string" && (EMAIL_LOCALES as ReadonlyArray<string>).includes(value);

/** A language tag is at most 35 characters (RFC 5646 section 4.4.1); anything longer is not one. */
const MAX_TAG_LENGTH = 35;
const TAG_SEPARATOR = /[-_]/u;
const PRIMARY_SUBTAG = /^[a-z]{2,3}$/u;

/**
 * The language a BCP 47 tag asks for, or `undefined`: `de-AT` is `de`, `pt-BR` is `pt`, `zh-TW` is `zh`. The tag is untrusted
 * (a header, a stored value), so only its primary subtag is looked at, and only against the nine.
 */
export const emailLocaleOf = (tag: unknown): EmailLocale | undefined => {
    if (typeof tag !== "string" || tag.length === 0 || tag.length > MAX_TAG_LENGTH) {
        return undefined;
    }

    const primary = tag.trim().toLowerCase().split(TAG_SEPARATOR, 1)[0] ?? "";

    return PRIMARY_SUBTAG.test(primary) && isEmailLocale(primary) ? primary : undefined;
};

/** The web app keeps the person's choice in this cookie (`apps/web/src/lib/intl/server.ts`). Only an exact value counts, as there. */
const LOCALE_COOKIE = /(?:^|;\s*)locale=([^;]+)/u;

export const emailLocaleFromCookie = (cookie: string | null | undefined): EmailLocale | undefined => {
    const value = cookie === null || cookie === undefined ? undefined : LOCALE_COOKIE.exec(cookie)?.[1];

    return isEmailLocale(value) ? value : undefined;
};

/** Longest `Accept-Language` read, and most entries looked at: it is a header anyone can send. */
const MAX_ACCEPT_LANGUAGE_LENGTH = 512;
const MAX_ACCEPT_LANGUAGE_ENTRIES = 20;
const QUALITY = /^q=(?<q>0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/iu;

/** The best of the nine in an `Accept-Language` header, by its weights (`de-AT, fr;q=0.8` is `de`). */
export const emailLocaleFromAcceptLanguage = (header: string | null | undefined): EmailLocale | undefined => {
    if (!header) {
        return undefined;
    }

    const entries = header
        .slice(0, MAX_ACCEPT_LANGUAGE_LENGTH)
        .split(",", MAX_ACCEPT_LANGUAGE_ENTRIES)
        .map((part, index) => {
            const [tag = "", ...parameters] = part.split(";");
            const weight = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.toLowerCase().startsWith("q="));
            const quality = weight === undefined ? 1 : Number(QUALITY.exec(weight)?.groups?.["q"] ?? NaN);

            return { index, locale: emailLocaleOf(tag), quality };
        })
        .filter((entry) => entry.locale !== undefined && entry.quality > 0)
        .toSorted((a, b) => b.quality - a.quality || a.index - b.index);

    return entries[0]?.locale;
};

/** The language of a request the person made: their `locale` cookie, else `Accept-Language`, else `undefined`. Both are untrusted. */
export const requestEmailLocale = (headers: Headers | null | undefined): EmailLocale | undefined =>
    emailLocaleFromCookie(headers?.get("cookie")) ?? emailLocaleFromAcceptLanguage(headers?.get("accept-language"));

/** The language of a request that has headers (a `Request`, or a better-auth context), English when it names none of the nine. */
export const requestLocaleOf = (request: { headers: Headers } | null | undefined): EmailLocale => requestEmailLocale(request?.headers) ?? DEFAULT_EMAIL_LOCALE;
