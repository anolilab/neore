/**
 * Runs the memory scope check after a staging deploy (`deploy.yml`, after the data migrations): it proves the account's
 * memory vectors are keyed and that a query filtered on the key works, before retrieval relies on the filter
 * (`scripts/memory-scope-check.ts`).
 *
 * Reads `BACKEND_URL`, `LUNORA_ADMIN_TOKEN`, and the account it checks: `MEMORY_SCOPE_CHECK_EMAIL` when set, else the first
 * address of `ADMIN_EMAILS` (the deploy's `ADMIN`, accounts the staging seed invites). With neither it skips with a notice.
 * The run log is public: no address, the token or the account's id ever reach it.
 *
 * Run: pnpm exec tsx scripts/run-memory-scope-check.ts
 */
import { setTimeout as sleep } from "node:timers/promises";

import { runMemoryScopeCheck, scopeCheckEmail } from "./memory-scope-check";

/** One call runs up to 200 walk steps and six probe tries, 2 s apart. */
const CALL_TIMEOUT_MS = 5 * 60_000;

const backendUrl = process.env.BACKEND_URL ?? "";
const adminBearer = process.env.LUNORA_ADMIN_TOKEN;
const email = scopeCheckEmail(process.env.MEMORY_SCOPE_CHECK_EMAIL, process.env.ADMIN_EMAILS);

if (email === undefined) {
    console.log("::notice::Neither MEMORY_SCOPE_CHECK_EMAIL nor ADMIN names an account for this environment: the memory scope check is skipped");
    process.exit(0);
}

if (backendUrl === "" || !adminBearer) {
    console.error("::error::BACKEND_URL and LUNORA_ADMIN_TOKEN must both be set");
    process.exit(1);
}

const outcome = await runMemoryScopeCheck({
    call: async () => {
        const response = await fetch(new URL("/admin/memory-vector-scope-check", backendUrl), {
            body: JSON.stringify({ email }),
            headers: { authorization: `Bearer ${adminBearer}`, "content-type": "application/json" },
            method: "POST",
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
        const text = await response.text();
        let body: unknown;

        try {
            body = JSON.parse(text);
        } catch {
            body = undefined;
        }

        return { body, status: response.status };
    },
    sleep: async (milliseconds) => {
        await sleep(milliseconds);
    },
});

for (const line of outcome.lines) {
    console.log(line);
}

process.exit(outcome.exitCode);
