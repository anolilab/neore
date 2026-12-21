import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_FILE_BYTES } from "./exclude";

// The handle says the file is small: the file has grown since it was looked at.
vi.mock("node:fs/promises", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:fs/promises")>();

    return {
        ...original,
        open: async (...args: Parameters<typeof original.open>) => {
            const handle = await original.open(...args);
            const stat = handle.stat.bind(handle);

            handle.stat = (async (options?: { bigint?: boolean }) => {
                const info = await stat(options as { bigint: true });

                return Object.assign(info, { size: 10n });
            }) as typeof handle.stat;

            return handle;
        },
    };
});

const { readRegular } = await import("./capture");
const { lstat } = await import("node:fs/promises");

let folder = "";

afterEach(async () => {
    await rm(folder, { force: true, recursive: true });
});

describe("reading a file that is judged and recorded", () => {
    it("never returns more than the file was when it was looked at, whatever it has grown to", async () => {
        folder = await mkdtemp(path.join(tmpdir(), "read-cap-"));

        const file = path.join(folder, "big.bin");

        writeFileSync(file, Buffer.alloc(MAX_FILE_BYTES + 100, 1));

        const info = await lstat(file, { bigint: true });

        expect(await readRegular(file, info)).toBeUndefined();
    });
});
