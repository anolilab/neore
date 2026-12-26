import { MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { describe, expect, it } from "vitest";

import { admitFiles, uploadTypeOf } from "./file-rules";

const MEGABYTE = 1024 * 1024;

const file = (name: string, type: string, size = 10) => {
    return { name, size, type, uri: `file:///${name}` };
};

describe(uploadTypeOf, () => {
    it.each([
        ["a.pdf", "application/pdf", "application/pdf"],
        ["a", "image/jpg", "image/jpeg"],
        ["a.csv", "text/csv", "text/plain"],
        ["report.csv", "application/vnd.ms-excel", "text/plain"],
        ["table.xlsx", "application/octet-stream", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        ["notes.md", "application/octet-stream", "text/markdown"],
        ["letter.odt", "application/octet-stream", "application/vnd.oasis.opendocument.text"],
        ["rows.ods", "", "application/vnd.oasis.opendocument.spreadsheet"],
        ["talk.odp", "application/vnd.oasis.opendocument.presentation", "application/vnd.oasis.opendocument.presentation"],
        ["note.rtf", "text/rtf", "application/rtf"],
        ["book.epub", "application/octet-stream", "application/epub+zip"],
        ["photo.png", "image/*", "image/png"],
        ["clip.txt", "video/mp4", undefined],
        ["a.zip", "application/zip", undefined],
        ["constructor", "", undefined],
    ])("sends %s, called %s, as %s", (name, type, expected) => {
        expect(uploadTypeOf({ name, type })).toBe(expected);
    });
});

describe(admitFiles, () => {
    it("names each file it refuses with the reason, and keeps the rest", () => {
        const { admitted, refused } = admitFiles([
            file("fine.pdf", "application/pdf", 25 * MEGABYTE),
            file("big.pdf", "application/pdf", 25 * MEGABYTE + 1),
            file("big.png", "image/png", 20 * MEGABYTE + 1),
            file("empty.txt", "text/plain", 0),
            file("movie.mov", "video/quicktime"),
        ]);

        expect(admitted.map(({ name }) => name)).toStrictEqual(["fine.pdf"]);
        expect(refused).toMatchObject([
            { maxMegabytes: 25, name: "big.pdf", reason: "tooLarge" },
            { maxMegabytes: 20, name: "big.png", reason: "tooLarge" },
            { name: "empty.txt", reason: "empty" },
            { name: "movie.mov", reason: "unsupported" },
        ]);
    });

    it("takes as many files as one message can carry", () => {
        const { admitted, refused } = admitFiles(Array.from({ length: MAX_ATTACHED_FILES + 1 }, (_value, index) => file(`${String(index)}.txt`, "text/plain")));

        expect(admitted).toHaveLength(MAX_ATTACHED_FILES);
        expect(refused).toMatchObject([{ name: `${String(MAX_ATTACHED_FILES)}.txt`, reason: "tooMany" }]);
        expect(admitFiles([file("more.txt", "text/plain")], MAX_ATTACHED_FILES)).toMatchObject({ admitted: [], refused: [{ reason: "tooMany" }] });
    });
});
