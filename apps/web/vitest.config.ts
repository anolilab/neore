import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

import { localLimits } from "../../scripts/vitest/local-limits";
import { timeSharding } from "../../scripts/vitest/time-sharding";

export default defineConfig({
    resolve: {
        alias: {
            // Virtual in a build (`unplugin-fonts`): with it a test can import the root route.
            "unfonts.css": resolve(__dirname, "src/styles.css"),
            "@": resolve(__dirname, "src"),
            "~": resolve(__dirname, "src"),
            // `packages/ui` imports itself through this path (tsconfig `@ui/*`).
            "@ui": resolve(__dirname, "../../packages/ui/src"),
        },
    },
    test: {
        ...timeSharding(import.meta.url),
        ...localLimits(),
        environment: "jsdom",
        globals: true,
        include: ["src/**/*.{test,spec}.{ts,tsx}", "scripts/**/*.test.{ts,mjs}"],
        setupFiles: ["./vitest.setup.ts"],
        testTimeout: 10_000,
    },
});
