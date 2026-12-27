import { defineConfig } from "vitest/config";

import { localLimits } from "../../scripts/vitest/local-limits";
import { timeSharding } from "../../scripts/vitest/time-sharding";

export default defineConfig({
    test: {
        ...timeSharding(import.meta.url),
        ...localLimits(),
        globals: true,
        include: ["src/**/*.{test,spec}.{ts,tsx}"],
    },
});
