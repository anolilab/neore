/**
 * The catalogue of error codes (`error-codes.ts`) and the texts of the web app agree.
 *
 * Five rules, each failing on its own:
 *
 * 1. Every code of the catalogue has a text in the web app's table (`MESSAGES` in
 *    `apps/web/src/features/auth/lib/error-messages.ts`) or stands in {@link INTERNAL_FALLS_BACK_TO_GENERAL_TEXT} with the reason the web app
 *    never shows it by code. A code in neither shows "Request failed". A new code is decided here, in the commit that adds it.
 * 2. That list stays true: each of its codes is still in the catalogue, still has no web text, and has a reason.
 * 3. A code the list gives as {@link NOT_THROWN} is named by no function: the moment one throws it, it gets a web text and leaves the list.
 * 4. A literal code of `new LunoraError("CODE", ...)` is a code of the catalogue or of Lunora's standard set (`ERROR_CATALOG` of
 *    `lunorash/errors`). Every non-test file under `lunora/` is read, internal-only paths included: whether a path is reachable from
 *    a client is not visible in the syntax (a helper is shared by public and internal handlers), and a code a client can never see is
 *    still a code somebody greps for, so it belongs in the catalogue. A code held in a constant, a parameter or a template is not
 *    read (it is not literal); neither is `data.code`, which each feature declares and words by itself.
 * 5. A literal `code` of a better-auth `new APIError(status, { code: "CODE" })` has a text in the web app's table: better-auth's
 *    answers reach the web app through that table alone.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { ERROR_CATALOG } from "lunorash/errors";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { ERROR_CODES } from "./error-codes";

const LUNORA_ROOT = path.resolve(import.meta.dirname, "..");
const WEB_TABLE = path.resolve(import.meta.dirname, "../../../apps/web/src/features/auth/lib/error-messages.ts");

/** Declared and thrown by no function: only its English sentence in `ERROR_MESSAGES` exists. */
const NOT_THROWN = "Declared, thrown by no function: only its sentence in ERROR_MESSAGES exists. Whoever first throws it as a code gives it a web text.";
/** Used for its sentence only: the refusal travels under a standard code, with this sentence as its message. */
const SENTENCE_ONLY = "Only its sentence is used, as the message of a refusal under a standard code; the code itself is never sent.";

/**
 * The codes of the catalogue the web app has no text for, and why. The web app shows what the server wrote, or its general
 * "Request failed", for these. A code is out of this list the moment the web app gets a text for it.
 */
const INTERNAL_FALLS_BACK_TO_GENERAL_TEXT: Readonly<Record<string, string>> = {
    CHAT_NOT_FOUND: NOT_THROWN,
    CONNECTION_FAILED: NOT_THROWN,
    CONNECTION_NOT_FOUND: NOT_THROWN,
    CONNECTION_TIMEOUT: NOT_THROWN,
    CONNECTOR_AUTH_FAILED: NOT_THROWN,
    CONNECTOR_NOT_FOUND: NOT_THROWN,
    CONNECTOR_NOT_SUPPORTED: NOT_THROWN,
    DAILY_LIMIT_REACHED: NOT_THROWN,
    FILE_NOT_FOUND: NOT_THROWN,
    FILE_TOO_LARGE: SENTENCE_ONLY,
    INVALID_INPUT:
        'Sent as the standard code of refusals that carry their own sentence (`new LunoraError("INVALID_INPUT", sentence)`): the web app shows that sentence.',
    MESSAGE_NOT_FOUND: NOT_THROWN,
    MISSING_REQUIRED_FIELD: NOT_THROWN,
    MONTHLY_LIMIT_REACHED: NOT_THROWN,
    NOT_AUTHENTICATED: SENTENCE_ONLY,
    PREMIUM_LIMIT_REACHED: NOT_THROWN,
    PREMIUM_MODEL_ACCESS_DENIED: NOT_THROWN,
    PROMPT_LIMIT_REACHED:
        "Thrown with `data.code`; the prompt screens (`prompt-list.tsx`, `prompts-sidebar-tab.tsx`) read it and show their own translated upgrade toast.",
    PROVIDER_STREAM_AUTH_ERROR: NOT_THROWN,
    PROVIDER_STREAM_INSUFFICIENT_BALANCE: NOT_THROWN,
    PROVIDER_STREAM_QUOTA_EXCEEDED: NOT_THROWN,
    PROVIDER_STREAM_RATE_LIMIT: NOT_THROWN,
    PROVIDER_STREAM_RESOURCE_EXHAUSTED: NOT_THROWN,
    PROVIDER_STREAM_THROTTLED: NOT_THROWN,
    PROVIDER_STREAM_TIMEOUT: NOT_THROWN,
    REDACTED_CONTENT: NOT_THROWN,
    THREAD_NOT_FOUND:
        "Sent as the `code` of the chat route's 404 (`chat/http.ts`) for the mobile app, which reads it (`isThreadRefusal`); the web app does not call that route.",
    TIMEOUT: "The abort reason of a title request that ran past its deadline: caught inside the action (`titleDispatchGateway`), never thrown to a client.",
    UNAUTHORIZED:
        "The standard code of every refused call, which the web app shows with its general sentence: its server message is a bare status name, which `getLocalizedError` drops.",
    UNSUPPORTED_FILE_TYPE: SENTENCE_ONLY,
    UNSUPPORTED_MODEL: NOT_THROWN,
    UNSUPPORTED_OPERATION: NOT_THROWN,
    UPLOAD_FAILED: NOT_THROWN,
    USER_KEY_REQUIRED: NOT_THROWN,
};

/** The keys of the web app's table: `MESSAGES` in `error-messages.ts`, one per line, as `    CODE: msg...` or the shorthand `    CODE,`. */
const webTextCodes = (): Set<string> => {
    const source = readFileSync(WEB_TABLE, "utf8");
    const table = source.slice(source.indexOf("const MESSAGES"), source.indexOf("\n};", source.indexOf("const MESSAGES")));

    return new Set([...table.matchAll(/^ {4}([A-Z][A-Z0-9_]*)[,:]/gmu)].map((match) => match[1] as string));
};

const SOURCE_FILE = /\.tsx?$/u;
const TEST_FILE = /\.test\.tsx?$/u;

/** Every non-test source file under `lunora/`, generated code left out. */
const sourceFiles = (directory = LUNORA_ROOT): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            return entry.name === "_generated" || entry.name === "node_modules" ? [] : sourceFiles(file);
        }

        return SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name) ? [file] : [];
    });

interface Site {
    readonly code: string;
    readonly where: string;
}

/** The string literals an expression can take as a code: itself, or the branches of `a ? "X" : "Y"`. */
const literalsOf = (node: ts.Expression | undefined): string[] => {
    if (node === undefined) {
        return [];
    }

    if (ts.isStringLiteralLike(node)) {
        return [node.text];
    }

    if (ts.isConditionalExpression(node)) {
        return [...literalsOf(node.whenTrue), ...literalsOf(node.whenFalse)];
    }

    return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ? literalsOf(node.expression) : [];
};

/** The literal codes `new LunoraError(code, ...)` takes, and the `code` of each literal `new APIError(status, { code })`. */
const codesOfSource = (text: string, name: string): { apiErrors: Site[]; lunoraErrors: Site[] } => {
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    const apiErrors: Site[] = [];
    const lunoraErrors: Site[] = [];
    const where = (node: ts.Node): string => `${name}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`;
    const visit = (node: ts.Node): void => {
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
            const [first, second] = node.arguments ?? [];

            if (node.expression.text === "LunoraError") {
                lunoraErrors.push(
                    ...literalsOf(first).map((code) => {
                        return { code, where: where(node) };
                    }),
                );
            }

            if (node.expression.text === "APIError" && second !== undefined && ts.isObjectLiteralExpression(second)) {
                for (const property of second.properties) {
                    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "code") {
                        apiErrors.push(
                            ...literalsOf(property.initializer).map((code) => {
                                return { code, where: where(node) };
                            }),
                        );
                    }
                }
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(source);

    return { apiErrors, lunoraErrors };
};

const sitesOfBackend = (): { apiErrors: Site[]; lunoraErrors: Site[] } => {
    const found = { apiErrors: [] as Site[], lunoraErrors: [] as Site[] };

    for (const file of sourceFiles()) {
        const sites = codesOfSource(readFileSync(file, "utf8"), path.relative(LUNORA_ROOT, file));

        found.apiErrors.push(...sites.apiErrors);
        found.lunoraErrors.push(...sites.lunoraErrors);
    }

    return found;
};

const CATALOGUE: ReadonlyArray<string> = Object.values(ERROR_CODES);

describe("the catalogue of error codes and the web app's texts", () => {
    it("gives every code a text in the web app, or a reason in the internal list", () => {
        const texts = webTextCodes();
        const undecided = CATALOGUE.filter((code) => !texts.has(code) && INTERNAL_FALLS_BACK_TO_GENERAL_TEXT[code] === undefined);

        expect(
            undecided,
            "add a text to MESSAGES (apps/web/src/features/auth/lib/error-messages.ts), or a reason to INTERNAL_FALLS_BACK_TO_GENERAL_TEXT",
        ).toEqual([]);
    });

    it("keeps the internal list to codes of the catalogue that have no text yet, each with a reason", () => {
        const texts = webTextCodes();
        const stale = Object.entries(INTERNAL_FALLS_BACK_TO_GENERAL_TEXT).filter(
            ([code, reason]) => !CATALOGUE.includes(code) || texts.has(code) || reason.trim() === "",
        );

        expect(
            stale.map(([code]) => code),
            "left the catalogue, got a web text, or has no reason",
        ).toEqual([]);
    });

    it("finds the web app's table", () => {
        const texts = webTextCodes();

        expect(texts.size).toBeGreaterThan(80);
        expect(texts.has("TOKEN_EXPIRED")).toBe(true);
        expect(texts.has("TOO_MANY_ATTEMPTS")).toBe(true);
    });

    it("keeps a code listed as thrown by nothing unthrown", () => {
        const unthrown = Object.entries(INTERNAL_FALLS_BACK_TO_GENERAL_TEXT)
            .filter(([, reason]) => reason === NOT_THROWN)
            .map(([code]) => new RegExp(String.raw`\b${code}\b`, "u"));
        const used = sourceFiles()
            .filter((file) => path.relative(LUNORA_ROOT, file) !== path.join("lib", "error-codes.ts"))
            .filter((file) => {
                const text = readFileSync(file, "utf8");

                return unthrown.some((pattern) => pattern.test(text));
            })
            .map((file) => path.relative(LUNORA_ROOT, file));

        expect(used, "a function now names a code the list says nobody throws: give the code a web text and take it off the list").toEqual([]);
    });
});

describe("the literal codes of the backend's throws", () => {
    const { apiErrors, lunoraErrors } = sitesOfBackend();
    const known = new Set([...Object.keys(ERROR_CATALOG), ...CATALOGUE]);

    it("reads the throws of the backend", () => {
        expect(lunoraErrors.length).toBeGreaterThan(500);
        expect(apiErrors.length).toBeGreaterThan(1);
    });

    it("takes the code of a LunoraError from the catalogue or from Lunora's standard set", () => {
        const unknown = lunoraErrors.filter(({ code }) => !known.has(code)).map(({ code, where }) => `${where} ${code}`);

        expect(unknown, "add the code to lib/error-codes.ts (and a text or an internal reason), or take a standard one").toEqual([]);
    });

    it("gives the literal code of a better-auth APIError a text in the web app", () => {
        const texts = webTextCodes();
        const without = apiErrors.filter(({ code }) => !texts.has(code)).map(({ code, where }) => `${where} ${code}`);

        expect(without, "add a text to MESSAGES (apps/web/src/features/auth/lib/error-messages.ts)").toEqual([]);
    });

    it.each([
        ['throw new LunoraError("NOPE", "x");', ["NOPE"]],
        ['throw new LunoraError(flag ? "A" : "B", "x");', ["A", "B"]],
        ["throw new LunoraError(`TEMPLATE`);", ["TEMPLATE"]],
        ['throw new LunoraError(CODE, "x");', []],
        [["throw new LunoraError(`", "$", "{prefix}_X`, 'x');"].join(""), []],
        ['throw new Error("NOPE");', []],
    ])("reads the code of `%s`", (source, expected) => {
        expect(codesOfSource(source, "case.ts").lunoraErrors.map(({ code }) => code)).toEqual(expected);
    });

    it("reads the literal `code` of an APIError and no other property", () => {
        const { apiErrors: found } = codesOfSource(
            'throw new APIError("BAD_REQUEST", { code: "SSO_X", message: "m" }); throw new APIError("BAD_REQUEST", { message: "m" }); throw new APIError("BAD_REQUEST", { code: CODE });',
            "case.ts",
        );

        expect(found.map(({ code }) => code)).toEqual(["SSO_X"]);
    });
});
