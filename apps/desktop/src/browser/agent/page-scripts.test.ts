// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { DESCRIBE, HAS_DOTS } from "./page-scripts";

interface Described {
    facts: { isNamedFromOutside: boolean; isPrivate: boolean };
}

// eslint-disable-next-line sonarjs/code-eval -- the page is handed this fixed text of ours, so the test runs the text
const describeElement = new Function(`return (${DESCRIBE})`)() as (this: Element, x: number, y: number) => Described;
const factsOf = (element: Element): Described["facts"] => describeElement.call(element, 0, 0).facts;

const page = (html: string): void => {
    document.body.innerHTML = html;
};
const at = (selector: string): Element => document.querySelector(selector) as Element;

/** A host whose shadow root has a button around a slot. */
const slotButton = (light: string, fallback = ""): Element => {
    page(`<div id="host">${light}</div>`);

    const shadow = at("#host").attachShadow({ mode: "open" });

    shadow.innerHTML = `<button>Send <slot>${fallback}</slot></button>`;

    return shadow.querySelector("button") as Element;
};

describe("the name of a place that was pointed at", () => {
    it("is the element's own when nothing else is put into it", () => {
        page(`<button>Place order</button>`);
        expect(factsOf(at("button")).isNamedFromOutside).toBe(false);

        expect(factsOf(slotButton(`<b>now</b>`)).isNamedFromOutside).toBe(false);
    });

    it("is put together from elsewhere when a field, or what holds one, is slotted into it", () => {
        expect(factsOf(slotButton(`<input value="4111 1111">`)).isNamedFromOutside).toBe(true);
        expect(factsOf(slotButton(`<span><textarea>secret</textarea></span>`)).isNamedFromOutside).toBe(true);
        // jsdom has no `isContentEditable`: an editable part is found by its attribute, inside what is slotted.
        expect(factsOf(slotButton(`<span><i contenteditable="true">secret</i></span>`)).isNamedFromOutside).toBe(true);
    });

    it("is put together from elsewhere by aria-labelledby, aria-owns or a label that holds a field", () => {
        page(`<button aria-labelledby="other">x</button><span id="other">secret</span>`);
        expect(factsOf(at("button")).isNamedFromOutside).toBe(true);

        page(`<div role="group" aria-owns="field">x</div><input id="field" value="secret">`);
        expect(factsOf(at("div")).isNamedFromOutside).toBe(true);

        page(`<label for="send">PIN <input value="1234"></label><button id="send">x</button>`);
        expect(factsOf(at("button")).isNamedFromOutside).toBe(true);
    });
});

describe("what counts as a field", () => {
    it("is the list the pictures are covered by", () => {
        expect(DESCRIBE).toContain('node.matches("input:not([type=button], [type=hidden], [type=image], [type=reset], [type=submit]), select, textarea")');
    });

    it("holds the dots test once for both scripts", () => {
        const test = 'const isDotted = (node) => !["", "none"].includes(getComputedStyle(node).getPropertyValue("-webkit-text-security"));';

        expect(DESCRIBE).toContain(test);
        expect(HAS_DOTS).toContain(test);
    });
});
