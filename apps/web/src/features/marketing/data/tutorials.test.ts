import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

// The unit-test transform does not compile Lingui macros.
vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => ({ id: strings.join(""), message: strings.join("") }) };
});

const { TUTORIAL_GROUPS } = await import("./tutorials");

const docPath = (doc: string): string => path.resolve(import.meta.dirname, `../../../../../../docs/${doc}.mdx`);

/** The ids the documentation gives its headings: lower case, punctuation out, a dash for each space. */
const headingIds = (doc: string): string[] =>
    [...readFileSync(docPath(doc), "utf8").matchAll(/^#{2,4} (.+)$/gm)].map(([, heading = ""]) =>
        heading
            .toLowerCase()
            .replaceAll(/[^\w\s-]/g, "")
            .replaceAll(" ", "-"),
    );

describe("tutorial links", () => {
    it.each(TUTORIAL_GROUPS.flatMap(({ tutorials }) => tutorials).map(({ doc, hash }) => [doc, hash] as const))("open docs/%s at %s", (doc, hash) => {
        expect(existsSync(docPath(doc))).toBe(true);

        if (hash !== undefined) {
            expect(headingIds(doc)).toContain(hash);
        }
    });
});
