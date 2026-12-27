import { describe, expect, it } from "vitest";

import { attachmentContentType } from "./attachment-type";

describe(attachmentContentType, () => {
    it.each([
        [{ name: "notes.md", type: "" }, "text/markdown"],
        [{ name: "a.TXT", type: "" }, "text/plain"],
        [{ name: "a.docx", type: "" }, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
        [{ name: "a.bin", type: "" }, "application/octet-stream"],
        [{ name: "a.pdf", type: "application/pdf" }, "application/pdf"],
        [{ name: "rows.jsonl", type: "" }, "text/plain"],
        [{ name: "rows.jsonl", type: "application/x-ndjson" }, "text/plain"],
        [{ name: "rows.jsonl", type: "application/octet-stream" }, "text/plain"],
        [{ name: "rows.ndjson", type: "" }, "text/plain"],
        [{ name: "flow.mmd", type: "" }, "text/plain"],
        [{ name: "flow.mmd", type: "application/octet-stream" }, "text/plain"],
        [{ name: "flow.mermaid", type: "text/vnd.mermaid" }, "text/plain"],
        [{ name: "data.tsv", type: "" }, "text/plain"],
        [{ name: "data.tsv", type: "text/tab-separated-values" }, "text/plain"],
        [{ name: "sheet.csv", type: "" }, "text/plain"],
        [{ name: "sheet.csv", type: "text/csv" }, "text/plain"],
        [{ name: "a.bin", type: "application/x-ndjson" }, "application/x-ndjson"],
        [{ name: "NOTES.MD", type: "" }, "text/markdown"],
        [{ name: "notes.markdown", type: "text/x-markdown" }, "text/markdown"],
        [{ name: "a.txt", type: "application/octet-stream" }, "text/plain"],
        [{ name: "a.docx", type: "application/octet-stream" }, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
        [{ name: "photo.png", type: "image/png" }, "image/png"],
        [{ name: "report.csv", type: "application/pdf" }, "application/pdf"],
        [{ name: "flow.mmd", type: "image/png" }, "image/png"],
        [{ name: "data.jsonl", type: "video/mp4" }, "video/mp4"],
        [{ name: "data.csv", type: "application/vnd.ms-excel" }, "text/plain"],
        [{ name: "data.tsv", type: "application/vnd.ms-excel" }, "text/plain"],
        [{ name: "a.odt", type: "" }, "application/vnd.oasis.opendocument.text"],
        [{ name: "a.ods", type: "" }, "application/vnd.oasis.opendocument.spreadsheet"],
        [{ name: "a.odp", type: "application/octet-stream" }, "application/vnd.oasis.opendocument.presentation"],
        [{ name: "a.rtf", type: "" }, "application/rtf"],
        [{ name: "a.epub", type: "" }, "application/epub+zip"],
        [{ name: "a.doc", type: "" }, "application/msword"],
        [{ name: "a.XLSX", type: "" }, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        [{ name: "a.pptx", type: "" }, "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
        [{ name: "a.odt", type: "application/vnd.oasis.opendocument.text" }, "application/vnd.oasis.opendocument.text"],
        [{ name: "noextension", type: "" }, "application/octet-stream"],
    ])("%o is uploaded as %s", (file, expected) => {
        expect(attachmentContentType(file)).toBe(expected);
    });
});
