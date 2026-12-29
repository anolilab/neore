/** Reads a checkout's `.neore/setup`: the text the person is shown and the hash their approval names, from one read. */
import { createHash } from "node:crypto";

import type { HookFs } from "../hooks/fs";
import { nodeHookFs } from "../hooks/fs";

export const SETUP_PATH = ".neore/setup";
/** What the window can show whole: a longer script is never run. */
export const MAX_SETUP_BYTES = 64 * 1024;

export type SetupScript = { hash: string; state: "ok"; text: string } | { state: "invalid" } | { state: "none" };

/**
 * A character that shows nothing or turns the direction of what follows would make what the person reads differ from what runs: the set of
 * `shown.ts`, but for tab and line ends. A leading byte order mark is one of them and refuses the file, which `bash` would trip over anyway;
 * so is the selector behind some emoji.
 */
const HIDDEN_CHARACTER = /[^\P{Cc}\t\n\r]|[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/u;

export const readSetupScript = async (folder: string, fs: Pick<HookFs, "readInside" | "realpath"> = nodeHookFs): Promise<SetupScript> => {
    const root = await fs.realpath(folder);

    if (root === undefined) {
        return { state: "none" };
    }

    // No link on the way: the script that runs is the one in this checkout, never one somewhere else on the computer.
    const read = await fs.readInside(root, SETUP_PATH, MAX_SETUP_BYTES + 1);

    if (read.state === "none") {
        return { state: "none" };
    }

    if (read.state === "refused" || read.bytes.length > MAX_SETUP_BYTES) {
        return { state: "invalid" };
    }

    let text: string;

    try {
        // The byte order mark is kept, so the text that is judged and shown is the whole file, which is what runs.
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes);
    } catch {
        return { state: "invalid" };
    }

    return HIDDEN_CHARACTER.test(text) ? { state: "invalid" } : { hash: createHash("sha256").update(read.bytes).digest("hex"), state: "ok", text };
};
