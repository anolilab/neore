import { describe, expect, it, vi } from "vitest";

import { EXTRACTED_TEXT_PREVIEW_BYTES } from "./extracted-text";
import { ExtractedTextWriter, type TextObjectStore } from "./extracted-text-writer";

/** A bucket that keeps what is stored and the multipart uploads in flight, and records what it was asked for. */
const memoryStore = (keep = true) => {
    const objects = new Map<string, Uint8Array>();
    const calls = { aborted: 0, completed: 0, parts: [] as number[], stores: 0 };
    const store: TextObjectStore = {
        createMultipartUpload: async (key) => {
            const chunks: Uint8Array[] = [];

            return {
                abort: async () => {
                    calls.aborted += 1;
                },
                complete: async () => {
                    calls.completed += 1;

                    if (keep) {
                        const whole = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
                        let offset = 0;

                        for (const chunk of chunks) {
                            whole.set(chunk, offset);
                            offset += chunk.byteLength;
                        }

                        objects.set(key, whole);
                    }
                },
                uploadPart: async (partNumber, bytes) => {
                    calls.parts.push(bytes.byteLength);

                    if (keep) {
                        chunks.push(new Uint8Array(bytes));
                    }

                    return { etag: `e${String(partNumber)}`, partNumber };
                },
            };
        },
        store: async (key, body) => {
            calls.stores += 1;
            objects.set(key, new Uint8Array(body));
        },
    };

    return { calls, objects, store };
};

const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);

describe("ExtractedTextWriter", () => {
    it("keeps a short text in the row: a preview, no object", async () => {
        const { calls, objects, store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "extracted/f/j/text.txt");

        await writer.write("  hello ");
        await writer.write("world\n\n");

        expect(await writer.finish()).toEqual({ chars: 11, preview: "hello world" });
        expect(objects.size).toBe(0);
        expect(calls.stores + calls.completed).toBe(0);
    });

    it("trims the whole text like String#trim and keeps whitespace between pieces", async () => {
        const { store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "k");

        await writer.write("\n\n");
        await writer.write("  a");
        await writer.write("  ");
        await writer.write("b  ");
        await writer.write("\n");

        const { preview } = await writer.finish();

        expect(preview).toBe("a  b");
    });

    it("stores a text between the preview and one part with one put, and returns the preview of its first 256 KB", async () => {
        const { calls, objects, store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "extracted/f/j/text.txt");
        const text = "x".repeat(EXTRACTED_TEXT_PREVIEW_BYTES + 5000);

        await writer.write(text);

        const written = await writer.finish();

        expect(written.key).toBe("extracted/f/j/text.txt");
        expect(written.chars).toBe(text.length);
        expect(written.preview).toBe("x".repeat(EXTRACTED_TEXT_PREVIEW_BYTES));
        expect(decode(objects.get("extracted/f/j/text.txt"))).toBe(text);
        expect(calls.stores).toBe(1);
        expect(calls.completed).toBe(0);
    });

    it("uploads equal parts (the last may be shorter) and completes the object in order, for a text many parts long", async () => {
        const { calls, objects, store } = memoryStore();
        const partBytes = 1000;
        const writer = new ExtractedTextWriter(store, "k", { partBytes });
        const pieces = Array.from({ length: 700 }, (_, index) => `${String(index).padStart(4, "0")} ${"y".repeat(30)}\n`);

        for (const piece of pieces) {
            await writer.write(piece);
        }

        const written = await writer.finish();
        const expected = pieces.join("").trim();

        expect(calls.parts.slice(0, -1).every((size) => size === partBytes)).toBe(true);
        expect(calls.parts.at(-1)).toBeLessThanOrEqual(partBytes);
        expect(calls.parts.length).toBeGreaterThan(20);
        expect(calls.completed).toBe(1);
        expect(decode(objects.get("k"))).toBe(expected);
        expect(written.chars).toBe(expected.length);
        expect(written.preview).toBe(expected.slice(0, EXTRACTED_TEXT_PREVIEW_BYTES));
    });

    it("holds one slab, not the text: a 20 MiB text goes up in 8 MiB parts", async () => {
        const { calls, store } = memoryStore(false);
        const writer = new ExtractedTextWriter(store, "k", { maxBytes: 64 * 1024 * 1024 });
        const piece = `${"a".repeat(1023)}\n`;

        for (let index = 0; index < 20 * 1024; index += 1) {
            await writer.write(piece);
        }

        await writer.finish();

        expect(calls.parts.slice(0, -1).every((size) => size === 8 * 1024 * 1024)).toBe(true);
        expect(calls.parts).toHaveLength(3);
    });

    it("never splits a character across the encoder's chunks, so multi-byte text round-trips", async () => {
        const { objects, store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "k", { partBytes: 777 });
        // Past the 256 K-character encode chunk, with a pair that would straddle it.
        const text = `${"é".repeat(262_143)}😀${"文".repeat(5000)}`;

        await writer.write(text);
        await writer.finish();

        expect(decode(objects.get("k"))).toBe(text);
    });

    it("refuses a text past the most an object may hold, and gives its upload up", async () => {
        const { calls, store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "k", { maxBytes: 5000, partBytes: 1000 });

        // The first part is out (an upload is open) when the text passes the limit.
        await writer.write("z".repeat(3000));

        await expect(writer.write("z".repeat(3000))).rejects.toMatchObject({ reason: "too_large" });
        await writer.abort();

        expect(calls.aborted).toBe(1);
        expect(calls.completed).toBe(0);
    });

    it("counts the whitespace it holds back, so slices of only whitespace are refused at the limit", async () => {
        const { store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "k", { maxBytes: 5000, partBytes: 1000 });

        await writer.write("z");

        // Held back until more text follows, but it is already part of what the writer would have to write.
        await writer.write(" ".repeat(3000));
        await expect(writer.write(" ".repeat(3000))).rejects.toMatchObject({ reason: "too_large" });
    });

    it("counts the whitespace a slice ends in against the limit too, in bytes", async () => {
        const { store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "k", { maxBytes: 5000, partBytes: 1000 });

        // U+2003 EM SPACE is three bytes in UTF-8: 2000 of them are 6000 bytes.
        await expect(writer.write(`z${"\u{2003}".repeat(2000)}`)).rejects.toMatchObject({ reason: "too_large" });
    });

    it("still ends the text on a visible character when held-back whitespace fits", async () => {
        const { objects, store } = memoryStore();
        const writer = new ExtractedTextWriter(store, "k", { maxBytes: 5000, partBytes: 1000 });

        await writer.write("a  ");
        await writer.write("  b  \n");
        await writer.write("\n");

        const written = await writer.finish();

        expect(written.preview).toBe("a    b");
        expect(objects.size).toBe(0);
    });

    it("aborts its upload when completing it fails", async () => {
        const aborted = vi.fn(async () => undefined);
        const store: TextObjectStore = {
            createMultipartUpload: async () => {
                return {
                    abort: aborted,
                    complete: async () => {
                        throw new Error("complete failed");
                    },
                    uploadPart: async (partNumber) => {
                        return { etag: "e", partNumber };
                    },
                };
            },
            store: async () => undefined,
        };
        const writer = new ExtractedTextWriter(store, "k", { partBytes: 100 });

        await writer.write("q".repeat(EXTRACTED_TEXT_PREVIEW_BYTES + 10));

        await expect(writer.finish()).rejects.toThrow("complete failed");
        expect(aborted).toHaveBeenCalledTimes(1);
    });
});
