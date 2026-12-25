/**
 * The core's credential-name rule (`device-core/src/secret_names.rs`) as the move tests' stand-ins use it. `move-secret.test.ts` holds it to the table both
 * sides read (`device-core/tests/common/secret_names.json`), and `move/addon.test.ts` holds the real addon to the same table, so the stand-in cannot drift.
 */
import { readFileSync } from "node:fs";

const FOLDERS = new Set([".aws", ".git", ".gnupg", ".ssh"]);
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"];
const PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "credentials"];
const FILES = new Set([".netrc", ".npmrc", ".pgpass"]);

/** Up to upper case and back down, as the core folds a name, so the spellings a case-insensitive volume reads as one are one. */
const folded = (name: string): string => name.toUpperCase().toLowerCase();

const isSecretName = (name: string): boolean => {
    const folding = folded(name);

    if (FOLDERS.has(folding) || FILES.has(folding)) {
        return true;
    }

    if (folding === ".env" || (folding.startsWith(".env.") && !ENV_TEMPLATES.has(folding))) {
        return true;
    }

    return EXTENSIONS.some((extension) => folding.endsWith(extension)) || PREFIXES.some((prefix) => folding.startsWith(prefix));
};

export const isSecretPath = (relativePath: string): boolean => relativePath.split("/").some((segment) => segment !== "" && isSecretName(segment));

interface SecretRow {
    path: string;
    secret: boolean;
}

/** The table both sides read (`secret_names.rs` reads it too). */
export const secretRows = JSON.parse(readFileSync(new URL("../../../../../packages/device-core/tests/common/secret_names.json", import.meta.url), "utf8")) as SecretRow[];
