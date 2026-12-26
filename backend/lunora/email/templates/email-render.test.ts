/**
 * Pins the rendered HTML of every email template, byte for byte, in English and in one other language each.
 *
 * The primitives in `components/primitives/` are a hand port of the deprecated
 * `@react-email/*` packages (see that module's header). A port is only safe if
 * the output does not move, and email HTML fails in ways that are invisible
 * outside a real client — attribute order, CSS property order and the Outlook
 * `mso-*` conditionals all matter. The first fixtures were captured from the original
 * packages, which proved the swap; they pin the templates since.
 *
 * A deliberate template change means re-capturing the fixtures in the same commit:
 * `UPDATE_EMAIL_FIXTURES=1 pnpm vitest run lunora/email/templates`.
 * `<name>.html` is English, `<name>.<language>.html` the other one.
 *
 * Rendered through `@lunora/mail`'s `renderEmail`, which is what production
 * sends (`../mailer.ts`), so a render change upstream fails here too.
 */
import { renderEmail } from "@lunora/mail";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { EmailLocale } from "../locale";
import { CASES } from "./email-cases";

const fixturePath = (name: string, locale: EmailLocale): string =>
    join(import.meta.dirname, "__fixtures__", locale === "en" ? `${name}.html` : `${name}.${locale}.html`);

const LANGUAGES = CASES.flatMap(
    ({ name, other }) =>
        [
            [name, "en"],
            [name, other],
        ] as const,
);

const caseOf = (name: string) => CASES.find((item) => item.name === name)!;

const render = async (name: string, locale: EmailLocale) => {
    const { Component, props } = caseOf(name);

    return await renderEmail(createElement(Component, { ...props, locale }));
};

const ESCAPED_IN_STYLE = /<style[^>]*>[^<]*&(?:amp|quot|#x27);/u;
const LOGO = /<img alt="" height="20" src="https:\/\/neore\.test\/images\/email-mark\.png" style="[^"]*" width="34"\/>/u;

describe("email templates", () => {
    beforeAll(() => {
        vi.stubEnv("SITE_URL", "https://neore.test");
        vi.stubEnv("DPO_EMAIL", "dpo@neore.test");
    });

    afterAll(() => {
        vi.unstubAllEnvs();
    });

    it.each(LANGUAGES)("%s in %s renders byte-identically to its fixture", async (name, locale) => {
        const { html } = await render(name, locale);

        if (process.env["UPDATE_EMAIL_FIXTURES"]) {
            writeFileSync(fixturePath(name, locale), html);
        }

        expect(html).toBe(readFileSync(fixturePath(name, locale), "utf8"));
    });

    it("has a fixture for every template in English and in one other language", () => {
        expect(new Set(CASES.map(({ other }) => other)).size).toBe(8);
        expect(new Set(CASES.map(({ name }) => name)).size).toBe(CASES.length);
    });

    it.each(LANGUAGES)("%s in %s is signed by Neore and leads only to pages we have", async (name, locale) => {
        const { html } = await render(name, locale);
        const ours = [...html.matchAll(/href="https:\/\/neore\.test([^"]*)"/gu)].map((match) => match[1]);

        expect(html).toContain("Neore");
        expect(html).not.toContain("Better Auth");
        // The legal pages exist in German only: their address has no language in it, in any language.
        expect(ours).toEqual(["/datenschutz", "/impressum"]);
    });

    it.each(LANGUAGES)("%s in %s says its language, and shows the mark from our own address", async (name, locale) => {
        const { html } = await render(name, locale);

        expect(html).toContain(`<html dir="ltr" lang="${locale}">`);
        // A picture served from the site, with an empty `alt` beside the visible word, and a fixed size so a blocked picture leaves the band as it was.
        expect(html).toMatch(LOGO);
        expect(html.match(/<img /gu)).toHaveLength(1);
        // No other remote content: every address in the mail is the site's or the one the template was given.
        const remote = html.match(/(?:src|href)="https?:\/\/[^"]+"/gu) ?? [];

        expect(remote.filter((attribute) => !attribute.includes("neore.test") && !attribute.includes("ex.test"))).toEqual([]);
    });

    it.each(LANGUAGES)("%s in %s carries the dark version", async (name, locale) => {
        const { html } = await render(name, locale);

        expect(html).toContain('<meta content="light dark" name="color-scheme"/>');
        expect(html).toContain('<meta content="light dark" name="supported-color-schemes"/>');
        expect(html).toContain("@media (prefers-color-scheme:dark){");
        expect(html).toContain("[data-ogsc]");
        expect(html).toContain("[data-ogsb]");
        // The style text is raw, not entity-escaped.
        expect(html).not.toContain("&gt;");
        expect(html).not.toMatch(ESCAPED_IN_STYLE);
    });
});
