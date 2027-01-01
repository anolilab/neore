/**
 * An author `display` beats the browser's own rule for `hidden`, so an element the window hides and a rule gives a `display` stays on screen: the
 * password field stood on every approval that way.
 */
import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (name: string): string => readFileSync(new URL(name, import.meta.url), "utf8");

const DISPLAY = /\bdisplay: ([\w-]+);/u;
const PSEUDO = /::?[\w-]+/gu;
const PARTS = /\[hidden\]|[#.]?[\w-]+/gu;
const TYPE = /^[a-z]/u;
const TAG = /^[a-z][\w-]*/u;
const ID = /\bid="([^"]+)"/u;
const CLASSES = /\bclass="([^"]+)"/u;
const HIDDEN_ATTRIBUTE = /\bhidden$/u;
const HIDDEN_IN_CODE = /setHidden\("([\w-]+)"|\$\("([\w-]+)"\)\.hidden =/gu;

const css = read("device.css")
    .split("/*")
    .map((part, index) => (index === 0 ? part : part.slice(part.indexOf("*/") + 2)))
    .join("");

interface Rule {
    body: string;
    /** What the rule stands in: nothing, or an `@media`. */
    parents: string[];
    selector: string;
}

const readRules = (text: string): { open: string[]; rules: Rule[] } => {
    const open: string[] = [];
    const rules: Rule[] = [];
    let words = "";

    for (const character of text) {
        if (character === "{") {
            open.push(words.trim());
            words = "";
        } else if (character === "}") {
            const selector = open.pop() ?? "";

            rules.push({ body: words, parents: [...open], selector });
            words = "";
        } else {
            words += character;
        }
    }

    return { open, rules };
};

const { open, rules } = readRules(css);

const weightOf = (parts: string[]): number => {
    const ids = parts.filter((part) => part.startsWith("#")).length;
    const types = parts.filter((part) => TYPE.test(part)).length;

    return ids * 10_000 + (parts.length - ids - types) * 100 + types;
};

/** Every selector that sets a `display`, matched by its last part alone: what stands before it only narrows it, so leaving it out errs towards a failure. */
const displays = rules.flatMap(({ body, selector }, order) => {
    const display = DISPLAY.exec(body)?.[1];

    return display === undefined
        ? []
        : selector.split(",").map((one) => {
            const plain = one.trim().replaceAll(PSEUDO, "");

            return { display, last: plain.split(" ").at(-1)?.match(PARTS) ?? [], order, weight: weightOf(plain.match(PARTS) ?? []) };
        });
});

const hiddenInCode = new Set<string | undefined>();

const code = readdirSync(new URL(".", import.meta.url)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));

for (const name of code) {
    for (const match of read(name).matchAll(HIDDEN_IN_CODE)) {
        hiddenInCode.add(match[1] ?? match[2]);
    }
}

/** Each element the page or its code hides, as the parts a selector can name it by. */
const hideable = read("device.html")
    .split("<")
    .flatMap((piece) => {
        const [element = ""] = piece.split(">", 1);
        const tag = TAG.exec(element)?.[0];
        const id = ID.exec(element)?.[1];
        const classes = CLASSES.exec(element)?.[1]?.split(" ") ?? [];

        return tag !== undefined && (HIDDEN_ATTRIBUTE.test(element) || hiddenInCode.has(id))
            ? [{ name: id ?? tag, parts: new Set([`#${id ?? ""}`, tag, ...classes.map((name) => `.${name}`), "[hidden]"]) }]
            : [];
    });

describe("the style sheet of the device window", () => {
    it("closes every rule before the next one: a rule inside another applies only there", () => {
        expect(open).toEqual([]);
        expect(rules.filter(({ parents }) => parents.some((parent) => !parent.startsWith("@media")))).toEqual([]);
    });

    it("sets a display by a tag, an id, a class or `[hidden]`, which is all the check below reads", () => {
        expect(rules.filter(({ body, selector }) => DISPLAY.test(body) && selector.replaceAll("[hidden]", "").includes("["))).toEqual([]);
    });

    it("knows the elements the window hides, by the attribute and by the code", () => {
        expect(hideable.map(({ name }) => name)).toEqual(expect.arrayContaining(["prompt-secret-box", "once", "acp-cleanup-dev", "open-terminal"]));
    });

    it.each(hideable)("keeps $name hidden while it is", ({ parts }) => {
        const [winner] = displays.filter(({ last }) => last.every((part) => parts.has(part))).toSorted((a, b) => b.weight - a.weight || b.order - a.order);

        expect(winner?.display ?? "none").toBe("none");
    });
});
