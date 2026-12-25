import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { CsvRenderer } from "./csv-renderer";

const CSV = `name,city,age,member
Ada,Berlin,31,true
Grace,Lisbon,27,false
Linus,Oslo,45,true
Margaret,Boston,52,true
Alan,London,41,false
Barbara,Seattle,38,true`;

const MANY_ROWS = `id,label,amount,share\n${Array.from({ length: 15_000 }, (_, index) => `${index + 1},Row ${index + 1},"${(index * 1234.5).toLocaleString("en")}",${index % 100}%`).join("\n")}`;

const meta = {
    args: { content: CSV },
    component: CsvRenderer,
    // The table fills the box it is given and scrolls in it.
    decorators: [
        (Story) => (
            <div style={{ height: 380 }}>
                <Story />
            </div>
        ),
    ],
    title: "UI/Files/CSV renderer",
} satisfies Meta<typeof CsvRenderer>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Berlin")).toBeVisible();
    },
};

export const SemicolonDelimiter: Story = {
    args: { content: CSV.replaceAll(",", ";"), delimiter: ";" },
};

/** Only the rows in view are drawn; the footer has the whole count. */
export const LongFile: Story = {
    args: { content: MANY_ROWS, labels: { title: "orders.csv" } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Row 1")).toBeVisible();
        await expect(canvas.getByRole("status")).toHaveTextContent("15,000 rows · 4 columns");
        await expect(canvas.getAllByRole("row").length).toBeLessThan(80);
    },
};

/** The file as it is, line by line. */
export const Source: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Source" }));
        await expect(await canvas.findByText("Grace,Lisbon,27,false")).toBeVisible();
    },
};

/** A file longer and wider than what is read: the footer says what is missing. */
export const Cut: Story = {
    args: { limits: { maxChars: 10_000, maxColumns: 2, maxRows: 3 } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status")).toHaveTextContent("Only the first 3 rows are shown. · +2 more columns are not shown.");
    },
};

/** A cell too long for its column opens in full, and a row longer than the header keeps its last cell. */
export const LongCell: Story = {
    args: { content: `task,notes\nShip it,"${"Ask the billing team which plan the seat belongs to. ".repeat(4)}"\nWait,Short,left over` },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("columnheader", { name: "Column 3" })).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: /^Ask the billing team/ }));
        await waitFor(() => expect(screen.getByRole("dialog", { name: "notes" })).toBeVisible());
    },
};

export const Search: Story = {
    play: async ({ canvas }) => {
        await userEvent.type(await canvas.findByRole("textbox"), "Oslo");
        await expect(await canvas.findByText("Linus")).toBeVisible();
    },
};

export const NoMatches: Story = {
    play: async ({ canvas }) => {
        await userEvent.type(await canvas.findByRole("textbox"), "zzzz");
        await expect(await canvas.findByText(/No results found/)).toBeVisible();
    },
};

export const Empty: Story = {
    args: { content: "" },
};
