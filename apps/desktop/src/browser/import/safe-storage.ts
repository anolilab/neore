/**
 * The password a Chromium browser keeps in the system's secret store. The system asks the person before it gives it out, and its answer
 * goes straight into one key derivation: it is never kept, shown or logged.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { CookieImportError } from "./read-cookies.js";
import type { CookieSource } from "./sources.js";

/** The person may take a while to answer the system. */
const TIMEOUT_MS = 120_000;
const TRAILING_NEWLINE = /\n$/u;

type ChromiumSource = Extract<CookieSource, { kind: "chromium" }>;

const commandFor = ({ storage }: ChromiumSource, platform: NodeJS.Platform): [string, string[]] =>
    platform === "darwin"
        ? ["/usr/bin/security", ["find-generic-password", "-w", "-a", storage.mac.account, "-s", storage.mac.service]]
        : ["/usr/bin/secret-tool", ["lookup", "application", storage.linux]];

export const readSafeStorage = async (source: ChromiumSource, platform: NodeJS.Platform = process.platform): Promise<string> => {
    const [program, args] = commandFor(source, platform);
    let password: string;

    try {
        const { stdout } = await promisify(execFile)(program, args, { timeout: TIMEOUT_MS });

        password = stdout.replace(TRAILING_NEWLINE, "");
    } catch {
        // Refused, not there, or no such program: what it printed is not repeated.
        password = "";
    }

    if (password === "") {
        throw new CookieImportError(`Your system did not give out the key of ${source.label}. Nothing was imported.`);
    }

    return password;
};
