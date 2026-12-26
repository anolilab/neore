import { UPLOAD_ALLOWED_MIME } from "@neore/backend/upload-file-types";
import { describe, expect, it } from "vitest";

import { uploadAccept, uploadContentType, uploadFormatLabels } from "./upload-accept";

describe(uploadAccept, () => {
    it("offers every type the server takes, and no other", () => {
        const offered = Object.keys(uploadAccept(UPLOAD_ALLOWED_MIME));

        expect(new Set(offered)).toStrictEqual(new Set(UPLOAD_ALLOWED_MIME));
    });

    it("offers the document formats the server takes by their extensions, and not an archive", () => {
        const offered = Object.values(uploadAccept(UPLOAD_ALLOWED_MIME)).flat();

        expect(offered).toStrictEqual(expect.arrayContaining([".odt", ".ods", ".odp", ".rtf", ".epub", ".csv", ".tsv", ".json", ".md", ".docx", ".xlsx"]));
        expect(offered).not.toContain(".zip");
    });

    it("names an extension once, under the one type that file is uploaded as", () => {
        const offered = Object.values(uploadAccept(UPLOAD_ALLOWED_MIME)).flat();

        expect(new Set(offered).size).toBe(offered.length);
    });
});

describe(uploadContentType, () => {
    it.each([
        ["notes.md", "", "text/markdown"],
        ["letter.ODT", "", "application/vnd.oasis.opendocument.text"],
        ["rows.csv", "application/vnd.ms-excel", "text/csv"],
        ["rows.tsv", "", "text/tab-separated-values"],
        ["a.rtf", "text/rtf", "application/rtf"],
        ["data.json", "application/json", "application/json"],
        ["photo.jpg", "image/jpeg", "image/jpeg"],
        // A media type says what the bytes are: the name does not overrule it.
        ["notes.txt", "image/png", "image/png"],
        ["unknown.xyz", "application/octet-stream", "application/octet-stream"],
        ["noextension", "", ""],
    ])("sends %s, called %j, as %j", (name, type, expected) => {
        expect(uploadContentType({ name, type })).toBe(expected);
    });

    it("sends every extension a dropzone offers as the type it is offered under", () => {
        const accept = Object.entries(uploadAccept(UPLOAD_ALLOWED_MIME));

        for (const [type, extensions] of accept) {
            for (const extension of extensions) {
                expect(uploadContentType({ name: `a${extension}`, type: "" })).toBe(type);
            }
        }
    });
});

describe(uploadFormatLabels, () => {
    it("names each type once by its first extension, in order, and leaves out a type with none", () => {
        expect(uploadFormatLabels(["text/plain", "application/pdf", "application/javascript", "text/csv"])).toStrictEqual(["CSV", "PDF", "TXT"]);
    });
});
