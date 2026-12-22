import { describe, expect, it } from "vitest";

import { containsSecret } from "./secret-redaction";
import { removeSecretSpans, secretSpans } from "./secret-spans";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ALPHANUMERIC = `${LETTERS}0123456789`;

/** A deterministic random-looking string, assembled at runtime so no literal in this file reads as a real credential. */
const randomLike = (length: number, alphabet = ALPHANUMERIC, seed = 11): string => {
    let state = seed;
    let out = "";

    for (let index = 0; index < length; index += 1) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        out += alphabet[(state >>> 16) % alphabet.length];
    }

    return out;
};

const join = (...parts: string[]): string => parts.join("");

const PRIVATE_KEY_LABEL = join("OPENSSH ", "PRIVATE ", "KEY");

/** What people paste when they mean to share a key. Each is flagged, and each must stay flagged. */
const TRUE_POSITIVES: ReadonlyArray<[string, string]> = [
    ["an sk- key", join("sk", "-proj-", randomLike(40))],
    ["a Stripe key", join("sk", "_live_", randomLike(24))],
    ["a GitHub token", join("gh", "p_", randomLike(36))],
    ["a fine-grained GitHub token", join("github", "_pat_", randomLike(40))],
    ["a GitLab token", join("gl", "pat-", randomLike(20))],
    ["a Slack token", join("xo", "xb-", "1234567890-", randomLike(24))],
    ["an AWS access key id", join("AK", "IA", randomLike(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"))],
    ["a Google API key", join("AI", "za", randomLike(35))],
    ["a JWT", join("ey", "J", randomLike(20), ".", "eyJ", randomLike(30), ".", randomLike(32))],
    ["a long random string", randomLike(40)],
    ["a long hex secret", randomLike(64, "0123456789abcdef")],
    ["a Slack webhook", join("https://hooks.", "slack.com/services/T0", randomLike(8), "/B0", randomLike(8), "/", randomLike(24))],
    ["a Bearer header", join("Authorization: Bearer ", randomLike(12), ".x9")],
    ["an env line with a key", join("OPENAI_API_", "KEY=", "sk", "-", randomLike(40))],
    ["a curl with a key header", join('curl -H "x-api-key: ', "sk", "-ant-", randomLike(40), '" https://example.com')],
    ["a key inside a sentence", join("here is my key ", "sk", "-", randomLike(40), " please use it")],
    ["a key inside a code fence", join("```\nconst key = '", "sk", "-", randomLike(40), "';\n```")],
    ["a key in a URL query", join("https://example.com/v1?token=", "gh", "p_", randomLike(36))],
    ["a key inside quotes", join('"', "sk", "_live_", randomLike(24), '"')],
    ["a private key block", join("-----BEGIN ", PRIVATE_KEY_LABEL, "-----\n", randomLike(64), "\n", randomLike(64), "\n-----END ", PRIVATE_KEY_LABEL, "-----")],
];

/** Ordinary chat text, including the look-alikes the detector's own header promises to keep. None may be flagged. */
const FALSE_POSITIVES: ReadonlyArray<[string, string]> = [
    ["a greeting", "Hi, can you help me plan a trip to Lisbon next month?"],
    ["a question about passwords", "What is a good way to store a password hash? I use bcrypt now."],
    ["a sentence with the word password", "My password reset email never arrived, who should I ask?"],
    ["a sentence with the word token", "Each token in the prompt costs money, so keep it short."],
    ["a UUID", "The order id is 3f2b8c1e-9a4d-4e7b-8f10-5c6d7e8f9a0b in the export."],
    ["a commit hash", "The bug came in with commit 9fceb02d0ae598e95dc970b74767f19372d61af8 last week."],
    ["a short sha", "Check out a1b2c3d and compare it with main."],
    ["a code identifier", "Rename useFeatureFlagEnabledForCurrentUserSession to useFlag everywhere."],
    ["a long snake case identifier", "The column is called user_account_billing_address_postal_code_normalized."],
    ["a file path", "Open /home/alice/projects/neore/apps/web/src/features/chat/thread/composer-input.tsx and look at it."],
    ["a URL", "See https://developer.mozilla.org/en-US/docs/Web/API/Clipboard_API/Async_clipboard_API for details."],
    ["a placeholder env example", "Set process.env.OPENAI_API_KEY before you start the server."],
    ["a placeholder key", "Put your key here: YOUR_API_KEY_HERE and run the script."],
    ["an npm command", "Run pnpm install --frozen-lockfile and then pnpm build:packages."],
    ["a code sample", "const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);"],
    ["a sentence about tokens in code", "The parser turns the input into tokens before the AST step."],
    ["a date and a number", "The invoice from 2026-12-21 is 1,299.00 EUR, net 30 days."],
    ["an inline base64 image", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="],
    ["a markdown list", "- first item\n- second item\n- third item with a [link](https://example.com)"],
    ["a German sentence", "Kannst du mir bitte erklären, wie man einen Cloudflare Worker deployt?"],
];

describe("the false-positive and true-positive table", () => {
    it.each(TRUE_POSITIVES)("flags %s", (_label, text) => {
        const spans = secretSpans(text);

        expect(spans.length).toBeGreaterThan(0);
        expect(containsSecret(removeSecretSpans(text, spans))).toBe(false);
    });

    it.each(FALSE_POSITIVES)("leaves %s alone", (_label, text) => {
        expect(secretSpans(text)).toEqual([]);
    });
});

describe("secretSpans", () => {
    it("points at the key and nothing else in a sentence", () => {
        const key = join("sk", "-", randomLike(40));
        const text = `use ${key} for staging`;
        const spans = secretSpans(text);

        expect(spans).toEqual([{ end: 4 + key.length, start: 4 }]);
        expect(removeSecretSpans(text, spans)).toBe("use for staging");
    });

    it("takes two keys on one line, and the text between them with them", () => {
        const first = join("sk", "-", randomLike(40));
        const second = join("gh", "p_", randomLike(36));
        const text = `a ${first}, b ${second}`;

        expect(secretSpans(text)).toHaveLength(1);
        const removed = removeSecretSpans(text, secretSpans(text));

        expect(removed).not.toContain(first);
        expect(removed).not.toContain(second);
    });

    it("takes the line of a labelled value, not the whole message", () => {
        const text = ["Thanks for looking at this.", join("pass", "word: ", "hunter2-", randomLike(10)), "Let me know what you find."].join("\n");
        const removed = removeSecretSpans(text, secretSpans(text));

        expect(removed).toContain("Thanks for looking at this.");
        expect(removed).toContain("Let me know what you find.");
        expect(removed).not.toContain("hunter2");
    });

    it("falls back to the whole text when only the whole text is flagged", () => {
        const text = [
            "Deploy key:",
            join("-----BEGIN ", PRIVATE_KEY_LABEL, "-----"),
            randomLike(64),
            randomLike(64),
            join("-----END ", PRIVATE_KEY_LABEL, "-----"),
        ].join("\n");
        const removed = removeSecretSpans(text, secretSpans(text));

        expect(containsSecret(removed)).toBe(false);
    });

    it.each([
        ["a value the detector reads to the end of its clause", join("DB_PASS", "WORD=", "correct horse battery staple")],
        ["the same inside a sentence", join("set WIFI_PASS", "WORD=", "correct horse battery staple to the park tonight")],
        ["a quoted key holding several words", join("api_", 'key="', "correct horse battery staple", '"')],
    ])("takes all of %s", (_label, text) => {
        const removed = removeSecretSpans(text, secretSpans(text));

        for (const word of ["correct", "horse", "battery", "staple"]) {
            expect(removed).not.toContain(word);
        }
    });

    it("keeps an inline image beside a key", () => {
        const image = `data:image/png;base64,${randomLike(120)}`;
        const key = join("sk", "-", randomLike(40));
        const text = `${image} and ${key}`;
        const removed = removeSecretSpans(text, secretSpans(text));

        expect(removed).toContain(image);
        expect(removed).not.toContain(key);
    });

    it("returns nothing for a clean text", () => {
        expect(secretSpans("hello there")).toEqual([]);
        expect(secretSpans("")).toEqual([]);
    });
});

describe("removeSecretSpans", () => {
    it("leaves a draft without spans as it is", () => {
        expect(removeSecretSpans("keep  this  spacing", [])).toBe("keep  this  spacing");
    });
});
