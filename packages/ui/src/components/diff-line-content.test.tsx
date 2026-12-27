// @vitest-environment jsdom
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import DiffLineContent from "./diff-line-content";

const TEXT = "+const total = round(sum);";
const TOKENS = [{ style: { color: "red" }, value: "const" }, { value: " total = " }, { style: { color: "blue" }, value: "round" }, { value: "(sum);" }];

const render = (element: ReactElement): { container: HTMLElement } => {
    const container = document.createElement("div");

    container.innerHTML = renderToStaticMarkup(element);

    return { container };
};

const marksOf = (container: HTMLElement): (string | null)[] => [...container.querySelectorAll(".diff-word")].map((mark) => mark.textContent);

describe("DiffLineContent", () => {
    it.each([
        ["with colours", TOKENS],
        ["without colours", undefined],
    ])("marks the changed words %s, and keeps the line's text to the letter", (_name, tokens) => {
        // The first mark begins in one token and ends in the next.
        const { container } = render(
            <DiffLineContent
                changed={[
                    { end: 9, start: 3 },
                    { end: 20, start: 15 },
                ]}
                text={TEXT}
                tokens={tokens}
            />,
        );

        expect(container.textContent).toBe(TEXT);
        expect(marksOf(container)).toEqual([TEXT.slice(3, 9), "round"]);
    });

    it("keeps a word's colour inside its mark", () => {
        const { container } = render(<DiffLineContent changed={[{ end: 20, start: 15 }]} text={TEXT} tokens={TOKENS} />);

        expect(container.querySelector<HTMLElement>(":scope .diff-word span")?.style.color).toBe("blue");
    });

    it("draws a line as before when nothing in it is marked", () => {
        expect(renderToStaticMarkup(<DiffLineContent text={TEXT} tokens={undefined} />)).toBe(TEXT);
    });
});
