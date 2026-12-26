/**
 * What a template needs to be written in nine languages.
 *
 * A template keeps its words in one `Dictionary`: `Record<EmailLocale, Words>`, so a language or a key that is missing is a type error.
 * Names, titles and addresses that people wrote go in through `fill` as nodes React escapes, never into the text of a dictionary
 * and never as HTML.
 */
import type { ReactNode } from "react";
import { Fragment } from "react";

import type { EmailLocale } from "../../locale";

export type Dictionary<Words> = Record<EmailLocale, Words>;

const PLACEHOLDER = /\{(\w+)\}/gu;

/** `template` with each `{name}` replaced by `values.name`. A placeholder with no value stays as written, so a typo shows in the mail and in the tests. */
export const fill = (template: string, values: Readonly<Record<string, ReactNode>>): ReactNode[] => {
    const parts: ReactNode[] = [];
    let last = 0;

    for (const match of template.matchAll(PLACEHOLDER)) {
        const name = match[1] as string;

        if (match.index > last) {
            parts.push(template.slice(last, match.index));
        }

        parts.push(<Fragment key={`${name}-${match.index}`}>{Object.hasOwn(values, name) ? values[name] : match[0]}</Fragment>);
        last = match.index + match[0].length;
    }

    if (last < template.length) {
        parts.push(template.slice(last));
    }

    return parts;
};

/** The same, as plain text, for a subject. */
export const fillText = (template: string, values: Readonly<Record<string, string>>): string =>
    template.replaceAll(PLACEHOLDER, (placeholder, name: string) => (Object.hasOwn(values, name) ? (values[name] as string) : placeholder));

const FIRST_DAY = /^1\s/u;
const NUMBER_AND_SPACE = /(\p{N})\s*/u;

/** The first of a month is an ordinal in French and Italian, which the locale data does not know. */
const FIRST_OF_MONTH: Partial<Record<EmailLocale, string>> = { fr: "1er ", it: "1º " };

/** A date as the reader writes it, with the year ("December 31, 2026", "31. Dezember 2026", "2026年12月31日"). UTC, so one instant reads as one day on every machine. */
export const formatDate = (locale: EmailLocale, time: Date | number): string =>
    new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(time).replace(FIRST_DAY, (day) => FIRST_OF_MONTH[locale] ?? day);

/**
 * A number of days with the plural form of the language ("7 Tage", "7 dni", "7 天"). Japanese runs the number into the unit ("7日") and Chinese sets a space between them; the
 * locale data has both the other way round.
 */
export const formatDays = (locale: EmailLocale, days: number): string => {
    const text = new Intl.NumberFormat(locale, { style: "unit", unit: "day", unitDisplay: "long" }).format(days);

    if (locale === "ja") {
        return text.replace(NUMBER_AND_SPACE, "$1");
    }

    return locale === "zh" ? text.replace(NUMBER_AND_SPACE, "$1 ") : text;
};
