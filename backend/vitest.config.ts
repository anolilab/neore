import { fileURLToPath } from "node:url";

import { configDefaults, defineConfig } from "vitest/config";

import { localLimits } from "../scripts/vitest/local-limits";
import { timeSharding } from "../scripts/vitest/time-sharding";

/**
 * The backend ran on Vitest defaults until it needed a stand-in for
 * `cloudflare:workers` (a workerd built-in Node cannot resolve), and then a
 * harness that matches production's `ctx.db` (`test/setup-harness.ts`).
 * Everything else is deliberately left at the default.
 *
 * Files in {@link SERIAL_FILES} seed fixtures large enough that they exceed the
 * hook timeout when they share the machine with the rest of the suite. They run
 * alone, after the parallel group has finished (`sequence.groupOrder`).
 */
// `browser/gdpr.test.ts` writes and reads 40 MB of typed actions to pass the transaction's 32 MiB read limit. `acp/remote.test.ts` forks chats
// of more than 1,024 rows and of 1.9 MB rows, and `acp/switch.test.ts` walks a history past the divider search's 3,000-row bound.
// `agent/branches.test.ts` reads rows of up to 2 MB through the fork-end walk (one of its tests passed 5 s on CI), and `memory/import.test.ts`
// and `memory/organization-scope.test.ts` seed more rows than their read windows hold (one test of `import` passed 5 s on CI).
// `acp/lib/blank-secrets.test.ts` reads up to the blanker's whole decoding budget, 8 s a case alone with coverage on, past 20 s beside the rest.
const SERIAL_FILES = [
    "lunora/acp/lib/blank-secrets.test.ts",
    "lunora/acp/remote.test.ts",
    "lunora/acp/switch.test.ts",
    "lunora/admin/shard-footprint.test.ts",
    "lunora/agent/branches.test.ts",
    "lunora/browser/gdpr.test.ts",
    "lunora/memory/import.test.ts",
    "lunora/memory/organization-scope.test.ts",
];

/**
 * Tests that pass alone and fail only when the whole suite shares the machine (timing, or fixtures that compete for CPU). They run in
 * their own project with two retries: a retry that passes is reported as flaky, so the flakiness stays visible, and a test that fails on
 * every attempt still fails the run. Move a file out of this list once its cause is fixed.
 */
const QUARANTINED_FILES = ["lunora/chat/lib/approval-reminder.test.ts", "lunora/chat/lib/link-preview.test.ts"];

export default defineConfig({
    resolve: {
        alias: {
            // `fileURLToPath`, not `.pathname`: the latter yields "/C:/…" on Windows.
            "cloudflare:sockets": fileURLToPath(new URL("test/stubs/cloudflare-sockets.ts", import.meta.url)),
            "cloudflare:workers": fileURLToPath(new URL("test/stubs/cloudflare-workers.ts", import.meta.url)),
        },
    },
    test: {
        ...timeSharding(import.meta.url),
        ...localLimits(),
        projects: [
            {
                extends: true,
                test: {
                    exclude: [...configDefaults.exclude, ...SERIAL_FILES, ...QUARANTINED_FILES],
                    name: "parallel",
                    sequence: { groupOrder: 1 },
                },
            },
            {
                extends: true,
                test: {
                    include: QUARANTINED_FILES,
                    name: "quarantined",
                    retry: 2,
                    sequence: { groupOrder: 1 },
                },
            },
            {
                extends: true,
                test: {
                    fileParallelism: false,
                    include: SERIAL_FILES,
                    name: "serial",
                    sequence: { groupOrder: 2 },
                },
            },
        ],
        setupFiles: ["test/setup-harness.ts"],
        // Vitest's 5 seconds cut off the slowest tests: in CI with coverage on, and on a developer's computer that runs several suites at once.
        testTimeout: 20_000,
    },
});
