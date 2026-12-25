import { readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildSitemap } from "./sitemap";

const pathsOf = (xml: string): string[] => [...xml.matchAll(/<loc>https:\/\/neore\.test([^<]*)<\/loc>/gu)].map((match) => match[1] ?? "");

const INDEX_FILE = /(?:\/|^)index\.tsx$/u;
const PAGE_FILE = /\.tsx$/u;

/** Public pages that are reached by a link someone sent, or that take a name. */
const NOT_LISTED = new Set(["guest"]);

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
            expect(paths).toContain(`/${page}`);
        }
    });

    it("adds the documentation and the models", () => {
        const paths = pathsOf(buildSitemap("https://neore.test", { docs: ["/docs", "/docs/memory"], models: ["gpt-5-nano"] }));

        expect(paths).toEqual(expect.arrayContaining(["/docs", "/docs/memory", "/models/gpt-5-nano"]));
        expect(new Set(paths).size).toBe(paths.length);
    });
});
