import { lstatSync } from "node:fs";

import type { Stamp } from "../checkpoints/types";

/** The same identity the core reads (`device-core/src/fs/writer.rs`), for the test writer. */
export const stampOfSync = (file: string): Stamp | null => {
    let info;

    try {
        info = lstatSync(file, { bigint: true });
    } catch {
        return null;
    }

    let kind: Stamp["kind"] = "dir";

    if (info.isSymbolicLink()) {
        kind = "link";
    } else if (info.isFile()) {
        kind = "file";
    }

    return {
        dev: info.dev.toString(),
        ino: info.ino.toString(),
        kind,
        mtimeNs: info.mtimeNs.toString(),
        size: Number(info.size),
    };
};
