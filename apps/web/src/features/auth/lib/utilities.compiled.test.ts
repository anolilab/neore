// @vitest-environment node

/**
 * The words of an error as a person gets them: the module built as for production, with the Lingui macros lowered and the
 * real catalogues. The other tests replace the macros, so they cannot see a message that is empty once compiled.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { lingui } from "@lingui/vite-plugin";
import babel from "@rolldown/plugin-babel";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SOURCE = join(import.meta.dirname, "../../..");
const APP = join(SOURCE, "..");
const OUTPUT = join(APP, "node_modules/.cache/compiled-error-messages");
const ENTRY = "\0compiled-error-messages.tsx";

const LINGUI_MACRO_RE = /@lingui\/(?:core|react)\/macro/u;

const PROBE = `
    import { setupI18n } from "@lingui/core";
    import { I18nProvider } from "@lingui/react";
    import { useLingui } from "@lingui/react/macro";
    import { createElement } from "react";
    import { renderToStaticMarkup } from "react-dom/server";
    import { getLocalizedError } from "@/features/auth/lib/utilities";
    import { messages as de } from "${SOURCE}/locales/de/messages.po";
    import { messages as en } from "${SOURCE}/locales/en/messages.po";

    const Message = ({ error }) => {
        const { t } = useLingui();

        return getLocalizedError({ error, t });
    };

    export const say = (error, locale = "en") =>
        renderToStaticMarkup(createElement(I18nProvider, { i18n: setupI18n({ locale, messages: { de, en } }) }, createElement(Message, { error })));
`;

type Say = (error: unknown, locale?: "de" | "en") => string;

const built = {} as { say: Say };

beforeAll(async () => {
    await build({
        build: {
            emptyOutDir: true,
            minify: false,
            outDir: OUTPUT,
            rolldownOptions: { input: ENTRY, output: { entryFileNames: "say.mjs" }, preserveEntrySignatures: "strict" },
            ssr: true,
        },
        configFile: false,
        logLevel: "error",
        mode: "production",
        plugins: [
            { load: (id) => (id === ENTRY ? PROBE : undefined), name: "probe", resolveId: (id) => (id === ENTRY ? id : undefined) },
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

    Object.assign(built, await import(pathToFileURL(join(OUTPUT, "say.mjs")).href));
});

afterAll(async () => {
    await rm(OUTPUT, { force: true, recursive: true });
});

const GENERAL = "Something went wrong. Try again.";
const NEEDS_TEAM = "This needs an organization on the Team plan.";

/** An error as better-auth's client throws it. */
const answered = (body: { code?: string; message?: string }, status = 400) =>
    Object.assign(new Error("Bad Request"), { error: body, status, statusText: "Bad Request" });

describe("getLocalizedError, compiled", () => {
    it.each<[string, unknown, string]>([
        ["a wrong password", answered({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }), "Invalid email or password"],
        ["a code on the error itself", { code: "INVALID_OTP", message: "Invalid OTP", status: 400 }, "Invalid verification code"],
        ["a bare code", "SIGN_UP_INVITE_REQUIRED", "Sign-up needs an invitation"],
        ["a refusal of the organization plugin", answered({ code: "YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_TEAM" }), "You are not allowed to do this."],
        ["a refusal without Team", answered({ code: "TEAM_PLAN_REQUIRED" }), NEEDS_TEAM],
        ["a refusal without Team, from the backend", Object.assign(new Error("English text"), { data: { code: "TEAM_PLAN_REQUIRED" } }), NEEDS_TEAM],
        ["a bare code of a refusal without Team", "TEAM_PLAN_REQUIRED", NEEDS_TEAM],
        ["the rate limit, which has no code", answered({ message: "Too many requests." }, 429), "Too many requests. Please try again in a moment."],
        ["a code without words of ours", answered({ code: "NEW_CODE", message: "Pick another name." }), "Pick another name."],
        ["an error of the backend", Object.assign(new Error("Only the owner can do this."), { code: "FORBIDDEN" }), "Only the owner can do this."],
        ["a code without any message", answered({ code: "NEW_CODE" }), GENERAL],
        ["a bare code nobody knows", "constructor", GENERAL],
        ["an answer without a body", Object.assign(new Error("Bad Request"), { status: 400, statusText: "Bad Request" }), GENERAL],
        ["a raw code as the message", answered({ message: "SOME_RAW_CODE" }), GENERAL],
        ["a database error", new Error("D1_ERROR: no such table: user"), GENERAL],
        ["a stack", new Error("Boom\n    at run (worker.js:1:1)"), GENERAL],
        ["a failed request", new TypeError("Failed to fetch"), GENERAL],
        ["a status name", answered({ code: "UNAUTHORIZED", message: "Unauthorized" }, 401), GENERAL],
        ["an address without an account", answered({ code: "USER_NOT_FOUND", message: "User not found" }), GENERAL],
        ["nothing", undefined, GENERAL],
    ])("has words for %s", (_name, error, words) => {
        expect(built.say(error)).toBe(words);
    });

    it("does not say that an address already has an account", () => {
        const words = built.say(answered({ code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", message: "User already exists. Use another email." }, 422));

        expect(words).toContain("If you already have an account");
        expect(words).not.toContain("exists");
    });

    it("speaks the reader's language", () => {
        expect(built.say(answered({ code: "INVALID_EMAIL_OR_PASSWORD" }), "de")).toBe("E-Mail oder Passwort ist falsch");
        expect(built.say(undefined, "de")).toBe("Etwas ist schiefgelaufen. Versuche es erneut.");
    });
});
