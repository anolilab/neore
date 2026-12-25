/**
 * The BUILT Worker (`build/index.js` + `build/index_bg.wasm`, from
 * `pnpm run build:worker`) in workerd, through wrangler's test harness — the
 * same module the backend binds and Alchemy deploys. `cargo test` covers the
 * shaping on the host; this proves the wasm build behaves the same.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestHarness } from "wrangler";
import { createTestHarness } from "wrangler";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));

/** Whether the error is undici's network failure, which it reports as this TypeError whatever the cause. */
const isConnectionFailure = (error: unknown): boolean => error instanceof TypeError && error.message === "fetch failed";

/** Response bytes that reached the client before undici's socket error ended the request; 0 when there is none. */
const responseBytesBeforeDrop = (error: unknown): number => {
    for (let current: unknown = error; current instanceof Error; current = current.cause) {
        if (
            "code" in current &&
            current.code === "UND_ERR_SOCKET" &&
            "socket" in current &&
            typeof current.socket === "object" &&
            current.socket !== null &&
            "bytesRead" in current.socket &&
            typeof current.socket.bytesRead === "number"
        ) {
            return current.socket.bytesRead;
        }
    }

    return 0;
};

/** A PDF of `pages` empty pages, with a valid cross-reference table. */
const pdfWithPages = (pages: number): Uint8Array => {
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, index) => `${String(index + 3)} 0 R`).join(" ")}] /Count ${String(pages)} >>`,
    ];

    for (let page = 0; page < pages; page += 1) {
        objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>");
    }

    let out = "%PDF-1.4\n";
    const offsets: number[] = [];

    for (const [index, object] of objects.entries()) {
        offsets.push(out.length);
        out += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
    }

    const xref = out.length;

    out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;

    for (const offset of offsets) {
        out += `${String(offset).padStart(10, "0")} 00000 n \n`;
    }

    out += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;

    return new TextEncoder().encode(out);
};

/** 25 MiB — `MAX_DOCUMENT_BYTES` in `src/shape.rs`. */
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

interface ExtractBody {
    content: string;
    metadata: { charset?: string; format?: { format_type?: string } };
    mimeType: string;
    pages?: { content: string; pageNumber: number }[];
    tables: { markdown: string; pageNumber: number }[];
    warnings?: { message: string; source: string }[];
}

if (!existsSync(new URL("../build/index.js", import.meta.url))) {
    throw new Error("build/index.js is missing — run `pnpm --filter document-parser run build:worker` first (vis runs it before `test`).");
}

describe("document-parser Worker", () => {
    let server: TestHarness;

    const extract = async (body: RequestInit["body"], contentType: string): Promise<Response> =>
        await server.fetch("https://document-parser.internal/extract", { body, headers: { "content-type": contentType }, method: "POST" });

    beforeAll(async () => {
        server = createTestHarness({
            root,
            // Inline, so the harness loads the prebuilt module instead of running
            // `build.command` (a multi-minute release build) on every start.
            workers: [{ config: { compatibility_date: "2026-09-01", main: "build/index.js", name: "document-parser" } }],
        });
        await server.listen();
    });

    afterAll(async () => {
        await server.close();
    });

    it("answers /health and /health/live", async () => {
        const health = await server.fetch("https://document-parser.internal/health");

        expect(health.status).toBe(200);
        await expect(health.json()).resolves.toMatchObject({ healthy: true, status: "ok" });

        const live = await server.fetch("https://document-parser.internal/health/live");

        await expect(live.json()).resolves.toStrictEqual({ status: "live" });
    });

    it("extracts a PDF", async () => {
        const response = await extract(fixture("sample.pdf"), "application/pdf");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.mimeType).toBe("application/pdf");
        expect(body.content).toContain("The capybara sits by the river.");
        expect(body.tables).toStrictEqual([]);
        expect(body.metadata).toBeTypeOf("object");
    });

    it("extracts a DOCX without xberg's heading attributes", async () => {
        const response = await extract(fixture("sample.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content).toContain("Quarterly Report\n");
        expect(body.content).toContain("zebrafish");
        expect(body.content).not.toContain("style_name");
        expect(body.tables).toStrictEqual([{ markdown: "| Name | Score |\n| --- | --- |\n| Ada | 42 |\n", pageNumber: 1 }]);
    });

    // Compared as parsed JSON: xberg's metadata keys come out in a different order
    // from one request to the next, with or without the option.
    it("answers the plain format with the same JSON as no format", async () => {
        const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        const implicit = await extract(fixture("sample.docx"), docx);
        const explicit = await server.fetch("https://document-parser.internal/extract?format=plain", {
            body: fixture("sample.docx"),
            headers: { "content-type": docx },
            method: "POST",
        });

        expect(explicit.status).toBe(200);
        expect(await explicit.json()).toStrictEqual(await implicit.json());
    });

    it("extracts a DOCX as Markdown with its headings and tables in place", async () => {
        const response = await server.fetch("https://document-parser.internal/extract?format=markdown", {
            body: fixture("sample.docx"),
            headers: { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
            method: "POST",
        });
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content.startsWith("# Quarterly Report\n\n")).toBe(true);
        expect(body.content).toContain("\n## Details\n");
        expect(body.content).toContain("| Ada | 42 |");
        expect(body.pages).toBeUndefined();
        expect(body.tables).toHaveLength(1);
    });

    it("returns each page of a PDF in Markdown with no whole text, and plain text with no pages", async () => {
        const markdown = await server.fetch("https://document-parser.internal/extract?format=markdown", {
            body: fixture("two-pages.pdf"),
            headers: { "content-type": "application/pdf" },
            method: "POST",
        });
        const body = (await markdown.json()) as ExtractBody;

        expect(body.content).toBe("");
        expect(body.pages).toHaveLength(2);
        expect(body.pages?.[0]).toMatchObject({ pageNumber: 1 });
        expect(body.pages?.[0]?.content).toContain("otter");
        expect(body.pages?.[0]?.content).not.toContain("ibex");
        expect(body.pages?.[1]).toMatchObject({ pageNumber: 2 });
        expect(body.pages?.[1]?.content).toContain("ibex");

        const plain = await extract(fixture("two-pages.pdf"), "application/pdf");
        const plainBody = (await plain.json()) as ExtractBody;

        expect(plainBody.pages).toBeUndefined();
        expect(plainBody.content).toContain("otter");
    });

    it("keeps a PDF heading under its page in Markdown", async () => {
        const response = await server.fetch("https://document-parser.internal/extract?format=markdown", {
            body: fixture("headed-pages.pdf"),
            headers: { "content-type": "application/pdf" },
            method: "POST",
        });
        const { pages } = (await response.json()) as ExtractBody;

        // The fixture repeats its heading on each page: each page starts with its own.
        expect(pages?.[0]?.content.startsWith("# Rate limits\n")).toBe(true);
        expect(pages?.[0]?.content).toContain("Page 1 line 0");
        expect(pages?.[1]?.content.startsWith("# Rate limits\n")).toBe(true);
        expect(pages?.[1]?.content).toContain("Page 2 line 0");
    });

    it("reads a PPTX as plain text per slide in Markdown, with no heading syntax", async () => {
        const response = await server.fetch("https://document-parser.internal/extract?format=markdown", {
            body: fixture("sample.pptx"),
            headers: { "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
            method: "POST",
        });
        const { pages } = (await response.json()) as ExtractBody;

        expect(pages?.[0]?.pageNumber).toBe(1);
        expect(pages?.some((page) => page.content.includes("narwhal"))).toBe(true);
        expect(pages?.some((page) => page.content.includes("## "))).toBe(false);
    });

    it("refuses an unknown format", async () => {
        const response = await server.fetch("https://document-parser.internal/extract?format=html", {
            body: fixture("sample.pdf"),
            headers: { "content-type": "application/pdf" },
            method: "POST",
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ error: "Unknown format" });
    });

    it.each(["format=markdown&format=html", "format=html&format=markdown", "format=markdown&format=markdown"])(
        "refuses a repeated format (%s)",
        async (query) => {
            const response = await server.fetch(`https://document-parser.internal/extract?${query}`, {
                body: fixture("sample.pdf"),
                headers: { "content-type": "application/pdf" },
                method: "POST",
            });

            expect(response.status).toBe(400);
        },
    );

    it("extracts an XLSX with its table", async () => {
        const response = await extract(fixture("sample.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content).toContain("platypus");
        expect(body.tables[0]?.markdown).toContain("| wombat | 3 |");
    });

    it("extracts a PPTX", async () => {
        const response = await extract(fixture("sample.pptx"), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content).toContain("narwhal");
    });

    it("reads an unsupported text type as plain text", async () => {
        const response = await extract("def hello():\n    return 'world'\n", "text/x-python");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content).toContain("def hello()");
    });

    it("refuses an empty body", async () => {
        const response = await extract(new Uint8Array(0), "application/pdf");

        expect(response.status).toBe(400);
    });

    it("refuses a document over 25 MB with a 413", async () => {
        const response = await extract(new Uint8Array(MAX_DOCUMENT_BYTES + 1), "application/pdf");

        expect(response.status).toBe(413);
        await expect(response.json()).resolves.toStrictEqual({
            details: "Documents can be at most 25 MB.",
            error: "File too large",
            maxBytes: MAX_DOCUMENT_BYTES,
        });
    });

    it("accepts a document of exactly 25 MB past the size check", async () => {
        // Not a real document, so extraction fails — but with a 415, not a 413.
        const response = await extract(new Uint8Array(MAX_DOCUMENT_BYTES), "application/x-unknown");

        expect(response.status).toBe(415);
        await expect(response.json()).resolves.toMatchObject({ error: "Unsupported format" });
    });

    it("answers 415 for a format it cannot read", async () => {
        const response = await extract(new Uint8Array([0, 1, 2, 3]), "application/x-unknown");

        expect(response.status).toBe(415);
        await expect(response.json()).resolves.toStrictEqual({ error: "Unsupported format" });
    });

    it("answers 422 for a corrupt document, without xberg's wording", async () => {
        const response = await extract(new TextEncoder().encode("%PDF-1.4 not a pdf"), "application/pdf");

        expect(response.status).toBe(422);
        await expect(response.json()).resolves.toStrictEqual({ error: "Could not parse this document" });
    });

    it("answers 422 no_text and scanned for a PDF that is only images", async () => {
        const response = await extract(fixture("scanned.pdf"), "application/pdf");

        expect(response.status).toBe(422);
        await expect(response.json()).resolves.toMatchObject({ error: "No text in this document", reason: "no_text", scanned: true });
    });

    it("answers 422 too_many_pages for a PDF over 600 pages, before reading any text", async () => {
        const response = await extract(pdfWithPages(601), "application/pdf");

        expect(response.status).toBe(422);
        await expect(response.json()).resolves.toStrictEqual({
            details: "This document has more than 600 pages. Split it into smaller files.",
            error: "Too many pages",
            maxPages: 600,
            reason: "too_many_pages",
        });
    });

    it("reads Latin-1 text", async () => {
        const response = await extract(new Uint8Array(Buffer.from("Gr\u{FC}\u{DF}e aus K\u{F6}ln", "latin1")), "text/plain");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content.trim()).toBe("Grüße aus Köln");
    });

    it("reads UTF-16 text with a byte-order mark", async () => {
        const response = await extract(new Uint8Array([0xff, 0xfe, ...Buffer.from("Grüße aus Köln", "utf16le")]), "text/plain");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content.trim()).toBe("Grüße aus Köln");
    });

    it.each(["Ort,Straße\nLübeck,Königstraße\n", "Ort,Straße\nLübeck,Königstraße\nMünchen,Müllerstraße\nKöln,Hauptstraße\n"])(
        "reads a Windows-1252 CSV with umlauts and names the charset: %j",
        async (text) => {
            const response = await extract(new Uint8Array(Buffer.from(text, "latin1")), "text/csv");
            const body = (await response.json()) as ExtractBody;

            expect(response.status).toBe(200);
            expect(body.content).toContain("Königstraße");
            expect(body.content).not.toContain("遝");
            expect(body.metadata.charset).toBe("windows-1252");
        },
    );

    it("reads a UTF-16 CSV without a byte-order mark", async () => {
        const response = await extract(new Uint8Array(Buffer.from("Ort,Straße\nLübeck,Königstraße\n", "utf16le")), "text/csv");
        const body = (await response.json()) as ExtractBody;

        expect(body.content).toContain("Königstraße");
        expect(body.metadata.charset).toBe("utf-16le");
    });

    it("reads a Shift_JIS CSV as Shift_JIS", async () => {
        const csv = new Uint8Array([0x96, 0xbc, 0x91, 0x4f, 0x2c, 0x94, 0x4e, 0x97, 0xee, 0x0a, 0x8e, 0x52, 0x93, 0x63, 0x2c, 0x34, 0x32, 0x0a]);
        const response = await extract(csv, "text/csv");
        const body = (await response.json()) as ExtractBody;

        expect(response.status).toBe(200);
        expect(body.content).toContain("名前");
        expect(body.metadata.charset).toBe("shift_jis");
    });

    it("returns xberg's warnings, and none when there are none", async () => {
        const warnedResponse = await extract('{"a": ', "application/json");
        const cleanResponse = await extract(fixture("sample.pdf"), "application/pdf");
        const warned = (await warnedResponse.json()) as ExtractBody;
        const clean = (await cleanResponse.json()) as ExtractBody;

        expect(warned.warnings?.[0]?.source).toBe("parse-fallback");
        // A fixed message, not the parser's own wording.
        expect(warned.warnings?.[0]?.message).not.toContain("EOF");
        expect(clean).not.toHaveProperty("warnings");
    });

    // LAST: the Worker answers 413 while the client is still sending, and the
    // harness's connection does not survive that for a following request.
    // Whether the client reads that 413 or its connection drops first is a race
    // on the loopback (anolilab/neore#307); the cap is pinned by the `read_capped` cargo tests.
    it("counts a streamed body without a Content-Length", async () => {
        const chunk = new Uint8Array(1024 * 1024);
        let sent = 0;
        // eslint-disable-next-line n/no-unsupported-features/node-builtins -- stable since Node 22.15; the engines range says 22.x
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (sent > MAX_DOCUMENT_BYTES) {
                    controller.close();

                    return;
                }

                sent += chunk.byteLength;
                controller.enqueue(chunk);
            },
        });
        let outcome: number | "connection failed";

        try {
            const response = await server.fetch("https://document-parser.internal/extract", {
                body,
                duplex: "half",
                headers: { "content-type": "application/pdf" },
                method: "POST",
            } as RequestInit);

            outcome = response.status;
        } catch (error) {
            // Only a failure after the client pushed past the cap can be the race: the
            // Worker must have read that far to refuse. It must also have answered
            // (response bytes on the socket), or the request never reached it.
            if (!isConnectionFailure(error) || sent <= MAX_DOCUMENT_BYTES || responseBytesBeforeDrop(error) === 0) {
                throw error;
            }

            outcome = "connection failed";
        }

        expect([413, "connection failed"]).toContain(outcome);
    });
});
