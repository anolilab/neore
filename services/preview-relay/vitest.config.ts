import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "node",
        // The suite starts the Workers runtime once per file.
        hookTimeout: 60_000,
        include: ["src/**/*.test.ts"],
        testTimeout: 20_000,
    },
});
