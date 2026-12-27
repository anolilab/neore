/** Reads a checkout's `.neore/setup`: the text the person is shown and the hash their approval names, from one read. */
import { createHash } from "node:crypto";

import type { HookFs } from "../hooks/fs";
import { nodeHookFs } from "../hooks/fs";

export const SETUP_PATH = ".neore/setup";
/** What the window can show whole: a longer script is never run. */
export const MAX_SETUP_BYTES = 64 * 1024;

export type SetupScript = { hash: string; state: "ok"; text: string } | { state: "invalid" } | { state: "none" };

/** A control or text-direction character other than tab and line ends would make what the person reads differ from what runs. */
const HIDDEN_CHARACTER = /[^\P{Cc}\t\n\r]|\p{Bidi_Control}/u;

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
        text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    } catch {
        return { state: "invalid" };
    }

    return HIDDEN_CHARACTER.test(text) ? { state: "invalid" } : { hash: createHash("sha256").update(read.bytes).digest("hex"), state: "ok", text };
};
