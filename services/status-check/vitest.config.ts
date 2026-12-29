import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        coverage: {
            exclude: ["src/**/*.test.ts", "src/index.ts"],
            include: ["src/**/*.ts"],
            provider: "v8",
        },
        environment: "node",
        // `tick.test.ts` starts the Workers runtime once, for a real D1.
        hookTimeout: 60_000,
        include: ["src/**/*.test.ts"],
        testTimeout: 20_000,
    },
});
