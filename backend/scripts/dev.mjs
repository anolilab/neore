/**
 * Starts `lunora dev` with a ten-minute readiness wait instead of lunora's two minutes. A start with warm caches takes
 * about a minute, but a fresh checkout compiles `services/document-parser` from scratch, which takes about 6. Lunora
 * reads the wait only from LUNORA_DEV_READY_TIMEOUT_MS, and setting it here keeps the scripts working on Windows, where
 * an inline `NAME=value` in package.json does not.
 *
 * `--background` (`pnpm --filter @neore/backend run dev:background`) returns once the server answers, and fails with the end
 * of `.lunora/dev.log` when it dies first.
 *
 * Usage: node scripts/dev.mjs [lunora dev options]   (`pnpm --filter @neore/backend run dev`)
 */
import { spawnSync } from "node:child_process";

const READY_TIMEOUT_MS = "600000";

const result = spawnSync("lunora", ["dev", ...process.argv.slice(2)], {
    env: { ...process.env, LUNORA_DEV_READY_TIMEOUT_MS: process.env.LUNORA_DEV_READY_TIMEOUT_MS ?? READY_TIMEOUT_MS },
    shell: process.platform === "win32",
    stdio: "inherit",
});

if (result.error) {
    console.error(`Could not start lunora: ${result.error.message}`);
    process.exit(1);
}

if (result.signal) {
    console.error(`lunora dev was stopped by ${result.signal}.`);
    process.exit(1);
}

process.exit(result.status ?? 1);
