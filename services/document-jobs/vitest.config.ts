import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        coverage: {
            exclude: ["src/**/*.test.ts", "src/index.ts", "src/extraction-job.ts", "src/harness.ts"],
            include: ["src/**/*.ts"],
            provider: "v8",
        },
        environment: "node",
        include: ["src/**/*.test.ts"],
    },
});
