import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn, userEvent } from "storybook/test";

import type { CsvTableProps } from "./csv-table";
import { CsvTable } from "./csv-table";
import type { SortConfig } from "./use-sheet-view";

const COLUMNS = [
    { index: 0, label: "name", numeric: false, widthCh: 10 },
    { index: 1, label: "city", numeric: false, widthCh: 10 },
    { index: 2, label: "age", numeric: true, widthCh: 6 },
    { index: 3, label: "member", numeric: false, widthCh: 8 },
];

const ROWS = [
    ["Ada", "Berlin", 31, true],
    ["Grace", "Lisbon", 27, false],
    ["Linus", "Oslo", 45, true],
    ["Margaret", "Boston", 52, true],
];

const Harness = ({ onSort, sort: initialSort, ...props }: CsvTableProps) => {
    const [sort, setSort] = useState<SortConfig | null>(initialSort);

    return (
        <CsvTable
            {...props}
            onSort={(column) => {
                onSort(column);
                setSort((current) => {
                    return { column, direction: current?.column === column && current.direction === "asc" ? "desc" : "asc" };
                });
            }}
            sort={sort}
        />
    );
};

const meta = {
    args: { columns: COLUMNS, onSort: fn(), rows: ROWS, sort: null },
    component: Harness,
    title: "UI/Files/CSV table",
} satisfies Meta<typeof Harness>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Berlin")).toBeVisible();
    },
};

export const SortedAscending: Story = {
    args: { sort: { column: 2, direction: "asc" } },
};

export const SortByClick: Story = {
    play: async ({ args, canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /name/i }));
        await expect(args.onSort).toHaveBeenCalledWith(0);
    },
};

export const NoSearchResults: Story = {
    args: { onClearSearch: fn(), rows: [], searchTerm: "Zurich" },
};

export const EmptyData: Story = {
    args: { rows: [] },
};
