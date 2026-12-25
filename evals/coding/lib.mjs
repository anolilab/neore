// Helpers for the TypeScript checks: they run with the working copy named by EVAL_WORKDIR.
import { pathToFileURL } from "node:url";

export const root = process.env.EVAL_WORKDIR;

if (root === undefined || root === "") {
    throw new Error("EVAL_WORKDIR is not set");
}

// The runner's nonce for this run. It is read, and taken out of the environment, before any code of the agent's is loaded.
const nonce = process.env.EVAL_NONCE ?? "";

delete process.env.EVAL_NONCE;

/** Imports a file of the working copy (Node strips the types). */
export const load = (file) => import(pathToFileURL(`${root}/${file}`).href);

/** The check's last line, after every assertion: code that exits early never prints it. */
export const pass = () => {
    process.stdout.write(`EVAL-CHECK-PASSED ${nonce}\n`);
};
