// Downloads pinned files. Each has to have the size and the SHA-256 it was pinned with before it is written; one that is already in place
// and matches is kept. No packages: a build machine runs it before any install.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ATTEMPTS = 3;

const matches = (bytes, pin) => (pin.bytes === undefined || bytes.length === pin.bytes) && createHash("sha256").update(bytes).digest("hex") === pin.sha256;

/** The bytes, when they are the pinned ones. A pin is a `sha256` and, for a model, its size in `bytes`. */
export const check = (name, bytes, pin) => {
    if (!matches(bytes, pin)) {
        throw new Error(`${name}: ${bytes.length} bytes that are not the pinned ${pin.bytes ?? "file"} (SHA-256 ${pin.sha256})`);
    }

    return bytes;
};

export const download = async (url, timeoutMs = 120_000, attempt = 1) => {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        return Buffer.from(await response.arrayBuffer());
    } catch (error) {
        if (attempt === ATTEMPTS) {
            throw new Error(`${url} could not be downloaded`, { cause: error });
        }

        return download(url, timeoutMs, attempt + 1);
    }
};

/** Puts what `load` gives at `file`, unless the pinned file is there. */
export const place = async (file, pin, load) => {
    if (existsSync(file) && matches(readFileSync(file), pin)) {
        return;
    }

    const bytes = await load();

    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    process.stdout.write(`${path.basename(file)} ${bytes.length} bytes\n`);
};
