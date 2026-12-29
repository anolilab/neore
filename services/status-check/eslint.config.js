import { createConfig } from "@anolilab/eslint-config";

/** @type {import("@anolilab/eslint-config").PromiseFlatConfigComposer} */
export default createConfig(
    {
        ignores: ["./eslint.config.js", "./.eslint.cache.json", "./dist/**", "./.wrangler/**"],
        vitest: false,
        typescript: {
            isTypeAware: false,
            tsconfigPath: "./tsconfig.json",
            ignoresTypeAware: ["*.json", "*.md"],
        },
    },
    {
        files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
        // The rules of the other Workers; the reasons are in `backend/eslint.config.js`.
        rules: {
            "@typescript-eslint/explicit-module-boundary-types": "off",
            "func-style": "off",
            "import/exports-last": "off",
            "import/prefer-default-export": "off",
            "n/no-unsupported-features/node-builtins": "off",
            "no-await-in-loop": "off",
            "no-plusplus": "off",
            "unicorn/no-null": "off",
            "unicorn/name-replacements": [
                "error",
                {
                    checkDefaultAndNamespaceImports: false,
                    checkShorthandImports: false,
                    checkShorthandProperties: false,
                    replacements: { args: false, db: false, env: false, params: false },
                },
            ],
            "@typescript-eslint/no-use-before-define": ["error", { classes: true, enums: true, functions: false, typedefs: false, variables: false }],
        },
    },
    {
        files: ["src/**/*.test.ts"],
        rules: {
            "import/no-extraneous-dependencies": "off",
            "unicorn/no-await-expression-member": "off",
        },
    },
);
