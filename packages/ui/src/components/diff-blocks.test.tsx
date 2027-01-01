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

describe("DiffBlocks with rows put in between", () => {
    type Kind = "file" | "gap" | "patch";

    /** 600 lines of a diff, with `put` before its line 250. */
    const drawWith = (put: Kind[], total = 600): HTMLElement => {
        const diff = document.createElement("div");
        const own = numbered(total);
        const kinds: Kind[] = [...own.slice(0, 250).map(() => "patch" as const), ...put, ...own.slice(250).map(() => "patch" as const)];
        const texts = [...own.slice(0, 250), ...put.map((kind, index) => `${kind} ${String(index)}`), ...own.slice(250)];

        diff.innerHTML = renderToStaticMarkup(
            <DiffBlocks
                className="block"
                gutter={1.5}
                lines={own.map((text) => {
                    return { text };
                })}
                rowKinds={kinds}
                total={total}
            >
                {texts.map((text) => (
                    <p key={text}>{text}</p>
                ))}
            </DiffBlocks>,
        );

        return diff;
    };
    const ownLines = (block: Element): string[] =>
        [...block.querySelectorAll("p")].map((row) => row.textContent ?? "").filter((text) => text.startsWith("line "));

    it("moves no line of the diff to another block, however many come in", () => {
        const before = [...drawWith([]).children].map((block) => ownLines(block));

        for (const count of [1, 60, 5000]) {
            const blocks = [...drawWith(["gap", ...Array.from({ length: count }, () => "file" as const)]).children];

            expect(blocks.map((block) => ownLines(block))).toEqual(before);
        }
    });

    it("cuts thousands of put-in lines into blocks of their own, and leaves the row between them alone", () => {
        const put: Kind[] = [...Array.from({ length: 250 }, () => "file" as const), "gap", "file"];
        const block = [...drawWith(put).children].find((row) => ownLines(row).includes("line 250")) as HTMLElement;

        expect([...block.querySelectorAll(".diff-block")].map((run) => run.children.length)).toEqual([100, 100, 50]);
        expect([...block.children].filter((row) => row.tagName === "P").map((row) => row.textContent)).toContain("gap 250");
        expect(block.style.getPropertyValue("--diff-lines")).toBe("352");
    });

    it("cuts them in a small diff too, whose own lines stay as they are", () => {
        const diff = drawWith(
            Array.from({ length: 1000 }, () => "file" as const),
            300,
        );

        expect(diff.querySelectorAll(":scope > .diff-block")).toHaveLength(10);
        expect(diff.querySelectorAll(":scope > p")).toHaveLength(300);
    });
});

describe("DiffBlocks with lines that are not drawn", () => {
    it("cuts by where the lines stand in the whole diff, so one that is hidden moves none to another block", () => {
        const blocksOf = (places: ReadonlyArray<number>): string[][] => {
            const diff = document.createElement("div");

            diff.innerHTML = renderToStaticMarkup(
                <DiffBlocks className="block" gutter={1.5} lines={[]} rowPlaces={places} total={600}>
                    {places.map((place) => (
                        <p key={place}>{String(place)}</p>
                    ))}
                </DiffBlocks>,
            );

            return [...diff.children].map((block) => [...block.children].map((row) => row.textContent ?? ""));
        };
        const all = Array.from({ length: 600 }, (_, index) => index);
        const isDrawn = (place: number): boolean => place % 3 !== 0 && (place < 200 || place > 320);

        expect(blocksOf(all.filter((place) => isDrawn(place)))).toEqual(
            blocksOf(all)
                .map((block) => block.filter((place) => isDrawn(Number(place))))
                .filter((block) => block.length > 0),
        );
    });
});
