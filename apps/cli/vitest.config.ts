import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// The CLI bundles `@neore/ai` (`dist` is built by packem), but its tests read the pure parser from source, so
// `pnpm --filter @neore/cli test` runs on a fresh checkout without building the package first.
export default defineConfig({
    resolve: {
        alias: {
            "@neore/ai/organization-policy": fileURLToPath(new URL("../../packages/ai/src/organization-policy/index.ts", import.meta.url)),
        },
    },
});
