import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CsvTable } from "./csv-table";

// eslint-disable-next-line no-restricted-syntax -- vi.mock is hoisted; there is nothing to inject into
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

describe("CsvTable", () => {
    it("numbers the rows of one page by their place among all of them", () => {
        const html = renderToStaticMarkup(
            <CsvTable
                columns={[{ index: 0, label: "id", numeric: true, widthCh: 6 }]}
                firstRow={50}
                onSort={() => {}}
                rowCount={120}
                rows={[[51], [52]]}
                sort={null}
            />,
        );

        expect(html).toContain('aria-rowcount="121"');
        expect([...html.matchAll(/aria-rowindex="(\d+)"/gu)].map(([, index]) => index)).toEqual(["1", "52", "53"]);
    });
});
