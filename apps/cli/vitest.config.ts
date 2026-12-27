import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { localLimits } from "../../scripts/vitest/local-limits";

// The CLI bundles `@neore/ai` (`dist` is built by packem), but its tests read the pure parser from source, so
// `pnpm --filter @neore/cli test` runs on a fresh checkout without building the package first.
export default defineConfig({
    resolve: {
        alias: {
            "@neore/ai/organization-policy": fileURLToPath(new URL("../../packages/ai/src/organization-policy/index.ts", import.meta.url)),
        },
    },
    test: {
        ...localLimits(),
        // `code/tui/app.test.ts` runs the real program on a pseudo-terminal: it waits for what is on the screen, never for a time,
        // and a busy machine takes its time to start one.
        hookTimeout: 60_000,
        testTimeout: 30_000,
    },
});
