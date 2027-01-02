/**
 * The exact text ingestion makes of one parser answer: page lines, and each table the text lacks appended once, on its own page and
 * under the number it has in the document.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { markPage } from "./chunking";
import { documentParser } from "./ingest";

const mocks = vi.hoisted(() => {
    return { extractDocument: vi.fn() };
});

vi.mock("@neore/service-sdk/document-parser", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@neore/service-sdk/document-parser")>()),
        createDocumentParserClient: () => {
            return {};
        },
        extractDocument: mocks.extractDocument,
    };
});
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), isServiceBound: () => true, serviceFetch: () => vi.fn() };
});

const PDF = "application/pdf";
const PRESENT = "| a |\n|---|\n| 1 |";
const MISSING = "| b |\n|---|\n| 2 |";

const parsed = async (data: Record<string, unknown>, mimeType = PDF): Promise<string> => {
    mocks.extractDocument.mockResolvedValue({ data, error: undefined, response: { ok: true, status: 200 } });

    return await documentParser({} as never)!(new ArrayBuffer(8), mimeType);
};

beforeEach(() => {
    mocks.extractDocument.mockReset();
});

describe("the parser's text", () => {
    it("puts each page under its page line, and appends only the table its own page lacks", async () => {
        const text = await parsed({
            content: "",
            pages: [
                { content: `# One\n\n${PRESENT}`, pageNumber: 1 },
                // The second table is quoted here, but belongs to page 3.
                { content: MISSING, pageNumber: 2 },
                { content: "Three.", pageNumber: 3 },
            ],
            tables: [
                { markdown: PRESENT, pageNumber: 1 },
                { markdown: MISSING, pageNumber: 3 },
            ],
        });

        expect(text).toBe(
            `${[markPage(1, `# One\n\n${PRESENT}`), markPage(2, MISSING), markPage(3, "Three.")].join(
                "\n\n",
            )}\n\n---\n## Extracted Tables\n\n${markPage(3, `### Table 2\n\n${MISSING}`)}`,
        );
    });

    it("appends a table with no page line to a document with no pages", async () => {
        const text = await parsed({ content: "Body.", tables: [{ markdown: MISSING, pageNumber: 1 }] }, "application/msword");

        expect(text).toBe(`Body.\n\n---\n## Extracted Tables\n\n### Table 1\n\n${MISSING}`);
    });

    it("leaves a text that holds its tables as it is", async () => {
        await expect(parsed({ content: `Body.\n\n${PRESENT}`, tables: [{ markdown: PRESENT, pageNumber: 1 }] }, "application/msword")).resolves.toBe(
            `Body.\n\n${PRESENT}`,
        );
    });
});
