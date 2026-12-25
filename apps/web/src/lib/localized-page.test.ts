import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { locales } from "@/lib/intl/shared";

import { localizedPage } from "./localized-page";

vi.mock("@/lib/env", () => {
    return { default: { VITE_SITE_URL: "https://neore.test/" } };
});

describe("localizedPage", () => {
    it.each([
        ["/models", "en", "https://neore.test/models"],
        ["/models", "de", "https://neore.test/de/models"],
        ["/", "en", "https://neore.test"],
        ["/", "ja", "https://neore.test/ja"],
    ])("names %s in %s as a page of its own", (path, locale, address) => {
        const { links, url } = localizedPage(path, locale);

        expect(url).toBe(address);
        expect(links.filter(({ rel }) => rel === "canonical")).toEqual([{ href: address, rel: "canonical" }]);
    });

    it("names the same languages on every one of them, itself included", () => {
        const alternates = (locale: string) => localizedPage("/models", locale).links.filter(({ rel }) => rel === "alternate");

        expect(alternates("de")).toHaveLength(Object.keys(locales).length + 1);
        expect(alternates("de")).toContainEqual({ href: "https://neore.test/de/models", hrefLang: "de", rel: "alternate" });
        expect(alternates("de")).toContainEqual({ href: "https://neore.test/models", hrefLang: "x-default", rel: "alternate" });
        expect(alternates("en")).toEqual(alternates("de"));
    });

    it("is used by every public page, but the two that are in German only", () => {
        const pages = readdirSync(join(import.meta.dirname, "../routes/(public)"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
        const ownCanonical = pages.filter((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8").includes('rel: "canonical"'));

        expect(new Set(ownCanonical.map(({ name }) => name))).toEqual(new Set(["datenschutz.tsx", "impressum.tsx"]));
    });
});
