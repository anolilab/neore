import { createConfig } from "@anolilab/eslint-config";

/**
 * `packages/client-runtime` had no eslint config and no `lint:eslint` script, so it was left out of the lint run: `eslint .` resolved up to the
 * repo-root `eslint.config.mjs`, which registers no TypeScript parser, and a file with `import type` failed to parse instead of being linted.
 *
 * @type {import("@anolilab/eslint-config").PromiseFlatConfigComposer}
 */
export default createConfig(
    {
        ignores: ["./eslint.config.js", "./.eslint.cache.json", "./dist/**"],
        react: false,
        typescript: {
            ignoresTypeAware: ["*.json", "*.md"],
            isTypeAware: false,
            tsconfigPath: "./tsconfig.json",
        },
        vitest: false,
    },
    {
        // Source files only: `files: ["**/*"]` also matches `package.json` and `tsconfig.json`, which eslint parses as `jsonc/x`, and naming a
        // JS-only rule for an unsupported language is a hard error.
        files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
        rules: {
            // The calibration `packages/ai` and `backend/` settled on (their configs carry the reasoning). The four at `warn` are judgement
            // calls, not defects: a non-null assertion, an `any`, a complex function and a string that looks like a secret.
            "@typescript-eslint/explicit-member-accessibility": "off",
            "@typescript-eslint/explicit-module-boundary-types": "off",
            "@typescript-eslint/no-explicit-any": "warn",
            "@typescript-eslint/no-non-null-assertion": "warn",
            "@typescript-eslint/no-restricted-types": "warn",
            "antfu/if-newline": "off",
            "class-methods-use-this": "off",
            "func-style": "off",
            "import/exports-last": "off",
            "import/no-namespace": ["error", { ignore: ["zod"] }],
            "import/prefer-default-export": "off",
            "jsdoc/check-indentation": "off",
            "jsdoc/text-escaping": "off",
            "n/no-unsupported-features/node-builtins": "off",
            "no-await-in-loop": "off",
            "no-secrets/no-secrets": "warn",
            "no-underscore-dangle": "off",
            "no-void": ["error", { allowAsStatement: true }],
            "sonarjs/cognitive-complexity": "warn",
            "unicorn/consistent-boolean-name": "off",
            "unicorn/max-nested-calls": ["error", { max: 9 }],
            "unicorn/no-break-in-nested-loop": "off",
            "unicorn/no-null": "off",
            "unicorn/prefer-await": "off",
            "unicorn/prefer-simple-condition-first": "warn",
            // What a computer answers may gain a field before this app knows it (`apps/web` turns it off too).
            "zod/prefer-strict-object": "off",
        },
    },
    {
        files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
        rules: {
            // Helpers below their use sites are the shape here; the hazard the rule guards is a `const` read in its TDZ, and these are called later.
            "@typescript-eslint/no-use-before-define": ["error", { classes: true, enums: true, functions: false, typedefs: false, variables: false }],
            // `tsconfig.base.json` sets `lib` to ES2023, and `Iterator.prototype.toArray()` is ES2025, so obeying this rule does not compile.
            "unicorn/prefer-iterator-to-array": "off",
            // `globalThis.addEventListener` is the one spelling the other two rules about it leave alone (`packages/ui` says why).
            "unicorn/no-unnecessary-global-this": "off",
        },
    },
    {
        // Public members first, then the private ones they use: the reading order of these two classes.
        files: ["src/live-queries.ts", "src/live-query-entry.ts"],
        rules: {
            "unicorn/consistent-class-member-order": "off",
        },
    },
    {
        // These tests hand the code a plain `http://` address to see it refused; rewriting it to `https://` makes them test nothing.
        files: ["src/agent-sign-in.test.ts"],
        rules: {
            "unicorn/prefer-https": "off",
        },
    },
    {
        files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
        rules: {
            // oxfmt owns formatting in this repo (`lint:oxfmt`, and on commit). These rules disagree with its output, so "fixing" one means writing
            // code oxfmt reformats straight back; `packages/chat-ui` turns the same ones off.
            "@stylistic/indent": "off",
            "@stylistic/indent-binary-ops": "off",
            "@stylistic/max-statements-per-line": "off",
            "@stylistic/multiline-ternary": "off",
            "@stylistic/no-extra-parens": "off",
            "@stylistic/operator-linebreak": "off",
            "@stylistic/quotes": "off",
            "no-confusing-arrow": "off",
        },
    },
);
