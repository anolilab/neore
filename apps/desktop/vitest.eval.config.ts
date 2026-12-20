import { defineConfig } from "vitest/config";

/**
 * `pnpm eval:acp:verify`: the fixture verification (`src/acp/eval/verify.eval.ts`), with no time limit: cargo's first build and the
 * slow-process tasks take a while. The default `vitest.config.ts` never matches it.
 */
export default defineConfig({
    test: {
        hookTimeout: 0,
        include: ["src/acp/eval/verify.eval.ts"],
        testTimeout: 0,
    },
});
