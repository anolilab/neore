import { defineConfig } from "vitest/config";

import { localLimits } from "../../scripts/vitest/local-limits";
import { timeSharding } from "../../scripts/vitest/time-sharding";

export default defineConfig({
    test: {
        ...timeSharding(import.meta.url),
        ...localLimits(),
        // `expect.poll` waits for the same git, node and pty as the tests below: its default is one second. It ends before the test does, so
        // what never comes is still named.
        expect: { poll: { timeout: 20_000 } },
        include: ["src/**/*.test.ts"],
        // Most files here run real git, node or a pty: on a busy computer one test takes longer than the default 5 seconds.
        testTimeout: 30_000,
    },
});
