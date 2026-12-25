import { defineConfig } from "vitest/config";

import { timeSharding } from "../../scripts/vitest/time-sharding";

export default defineConfig({
    test: {
        ...timeSharding(import.meta.url),
        include: ["src/**/*.test.ts"],
        // Most files here run real git, node or a pty: on a busy computer one test takes longer than the default 5 seconds.
        testTimeout: 30_000,
    },
});
