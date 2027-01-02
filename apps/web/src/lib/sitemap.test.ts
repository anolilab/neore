import { readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildSitemap } from "./sitemap";

const pathsOf = (xml: string): string[] => [...xml.matchAll(/<loc>https:\/\/neore\.test([^<]*)<\/loc>/gu)].map((match) => match[1] ?? "");

const INDEX_FILE = /(?:\/|^)index\.tsx$/u;
const PAGE_FILE = /\.tsx$/u;

/** Public pages that are reached by a link someone sent, that take a name, or that only redirect (`gateway` moved to `developers`). */
const NOT_LISTED = new Set(["gateway", "guest"]);

describe("buildSitemap", () => {
    it("lists every public page that has an address of its own", () => {
        const paths = pathsOf(buildSitemap("https://neore.test", { docs: [], models: [] }));
        const pages = readdirSync(join(import.meta.dirname, "../routes/(public)"), { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".tsx") && !entry.name.includes(".test."))
            .map((entry) => join(entry.parentPath, entry.name).split("(public)/", 2)[1] ?? "")
            .filter((file) => !file.includes("$"))
            .map((file) => file.replace(INDEX_FILE, "").replace(PAGE_FILE, ""))
            .filter((page) => !NOT_LISTED.has(page));

        expect(pages.length).toBeGreaterThan(5);

        for (const page of pages) {
            expect(paths).toContain(page && `/${page}`);
        }
    });

    it("adds the documentation and the models", () => {
        const paths = pathsOf(buildSitemap("https://neore.test", { docs: ["/docs", "/docs/memory"], models: ["gpt-5-nano"] }));

        expect(paths).toEqual(expect.arrayContaining(["/docs", "/docs/memory", "/models/gpt-5-nano"]));
        expect(new Set(paths).size).toBe(paths.length);
    });

    it("lists the developers page and not the address it moved from", () => {
        const paths = pathsOf(buildSitemap("https://neore.test", { docs: [], models: [] }));

        expect(paths).toEqual(expect.arrayContaining(["/developers", "/de/developers"]));
        expect(paths.some((path) => path.endsWith("/gateway"))).toBe(false);
    });

    it("lists a translated page in every language, and each names the others", () => {
        const xml = buildSitemap("https://neore.test", { docs: ["/docs/memory"], models: ["gpt-5-nano"] });
        const paths = pathsOf(xml);
        const german = xml.split("<url>").find((entry) => entry.includes("<loc>https://neore.test/de/models/gpt-5-nano</loc>"));

        expect(paths).toEqual(expect.arrayContaining(["/de", "/ja/models", "/fr/use-cases/memory"]));
        expect(german).toContain('<xhtml:link rel="alternate" hreflang="en" href="https://neore.test/models/gpt-5-nano"/>');
        expect(german).toContain('<xhtml:link rel="alternate" hreflang="de" href="https://neore.test/de/models/gpt-5-nano"/>');
    });

    it("lists a legal page in German and English only, and names no other language", () => {
        const xml = buildSitemap("https://neore.test", { docs: [], models: [] });

        expect(pathsOf(xml).filter((path) => path.endsWith("/agb"))).toEqual(["/de/agb", "/agb"]);
        expect(xml).not.toContain("https://neore.test/fr/agb");
    });

    it("lists what is written in one language once", () => {
        const paths = pathsOf(buildSitemap("https://neore.test", { docs: ["/docs/memory"], models: [] }));

        expect(paths.filter((path) => path.endsWith("/docs/memory"))).toEqual(["/docs/memory"]);
    });
});
