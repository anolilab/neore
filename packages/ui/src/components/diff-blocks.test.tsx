// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DiffBlocks from "./diff-blocks";

const draw = (texts: ReadonlyArray<string>): HTMLElement => {
    const diff = document.createElement("div");

    diff.innerHTML = renderToStaticMarkup(
        <DiffBlocks
            className="block"
            gutter={1.5}
            lines={texts.map((text) => {
                return { text };
            })}
        >
            {texts.map((text, index) => (
                <p key={index}>{text}</p>
            ))}
        </DiffBlocks>,
    );

    return diff;
};

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${String(index)}`);

describe("DiffBlocks", () => {
    it("leaves the rows of an ordinary diff as they are", () => {
        expect([...draw(numbered(500)).children].every((row) => row.tagName === "P")).toBe(true);
    });

    it("keeps every row of a large diff in the page once and in order, each block with its own number of lines", () => {
        const diff = draw(numbered(501));
        const blocks = [...diff.children] as HTMLElement[];

        expect(blocks.map((block) => [block.children.length, block.style.getPropertyValue("--diff-lines")])).toEqual([
            ...Array.from({ length: 5 }, () => [100, "100"]),
            [1, "1"],
        ]);
        expect([...diff.querySelectorAll("p")].map((row) => row.textContent)).toEqual(numbered(501));
    });

    it("makes every block as wide as the longest line, a tab taking its columns", () => {
        const [first, last] = [...draw([...numbered(600), "\tab\tc"]).children].filter((_, index) => index === 0 || index === 6) as HTMLElement[];

        expect(first?.style.getPropertyValue("--diff-width")).toBe("calc(17ch + 1.5rem)");
        expect(last?.style.getPropertyValue("--diff-width")).toBe("calc(17ch + 1.5rem)");
    });
});
