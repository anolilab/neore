/**
 * Every template in every one of the nine languages: it renders, nothing of the English is left in it, no text is empty, nothing
 * a person wrote is read as HTML, and the plain-text part is as good as the HTML.
 */
import { renderEmail } from "@lunora/mail";
import { createElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { EmailLocale } from "../locale";
import { EMAIL_LOCALES } from "../locale";
import { FRAME_COPY } from "./components/frame-copy";
import { CASES } from "./email-cases";
import { formatDate, formatDays } from "./components/copy";
import OrganizationInvite from "./organization-invite";
import TaskOutcome from "./task-outcome";
import DomainProofMissing from "./domain-proof-missing";

const OTHERS = EMAIL_LOCALES.filter((locale) => locale !== "en");

/** Words that are the same in English in a language that has its own word for the rest: names, loan words and the like. */
const SAME_IN_ENGLISH = new Set(["Admin", "admin", "Name", "Neore", "OK", "Privacy", "Team"]);

/** Every string in a dictionary entry, with the path to it. */
const strings = (value: unknown, path = ""): [string, string][] => {
    if (typeof value === "string") {
        return [[path, value]];
    }

    if (Array.isArray(value)) {
        return value.flatMap((item, index) => strings(item, `${path}[${index}]`));
    }

    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => strings(item, path === "" ? key : `${path}.${key}`));
};

const LEFT_OVER_PLACEHOLDER = /\{\w+\}/u;
const EMPTY_ELEMENT = /<(?:p|li|a|strong)[^>]*><\/(?:p|li|a|strong)>/u;
const ADDRESS_RUN_INTO_TEXT = /https?:\/\/[\u{21}-\u{7E}]+[^\p{ASCII}\s]/u;
const PLACEHOLDER = /\{\w+\}/gu;

const render = async (name: string, locale: EmailLocale, props: Record<string, unknown> = {}) => {
    const { Component, props: defaults } = CASES.find((item) => item.name === name)!;

    return await renderEmail(createElement(Component, { ...defaults, ...props, locale }));
};

beforeAll(() => {
    vi.stubEnv("SITE_URL", "https://neore.test");
    vi.stubEnv("DPO_EMAIL", "dpo@neore.test");
});

afterAll(() => {
    vi.unstubAllEnvs();
});

describe.each(CASES)("$name", ({ copy, name, subject }) => {
    const english = strings((copy as Record<string, unknown>)["en"]);

    it("has every key in every language, and none of them empty", () => {
        for (const locale of EMAIL_LOCALES) {
            const words = strings((copy as Record<string, unknown>)[locale]);

            expect(
                words.map(([path]) => path),
                locale,
            ).toEqual(english.map(([path]) => path));

            for (const [path, text] of words) {
                expect(text.trim(), `${locale} ${path}`).not.toBe("");
                expect(text, `${locale} ${path}`).toBe(text.trim());
                // The same placeholders as the English text: a `{name}` left out or misspelt would show as a gap or as braces.
                const placeholders = (value: string) => [...(value.match(PLACEHOLDER) ?? [])].toSorted((a, b) => a.localeCompare(b));
                const base = english.find(([key]) => key === path)![1];

                expect(placeholders(text), `${locale} ${path}`).toEqual(placeholders(base));
            }
        }
    });

    it.each(OTHERS)("%s has no English text left over", (locale) => {
        const words = strings((copy as Record<string, unknown>)[locale]);

        for (const [path, text] of words) {
            const base = english.find(([key]) => key === path)![1];

            if (text === base) {
                expect(SAME_IN_ENGLISH.has(text), `${locale} ${path} is still "${text}"`).toBe(true);
            }
        }
    });

    it.each(OTHERS)("%s renders without any English sentence of the template, and with a subject of its own", async (locale) => {
        const { html, text } = await render(name, locale);
        const fragments = english.flatMap(([, value]) => value.split(PLACEHOLDER)).filter((fragment) => fragment.trim().length >= 12);

        for (const fragment of fragments) {
            expect(text, fragment).not.toContain(fragment.trim());
        }

        expect(html).toContain(`lang="${locale}"`);
        expect(subject(locale)).not.toBe(subject("en"));
        expect(subject(locale).trim()).not.toBe("");
        expect(subject(locale)).not.toMatch(PLACEHOLDER);
    });

    it.each(EMAIL_LOCALES)("%s leaves no empty text, no gap and no braces in the mail", async (locale) => {
        const { html, text } = await render(name, locale);

        expect(text).not.toMatch(PLACEHOLDER);
        expect(html).not.toMatch(LEFT_OVER_PLACEHOLDER);
        expect(html).not.toContain("undefined");
        expect(html).not.toContain("[object Object]");
        expect(text.trim()).not.toBe("");
        // A paragraph, a button or a list item with nothing in it.
        expect(html).not.toMatch(EMPTY_ELEMENT);
        expect(subject(locale)).not.toContain("undefined");
    });

    it.each(EMAIL_LOCALES)("%s has a plain-text part that tells the same as the page", async (locale) => {
        const { text } = await render(name, locale);
        const frame = FRAME_COPY[locale];

        expect(text.startsWith("Neore")).toBe(true);
        expect(text).toContain(frame.privacy);
        expect(text).toContain("https://neore.test/datenschutz");
        // The paragraphs keep the line breaks between them, so the text can be read without the page.
        expect(text.split("\n\n").length).toBeGreaterThanOrEqual(4);
        expect(text).not.toContain("\u{FFFD}");
        // An address is set off by a space from the Japanese or Chinese text after it, or it would read as part of the address.
        expect(text).not.toMatch(ADDRESS_RUN_INTO_TEXT);
    });
});

describe("what people wrote is text", () => {
    const SCRIPT = '<script>alert("x")</script>';

    it.each(EMAIL_LOCALES)("%s: an organization name and a name are escaped in the invitation", async (locale) => {
        const { html, text } = await renderEmail(
            createElement(OrganizationInvite, {
                acceptUrl: "https://ex.test/i",
                expiresInDays: 7,
                inviterEmail: "d@ex.test",
                inviterName: SCRIPT,
                locale,
                organizationName: SCRIPT,
                role: "admin",
                to: "u@ex.test",
            }),
        );

        expect(html).not.toContain("<script>");
        expect(html).toContain("&lt;script&gt;");
        expect(text).toContain(SCRIPT);
    });

    it.each(EMAIL_LOCALES)("%s: a task title is escaped and kept as it was written", async (locale) => {
        const title = `<script>alert(1)</script> Größe Straße ${"ß".repeat(3)}`;
        const { html, text } = await renderEmail(createElement(TaskOutcome, { locale, title, url: "https://ex.test/t" }));

        expect(html).not.toContain("<script>");
        expect(html).toContain("&lt;script&gt;");
        // The plain-text part does not turn it into capitals ("GRÖSSE STRASSE").
        expect(text).toContain("<script>alert(1)</script> Größe Straße ßßß");
    });

    it.each(EMAIL_LOCALES)("%s: a domain name is escaped", async (locale) => {
        const { html } = await renderEmail(
            createElement(DomainProofMissing, { domain: "<b>x</b>.test", isLapsed: false, lapsesAt: Date.UTC(2026, 11, 31), locale }),
        );

        expect(html).not.toContain("<b>x</b>");
        expect(html).toContain("&lt;b&gt;x&lt;/b&gt;.test");
    });

    it("never reads a placeholder out of what a person wrote", async () => {
        const { text } = await renderEmail(
            createElement(OrganizationInvite, {
                acceptUrl: "https://ex.test/i",
                expiresInDays: 7,
                inviterEmail: "d@ex.test",
                inviterName: "{organization}",
                locale: "en",
                organizationName: "{inviter}",
                role: "member",
                to: "u@ex.test",
            }),
        );

        expect(text).toContain("{organization} (d@ex.test) has invited you to join the organization {inviter}.");
    });

    it("words a locked chat in the reader's language, and a person's own title as they wrote it", async () => {
        const locked = await renderEmail(createElement(TaskOutcome, { locale: "de", title: null, url: "https://ex.test/t" }));
        const own = await renderEmail(createElement(TaskOutcome, { locale: "de", title: "Locked chat", url: "https://ex.test/t" }));

        expect(locked.text).toContain("Gesperrter Chat");
        expect(own.text).toContain("Locked chat");
    });
});

describe("invitation wording", () => {
    const invite = async (locale: EmailLocale, role?: string) => {
        const { text } = await renderEmail(
            createElement(OrganizationInvite, {
                acceptUrl: "https://ex.test/i",
                expiresInDays: 7,
                inviterEmail: "d@ex.test",
                inviterName: "Dana",
                locale,
                organizationName: "Acme",
                ...(role !== undefined && { role }),
                to: "u@ex.test",
            }),
        );

        return text;
    };

    it("names the role in the reader's language, a role we have no word for as it was written, and says nothing of a member", async () => {
        expect(await invite("de", "admin")).toContain("als Administrator");
        expect(await invite("de", "owner")).toContain("als Inhaber");
        expect(await invite("ja", "admin")).toContain("管理者として");
        expect(await invite("zh", "owner")).toContain("以所有者身份");
        expect(await invite("fr", "auditor")).toContain("avec le rôle auditor");
        expect(await invite("fr", "member")).not.toContain("avec le rôle");
        expect(await invite("en")).not.toContain(" as ");
    });

    it("writes the number of days in the plural of the language", () => {
        expect(formatDays("pl", 1)).toBe("1 dzień");
        expect(formatDays("pl", 2)).toBe("2 dni");
        expect(formatDays("pl", 7)).toBe("7 dni");
        expect(formatDays("de", 7)).toBe("7 Tage");
        expect(formatDays("de", 1)).toBe("1 Tag");
        expect(formatDays("zh", 7)).toBe("7 天");
        expect(formatDays("ja", 7)).toBe("7日");
        expect(formatDays("fr", 7).replaceAll(/\s/gu, " ")).toBe("7 jours");
    });

    it("writes dates in the language, with the year, on the day they fall in UTC", () => {
        const day = Date.UTC(2026, 11, 31, 23, 59);

        expect(formatDate("en", day)).toBe("December 31, 2026");
        expect(formatDate("de", day)).toBe("31. Dezember 2026");
        // The first of a month is an ordinal in French and Italian, and only the first.
        expect(formatDate("fr", Date.UTC(2027, 0, 1))).toBe("1er janvier 2027");
        expect(formatDate("it", Date.UTC(2027, 0, 1))).toBe("1º gennaio 2027");
        expect(formatDate("fr", Date.UTC(2027, 0, 11))).toBe("11 janvier 2027");
        expect(formatDate("de", Date.UTC(2027, 0, 1))).toBe("1. Januar 2027");
        expect(formatDate("es", day)).toBe("31 de diciembre de 2026");
        expect(formatDate("fr", day)).toBe("31 décembre 2026");
        expect(formatDate("it", day)).toBe("31 dicembre 2026");
        expect(formatDate("ja", day)).toBe("2026年12月31日");
        expect(formatDate("pl", day)).toBe("31 grudnia 2026");
        expect(formatDate("pt", day)).toBe("31 de dezembro de 2026");
        expect(formatDate("zh", day)).toBe("2026年12月31日");
    });
});
