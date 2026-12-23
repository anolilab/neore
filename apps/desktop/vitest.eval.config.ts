import { defineConfig } from "vitest/config";

/**
 * The eval's own tests, with no time limit: cargo's first build, the slow-process tasks and a real agent's first start take a while. The
 * default `vitest.config.ts` never matches them. Each has its own command, which names its file:
 * - `pnpm eval:acp:verify`: the fixture verification (`src/acp/eval/verify.eval.ts`); it needs the toolchains of the checks.
 * - `pnpm eval:acp:first-party`: the first-party start path (`src/acp/eval/first-party.eval.ts`); it needs the device-core addon and a host bundle.
 */
export default defineConfig({
    test: {
        hookTimeout: 0,
        include: ["src/acp/eval/verify.eval.ts", "src/acp/eval/first-party.eval.ts"],
        testTimeout: 0,
    },
});
