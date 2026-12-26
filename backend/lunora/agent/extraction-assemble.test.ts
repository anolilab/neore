/**
 * The text a finished document job leaves in R2 becomes the same stored text today's path makes: slices in page order, tables numbered over the
 * whole document and placed last, whitespace trimmed at the ends, and a long text written without ever being one string.
 */
import { describe, expect, it } from "vitest";

import { documentTextOf } from "./extraction";
import { assembleJobText, jobManifestKey, jobTextKey, MAX_SLICES, permanentFailureOf, sliceText } from "./extraction-assemble";
import { EXTRACTED_TEXT_PREVIEW_BYTES } from "../lib/extracted-text";
import { DocumentJobError } from "../lib/document-job-error";
import type { TextObjectStore } from "../lib/extracted-text-writer";

const FILE = "file1";
const JOB = "job1";
const slicePath = (from: number, to: number): string => `extracted/${FILE}/${JOB}/slices/${String(from)}-${String(to)}.json`;

interface Slice {
    content?: string;
    from: number;
    pages?: { content: string; pageNumber: number }[];
    tables?: { markdown?: string }[];
    to: number;
}

/** A bucket holding what the Worker wrote, that counts reads and keeps what the backend writes. */
const bucket = (slices: Slice[], manifest?: Record<string, unknown> | null) => {
    const objects = new Map<string, Uint8Array>();
    const encoder = new TextEncoder();
    const reads: string[] = [];
    const parts: number[] = [];

    for (const slice of slices) {
        objects.set(slicePath(slice.from, slice.to), encoder.encode(JSON.stringify({ type: "slice", ...slice })));
    }

    if (manifest !== null) {
        objects.set(
            jobManifestKey(FILE, JOB),
            encoder.encode(
                JSON.stringify(
                    manifest ?? {
                        fileId: FILE,
                        jobId: JOB,
                        // Out of order on purpose: the manifest is trusted for membership, and pages decide the order.
                        slices: slices.toReversed().map((slice) => {
                            return { chars: 0, from: slice.from, key: slicePath(slice.from, slice.to), to: slice.to };
                        }),
                    },
                ),
            ),
        );
    }

    const storage = {
        createMultipartUpload: async (key: string) => {
            const chunks: Uint8Array[] = [];

            return {
                abort: async () => undefined,
                complete: async () => {
                    const whole = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
                    let offset = 0;

                    for (const chunk of chunks) {
                        whole.set(chunk, offset);
                        offset += chunk.byteLength;
                    }

                    objects.set(key, whole);
                },
                uploadPart: async (partNumber: number, bytes: Uint8Array) => {
                    parts.push(bytes.byteLength);
                    chunks.push(new Uint8Array(bytes));

                    return { etag: "e", partNumber };
                },
            };
        },
        download: async (key: string) => {
            reads.push(key);

            const bytes = objects.get(key);

            return bytes ? { body: new Response(bytes).body, size: bytes.byteLength } : null;
        },
        store: async (key: string, body: Uint8Array) => {
            objects.set(key, new Uint8Array(body));
        },
    } satisfies TextObjectStore & { download: unknown };

    return { objects, parts, reads, storage };
};

describe("assembleJobText", () => {
    it("is what documentTextOf makes of the same document, read as one answer", async () => {
        const slices: Slice[] = [
            { content: "First page text.\n", from: 1, tables: [{ markdown: "| a | b |" }], to: 2 },
            { content: "Second slice.", from: 3, tables: [{ markdown: "" }, { markdown: "| c |" }], to: 4 },
        ];
        const { storage } = bucket(slices);

        const written = await assembleJobText(storage, FILE, JOB);
        const expected = documentTextOf({
            content: "First page text.\n\n\nSecond slice.",
            tables: [{ markdown: "| a | b |" }, { markdown: "" }, { markdown: "| c |" }],
        } as never).trim();

        expect(written.key).toBeUndefined();
        expect(written.preview).toBe(expected);
        expect(written.chars).toBe(expected.length);
        expect(written.preview).toContain("### Table 1\n| a | b |");
        // The empty table still takes its number.
        expect(written.preview).toContain("### Table 3\n| c |");
        expect(written.preview).not.toContain("### Table 2");
    });

    it("reads slices in page order whatever order the manifest lists them in", async () => {
        const { reads, storage } = bucket([
            { content: "alpha", from: 1, to: 1 },
            { content: "beta", from: 2, to: 2 },
            { content: "gamma", from: 3, to: 3 },
        ]);

        const { preview } = await assembleJobText(storage, FILE, JOB);

        expect(preview).toBe("alpha\n\nbeta\n\ngamma");
        expect(reads.filter((key) => key.includes("/slices/"))).toEqual([slicePath(1, 1), slicePath(2, 2), slicePath(3, 3)]);
    });

    it("reads a slice that has no table once, and one that has a table twice", async () => {
        const { reads, storage } = bucket([
            { content: "plain", from: 1, to: 1 },
            { content: "with table", from: 2, tables: [{ markdown: "| t |" }], to: 2 },
        ]);

        await assembleJobText(storage, FILE, JOB);

        expect(reads.filter((key) => key === slicePath(1, 1))).toHaveLength(1);
        expect(reads.filter((key) => key === slicePath(2, 2))).toHaveLength(2);
    });

    it("takes the text of a paged markdown slice from its pages", async () => {
        const { storage } = bucket([
            {
                content: "",
                from: 1,
                pages: [
                    { content: "# One", pageNumber: 1 },
                    { content: "# Two", pageNumber: 2 },
                ],
                to: 2,
            },
        ]);

        const { preview } = await assembleJobText(storage, FILE, JOB);

        expect(preview).toBe("# One\n\n# Two");
        expect(sliceText({ content: "", pages: [{ content: "x" }, { nope: true }] })).toBe("x");
        expect(sliceText({})).toBe("");
    });

    it("streams a long document in order into the stored shape, with a preview of the first 256 KB, never holding it whole", async () => {
        // The most slices one assembly reads, about 14 MB of text, in a store whose parts are the real 8 MiB.
        const line = `${"lorem ipsum ".repeat(50)}\n`;
        const slices: Slice[] = Array.from({ length: MAX_SLICES }, (_, index) => {
            return { content: `[${String(index)}] ${line.repeat(95)}`, from: index * 10 + 1, to: index * 10 + 10 };
        });
        const { objects, parts, storage } = bucket(slices);

        const written = await assembleJobText(storage, FILE, JOB);
        const stored = new TextDecoder().decode(objects.get(jobTextKey(FILE, JOB)));

        expect(written.key).toBe(jobTextKey(FILE, JOB));
        expect(stored).toHaveLength(written.chars);
        expect(stored.startsWith("[0] lorem")).toBe(true);
        expect(stored.indexOf("[249] ")).toBeGreaterThan(stored.indexOf("[248] "));
        expect(stored.indexOf("[1] ")).toBeLessThan(stored.indexOf("[2] "));
        expect(written.preview).toBe(stored.slice(0, written.preview.length));
        expect(new TextEncoder().encode(written.preview).byteLength).toBeLessThanOrEqual(EXTRACTED_TEXT_PREVIEW_BYTES);
        expect(stored.length).toBeGreaterThan(13_000_000);
        expect(parts.slice(0, -1).every((size) => size === 8 * 1024 * 1024)).toBe(true);
    });

    it("fails for good on a missing manifest, a manifest that is not this job's, and a slice outside the job's prefix", async () => {
        await expect(assembleJobText(bucket([{ content: "a", from: 1, to: 1 }], null).storage, FILE, JOB)).rejects.toMatchObject({ reason: "failed" });
        await expect(
            assembleJobText(bucket([{ content: "a", from: 1, to: 1 }], { fileId: FILE, jobId: "other", slices: [] }).storage, FILE, JOB),
        ).rejects.toMatchObject({ reason: "failed" });
        await expect(
            assembleJobText(
                bucket([{ content: "a", from: 1, to: 1 }], { fileId: FILE, jobId: JOB, slices: [{ from: 1, key: "agent-files/abc" }] }).storage,
                FILE,
                JOB,
            ),
        ).rejects.toMatchObject({ reason: "failed" });
    });

    it("fails for good when a listed slice is gone", async () => {
        const { objects, storage } = bucket([{ content: "a", from: 1, to: 1 }]);

        objects.delete(slicePath(1, 1));

        await expect(assembleJobText(storage, FILE, JOB)).rejects.toMatchObject({ reason: "failed" });
    });

    it("reads at most MAX_SLICES slices in one assembly, and fails a longer manifest for good before reading any", async () => {
        const listed = (count: number) =>
            Array.from({ length: count }, (_, index) => {
                return { from: index + 1, key: slicePath(index + 1, index + 1), to: index + 1 };
            });
        const within = bucket([{ content: "a", from: 1, to: 1 }], { fileId: FILE, jobId: JOB, slices: listed(MAX_SLICES) });

        // Empty slices: all missing, so the assembly stops at the first read, but past the manifest's check.
        await expect(assembleJobText(within.storage, FILE, JOB)).rejects.toMatchObject({ message: expect.stringContaining("cannot be read") });

        const past = bucket([{ content: "a", from: 1, to: 1 }], { fileId: FILE, jobId: JOB, slices: listed(MAX_SLICES + 1) });

        await expect(assembleJobText(past.storage, FILE, JOB)).rejects.toMatchObject({ message: expect.stringContaining("at most"), reason: "failed" });
        expect(past.reads).toEqual([jobManifestKey(FILE, JOB)]);
    });

    it("says no text when every slice is empty", async () => {
        const { storage } = bucket([
            { content: "  \n ", from: 1, to: 1 },
            { content: "", from: 2, to: 2 },
        ]);

        await expect(assembleJobText(storage, FILE, JOB)).rejects.toMatchObject({ reason: "no_text" });
    });

    it("lets a storage error through, so the caller tries again", async () => {
        const { storage } = bucket([{ content: "a", from: 1, to: 1 }]);
        const broken = {
            ...storage,
            download: async () => {
                throw new Error("r2 unavailable");
            },
        };

        const error = await assembleJobText(broken, FILE, JOB).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(Error);
        expect(permanentFailureOf(error)).toBeUndefined();
    });

    it("names the reason of a failure that will not pass", () => {
        expect(permanentFailureOf(new DocumentJobError("no_text", "x"))).toBe("no_text");
        expect(permanentFailureOf(new DocumentJobError("too_large", "x"))).toBe("too_large");
        expect(permanentFailureOf(new DocumentJobError("failed", "x"))).toBe("failed");
        expect(permanentFailureOf(new Error("x"))).toBeUndefined();
    });
});
