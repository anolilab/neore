import { lstatSync } from "node:fs";

import { stampOf } from "../checkpoints/capture";
import type { Stamp } from "../checkpoints/types";

/** The identity the core reads (`device-core/src/fs/writer.rs`) of a name, read synchronously, for the test writer. */
export const stampOfSync = (file: string): Stamp | null => {
    try {
        return stampOf(lstatSync(file, { bigint: true }));
    } catch {
        return null;
    }
};
