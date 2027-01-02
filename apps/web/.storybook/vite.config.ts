import { join } from "node:path";

import { lingui } from "@lingui/vite-plugin";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vite";
import svgr from "vite-plugin-svgr";

const appRoot = join(import.meta.dirname, "..");

/**
 * Fixed origins for `lib/env.ts`. MSW answers every request to them (`src/storybook/handlers.ts`),
 * so nothing here is reached over the network. Vite's `loadEnv` reads prefixed vars from `process.env`.
 */
const STORYBOOK_ENV = {
    VITE_LLM_GATEWAY_URL: "https://gateway.storybook.test",
    VITE_LUNORA_URL: "https://lunora.storybook.test",
    VITE_SITE_URL: "https://app.storybook.test",
} as const;

Object.assign(process.env, STORYBOOK_ENV);

const mock = (file: string): string => join(import.meta.dirname, "mocks", file);

/**
 * Modules that only work inside a TanStack Start server, swapped for `./mocks`. Matched on the
 * RESOLVED path, so `@/lib/...` and relative imports are both caught, and the dependency scan
 * sees the mock too (it would otherwise try to bundle Start's server entry and fail).
 */
const SERVER_MODULES: ReadonlyArray<[suffix: string, replacement: string]> = [
    ["/src/lib/auth/server-functions.ts", mock("server-functions.ts")],
    ["/src/lib/posthog/client-state.ts", mock("posthog-client-state.ts")],
];

const PACKAGE_MOCKS: Readonly<Record<string, string>> = {
    "@tanstack/react-start": mock("react-start.ts"),
    "@tanstack/react-start/server": mock("react-start-server.ts"),
    "next-themes": mock("next-themes.tsx"),
};

const mockServerModules = (): Plugin => {
    return {
        enforce: "pre",
        name: "storybook-mock-server-modules",
        async resolveId(source, importer, options) {
            const packageMock = PACKAGE_MOCKS[source];

            if (packageMock) {
                return packageMock;
            }

            const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
            const match = resolved && SERVER_MODULES.find(([suffix]) => resolved.id.endsWith(suffix));

            return match ? match[1] : resolved;
        },
    };
};

/**
 * Storybook's Vite config. A subset of `../vite.config.ts`: the plugins that turn
 * the source into a page (Lingui, the macro + React Compiler, Tailwind, SVGR),
 * none of the ones that turn it into a Worker (`tanstackStart`, `cloudflare`, mdx).
 * `@storybook/react-vite` adds its own React plugin; this one carries the babel step.
 */
export default defineConfig({
    define: {
        // `lib/env.ts` spreads `process.env` into its runtime env.
        "process.env": "{}",
    },
    optimizeDeps: {
        // Crawl every story up front. Left to discover deps lazily, Vite re-optimizes and
        // reloads mid-run, which fails whatever tests were in flight (the Vitest run in CI).
        entries: [".storybook/preview.tsx", "src/**/*.stories.tsx", "../../packages/ui/src/**/*.stories.tsx", "../../packages/chat-ui/src/**/*.stories.tsx"],
        exclude: ["@lingui/react/macro", "@lingui/core/macro", "@silvia-odwyer/photon"],
        // Reached only from Storybook's own runtime or a lazy import, which the crawl misses. When a
        // run logs "dependencies optimized: <name>" and then reloads, add <name> here. `storybook/internal/*`: what
        // addon-vitest's setup file imports (`setup-file-with-project-annotations.js`) beside the `storybook/preview-api` it
        // pins itself; found only when the first story loads, each re-optimized and reloaded under the tests in flight
        // ("Failed to fetch dynamically imported module" on that setup file).
        include: [
            // The marks of the coding agents in the chat list (`agent-mark.tsx`).
            "@lobehub/icons/es/Amp/components/Mono",
            "@lobehub/icons/es/Claude/components/Mono",
            "@lobehub/icons/es/Codex/components/Mono",
            "@lobehub/icons/es/Cursor/components/Mono",
            "@lobehub/icons/es/Gemini/components/Mono",
            "@lobehub/icons/es/GithubCopilot/components/Mono",
            "@lobehub/icons/es/Goose/components/Mono",
            "@lobehub/icons/es/Grok/components/Mono",
            "@lobehub/icons/es/OpenCode/components/Mono",
            "@lobehub/icons/es/Pi/components/Mono",
            "@lobehub/icons/es/Qwen/components/Mono",
            "@neore/ui > @rive-app/react-webgl2",
            "@neore/ui > @tanstack/react-table",
            "@neore/ui > embla-carousel-react",
            "@neore/ui > react-day-picker",
            "@neore/ui > recharts",
            "@neore/ui > tokenlens",
            "@onboardjs/posthog-plugin",
            "@onboardjs/react",
            "@xyflow/react",
            "axe-core",
            "msw",
            "msw/browser",
            "storybook/internal/channels",
            "storybook/internal/preview-api",
            "storybook/test",
        ],
    },
    server: {
        // The phone's menu is a chunk of its own over the whole thread list (`rail-frame.tsx`). The dev server compiles a module when
        // it is first asked for, and this graph took 22 s on a loaded machine: a phone story that taps the menu button drew no sheet
        // within its wait, although the tap was right. Compiled as the server starts, the first import takes about a second. The app's
        // own Vite config records that a warmed client file can park on the dependency optimizer and hang its page; here the
        // optimizer crawls every story first (`optimizeDeps.entries`), and the runs with this entry ended normally.
        warmup: { clientFiles: ["./src/features/layout/components/phone-menu.tsx"] },
    },
    plugins: [
        mockServerModules(),
        lingui(),
        babel({
            plugins: ["@lingui/babel-plugin-lingui-macro"],
            presets: [reactCompilerPreset({ target: "19" })],
        }),
        tailwindcss(),
        svgr(),
        react(),
    ],
    resolve: {
        alias: {
            "@": join(appRoot, "src"),
            "@ui": join(appRoot, "../../packages/ui/src"),
            "~": join(appRoot, "src"),
        },
        // `@lunora/react` resolves under several peer variants (the app, `@neore/client-runtime`, the backend's studio): a
        // production build keeps each as its own module, so a provider and its hook can read two different contexts.
        dedupe: ["react", "react-dom", "react/jsx-runtime", "@lunora/react"],
    },
    root: appRoot,
});
