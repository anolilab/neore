import { afterEach, describe, expect, it } from "vitest";

import { bareLetter, isNextKey } from "./queue-keys";

const pressOn = (element: Element, init: KeyboardEventInit = {}): boolean => {
    let result = false;

    element.addEventListener("keydown", (event) => {
        result = isNextKey(event as KeyboardEvent);
    });
    element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "n", ...init }));

    return result;
};

const add = (html: string): Element => {
    document.body.innerHTML = html;

    return document.body.firstElementChild as Element;
};

afterEach(() => {
    document.body.replaceChildren();
});

describe("isNextKey", () => {
    it("takes a bare N on the page", () => {
        expect(pressOn(add("<button>x</button>"))).toBe(true);
        expect(pressOn(add("<button>x</button>"), { key: "N" })).toBe(true);
    });

    it("leaves N typed in a comment, and with a modifier or held down", () => {
        expect(pressOn(add("<textarea></textarea>"))).toBe(false);
        expect(pressOn(add("<div contenteditable='true'></div>"))).toBe(false);
        expect(pressOn(add("<button>x</button>"), { metaKey: true })).toBe(false);
        expect(pressOn(add("<button>x</button>"), { shiftKey: true })).toBe(false);
        expect(pressOn(add("<button>x</button>"), { repeat: true })).toBe(false);
    });

    it("leaves N inside a diff, where it is the next file", () => {
        const file = add("<div data-review-file><button>line</button></div>");

        expect(pressOn(file.querySelector("button") as Element)).toBe(false);
    });

    it("leaves N in a menu or a dialog", () => {
        expect(pressOn(add("<div role='menu'><button>a</button></div>").firstElementChild as Element)).toBe(false);
    });
});

describe("bareLetter", () => {
    const letterOn = (element: Element, key: string, init: KeyboardEventInit = {}): string | null => {
        let result: string | null = null;

        element.addEventListener("keydown", (event) => {
            result = bareLetter(event as KeyboardEvent);
        });
        element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key, ...init }));

        return result;
    };

    it("gives the letter in lower case", () => {
        expect(letterOn(add("<button>x</button>"), "F")).toBe("f");
        expect(letterOn(add("<button>x</button>"), "d")).toBe("d");
    });

    it("gives nothing while typing, with a modifier, in a menu, a dialog or a diff", () => {
        expect(letterOn(add("<input>"), "d")).toBeNull();
        expect(letterOn(add("<textarea></textarea>"), "r")).toBeNull();
        expect(letterOn(add("<button>x</button>"), "f", { ctrlKey: true })).toBeNull();
        expect(letterOn(add("<div role='dialog'><button>a</button></div>").firstElementChild as Element, "d")).toBeNull();
        expect(letterOn(add("<div role='menu'><button>a</button></div>").firstElementChild as Element, "d")).toBeNull();
        expect(letterOn(add("<div data-review-file><button>line</button></div>").firstElementChild as Element, "j")).toBeNull();
    });
});
