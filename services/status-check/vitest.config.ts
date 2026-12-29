import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "node",
        // `tick.test.ts` starts the Workers runtime once, for a real D1.
        hookTimeout: 60_000,
        include: ["src/**/*.test.ts"],
        testTimeout: 20_000,
    },
});
