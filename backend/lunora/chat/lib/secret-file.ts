/** Reading the file `sendSecret` names out of the agent's sandbox: what may be a secret, decided before anything is stored. */
import type { Sandbox } from "e2b";

import type { SentSecretProblem } from "../tools/send-secret-constants";
import { SENT_SECRET_MAX_BYTES } from "../tools/send-secret-constants";
import { SANDBOX_OUTPUT_DIR } from "../tools/sandbox-outputs";

const LAST_LINE_BREAK = /\r?\n$/u;

export interface SecretFileSandbox {
    files: Pick<Sandbox["files"], "getInfo" | "read">;
}

export type SecretFile = { ok: false; problem: SentSecretProblem } | { ok: true; value: string };

const refused = (problem: SentSecretProblem): SecretFile => {
    return { ok: false, problem };
};

/**
 * The text of the file at `path`. A link is refused (it can point at a file the agent never meant), and so is the output folder,
 * whose files are attached to the chat. One line break at the end goes, as `echo` and `openssl` write one that is no part of the secret.
 */
export const readSecretFile = async (sandbox: SecretFileSandbox, path: string): Promise<SecretFile> => {
    if (path === SANDBOX_OUTPUT_DIR || path.startsWith(`${SANDBOX_OUTPUT_DIR}/`)) {
        return refused("output_folder");
    }

    const info = await sandbox.files.getInfo(path).catch((error: unknown) => {
        // E2B's names for a missing path; a sandbox that is gone has a name of its own and is thrown on.
        if (error instanceof Error && (error.name === "FileNotFoundError" || error.name === "NotFoundError")) {
            return undefined;
        }

        throw error;
    });

    if (info === undefined) {
        return refused("missing");
    }

    if (info.type !== "file" || info.symlinkTarget) {
        return refused("not_a_file");
    }

    if (info.size > SENT_SECRET_MAX_BYTES) {
        return refused("too_large");
    }

    const bytes = await sandbox.files.read(path, { format: "bytes" });

    // Read again: the file can have grown since its size was asked for.
    if (bytes.length > SENT_SECRET_MAX_BYTES) {
        return refused("too_large");
    }

    let text: string;

    try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return refused("not_text");
    }

    if (text.includes("\0")) {
        return refused("not_text");
    }

    const isOneLine = text.indexOf("\n") === text.length - 1;
    const value = isOneLine ? text.replace(LAST_LINE_BREAK, "") : text;

    return value.trim() === "" ? refused("empty") : { ok: true, value };
};
