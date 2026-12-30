import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { lingui } from "@lingui/vite-plugin";
import babel from "@rolldown/plugin-babel";
import { build } from "vite";

const SOURCE = join(import.meta.dirname, "../..");
const APP = join(SOURCE, "..");

const LINGUI_MACRO_RE = /@lingui\/(?:core|react)\/macro/u;
const EXTENSION_RE = /\.tsx?$/u;

/**
 * Builds a module as for production, with the Lingui macros lowered and the real catalogues, and loads it. Vitest itself lowers no macro:
 * the other tests replace them, so they cannot see a message that is empty once compiled, or one that asks the wrong Lingui instance.
 *
 * `stubs` replaces modules: one of the app by its path under `src` without the extension, one of a package by its name. Call `remove`
 * when the tests are done.
 */
export const buildCompiled = async <T>(
    name: string,
    source: string,
    stubs: Readonly<Record<string, string>> = {},
): Promise<{ module: T; remove: () => Promise<void> }> => {
    const entry = `\0${name}.tsx`;
    const output = join(APP, "node_modules/.cache", name);

    await build({
        build: {
            emptyOutDir: true,
            minify: false,
            outDir: output,
            rolldownOptions: { input: entry, output: { entryFileNames: "entry.mjs" }, preserveEntrySignatures: "strict" },
            ssr: true,
        },
        configFile: false,
        logLevel: "error",
        mode: "production",
        plugins: [
            {
                enforce: "pre",
                load: (id) => (id === entry ? source : stubs[id.replace(`${SOURCE}/`, "").replace(EXTENSION_RE, "")]),
                name: "probe",
                resolveId: (id) => (id === entry || Object.hasOwn(stubs, id) ? id : undefined),
            },
            lingui({ failOnCompileError: true }),
            babel({
                presets: [
                    {
                        preset: () => {
                            return { plugins: ["@lingui/babel-plugin-lingui-macro"] };
                        },
                        rolldown: { filter: { code: LINGUI_MACRO_RE } },
                    },
                ],
            }),
        ],
        resolve: { alias: { "@": SOURCE } },
        root: APP,
    });

    return {
        module: (await import(pathToFileURL(join(output, "entry.mjs")).href)) as T,
        remove: async () => await rm(output, { force: true, recursive: true }),
    };
};
