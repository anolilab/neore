/** A sheet as a table: only the rows in view are drawn, numbers line up and sort as numbers, and what is cut is said. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CanvasSheetViewer from "./canvas-sheet-viewer";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).replace("#", () => String(value)),
        useLingui: () => {
            const t = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
                "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

            return { i18n: { locale: "en" }, t };
        },
    };
});

const CSV = "name,seats,code\nAda,9,007\nGrace,10,x1\nLinus,,b2";

const cellsOf = (row: HTMLElement): (string | null)[] =>
    within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent);
const bodyRows = (): HTMLElement[] => screen.getAllByRole("row").slice(1);

describe("CanvasSheetViewer", () => {
    // jsdom does no layout: the scroll box is given the height it has on a page, which decides the rows drawn.
    beforeEach(() => {
        vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(290);
        vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("draws only the rows in view of a long sheet, and tells how many there are", () => {
        render(<CanvasSheetViewer content={`id,label\n${Array.from({ length: 15_000 }, (_, index) => `${String(index)},Row ${String(index)}`).join("\n")}`} />);

        expect(screen.getByRole("cell", { name: "Row 0" })).toBeTruthy();
        expect(bodyRows().length).toBeLessThan(60);
        expect(screen.getByRole("table").getAttribute("aria-rowcount")).toBe("15001");
        expect(screen.getByRole("status").textContent).toBe("15000 rows · 2 columns");
    });

    it("sorts a column of numbers by value and leaves each field as the sheet has it", () => {
        render(<CanvasSheetViewer content={CSV} />);

        fireEvent.click(screen.getByRole("button", { name: "seats" }));

        expect(bodyRows().map((row) => cellsOf(row))).toEqual([
            ["Linus", "", "b2"],
            ["Ada", "9", "007"],
            ["Grace", "10", "x1"],
        ]);
        expect(screen.getByRole("columnheader", { name: "seats" }).getAttribute("aria-sort")).toBe("ascending");
    });

    it("lines numbers up once the sheet is written, not while an agent writes it", () => {
        const { rerender } = render(<CanvasSheetViewer content={CSV} isStreaming />);
        const seats = () => screen.getByRole("cell", { name: "10" }).className;

        expect(seats()).not.toContain("text-end");

        rerender(<CanvasSheetViewer content={CSV} />);

        expect(seats()).toContain("text-end");
    });

    it("filters the rows, and counts them against the whole", () => {
        render(<CanvasSheetViewer content={CSV} />);

        fireEvent.change(screen.getByRole("textbox", { name: "Search data..." }), { target: { value: "gra" } });

        expect(bodyRows().map((row) => cellsOf(row)[0])).toEqual(["Grace"]);
        expect(screen.getByRole("status").textContent).toBe("1 row (filtered from 3) · 3 columns");
    });

    it("shows the sheet's own text in the Source view, and the table again after it", () => {
        render(<CanvasSheetViewer content={CSV} title="Team" />);

        fireEvent.click(screen.getByRole("button", { name: "Source" }));

        expect(within(screen.getByRole("region", { name: "Source of Team" })).getByText("Ada,9,007")).toBeTruthy();
        expect(screen.queryByRole("table")).toBeNull();

        // Pressing the view that is on keeps it.
        fireEvent.click(screen.getByRole("button", { name: "Source" }));
        expect(screen.queryByRole("table")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Table" }));
        expect(screen.getByRole("table")).toBeTruthy();
    });

    it("says when rows or columns are left out, and not when the sheet has exactly as many as are shown", () => {
        const wide = Array.from({ length: 53 }, (_, index) => `c${String(index)}`).join(",");
        const { unmount } = render(<CanvasSheetViewer content={`${wide}\n${"1,2\n".repeat(20_005)}`} />);

        expect(screen.getByRole("status").textContent).toBe("20000 rows · 50 columns · Only the first 20,000 rows are shown. · +3 more columns are not shown.");

        unmount();
        render(<CanvasSheetViewer content={`a,b\n${"1,2\n".repeat(20_000)}`} />);

        expect(screen.getByRole("status").textContent).toBe("20000 rows · 2 columns");
    });

    it("shows every cell of a row longer than the header, under columns named by position", () => {
        render(<CanvasSheetViewer content={"name,\nAda,9,extra"} />);

        expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual(["name", "Column 2", "Column 3"]);
        expect(cellsOf(bodyRows()[0] as HTMLElement)).toEqual(["Ada", "9", "extra"]);
    });

    it("sorts and hides one of two columns with the same name, and one without a name", () => {
        render(<CanvasSheetViewer content={"x,x,\n1,b,2\n2,a,1"} />);

        fireEvent.click(screen.getAllByRole("button", { name: "x" })[1] as HTMLElement);

        expect(bodyRows().map((row) => cellsOf(row))).toEqual([
            ["2", "a", "1"],
            ["1", "b", "2"],
        ]);
        expect(screen.getAllByRole("columnheader").map((header) => header.getAttribute("aria-sort"))).toEqual(["none", "ascending", "none"]);

        fireEvent.click(screen.getByRole("button", { name: "Column 3" }));

        expect(bodyRows().map((row) => cellsOf(row)[2])).toEqual(["1", "2"]);
    });

    it("does not find a row by what is in a hidden column", async () => {
        render(<CanvasSheetViewer content={CSV} />);

        fireEvent.click(screen.getByRole("button", { name: "Columns" }));
        fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "name" }));
        fireEvent.change(screen.getByRole("textbox", { hidden: true, name: "Search data..." }), { target: { value: "gra" } });

        expect(screen.getByRole("status", { hidden: true }).textContent).toBe("0 rows (filtered from 3) · 2 columns");
    });

    it("opens a cell that is too long for its column", async () => {
        const note = "word ".repeat(20).trim();

        render(<CanvasSheetViewer content={`note,short\n${note},x`} />);

        expect(screen.queryByRole("button", { name: "x" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: note }));

        expect(within(await screen.findByRole("dialog", { name: "note" })).getByText(note)).toBeTruthy();
    });

    it("says how much of a very long line the Source view leaves out", () => {
        render(<CanvasSheetViewer content={`a\n${"y".repeat(3500)}`} />);

        fireEvent.click(screen.getByRole("button", { name: "Source" }));

        expect(screen.getByText("… 1,500 more characters are not shown")).toBeTruthy();
    });

    it("reads a sheet that is being written now and then, not at every piece", () => {
        vi.useFakeTimers();

        try {
            const { rerender } = render(<CanvasSheetViewer content="a" />);

            for (let rows = 1; rows <= 10; rows += 1) {
                rerender(<CanvasSheetViewer content={`a\n${"1\n".repeat(rows)}`} />);
                act(() => {
                    vi.advanceTimersByTime(50);
                });
            }

            // The first piece at once, the next reading 400 ms after it.
            expect(screen.getByRole("status").textContent).toBe("8 rows · 1 column");

            act(() => {
                vi.advanceTimersByTime(400);
            });

            expect(screen.getByRole("status").textContent).toBe("10 rows · 1 column");
        } finally {
            vi.useRealTimers();
        }
    });
});
