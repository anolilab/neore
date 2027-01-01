import { describe, expect, it } from "vitest";

import { containsSecret, mayBecomeSecret } from "./secret-redaction";

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A deterministic random-looking string, assembled at runtime so no literal in this file reads as a real credential. */
const randomLike = (length: number): string => {
    let state = 7;
    let out = "";

    for (let index = 0; index < length; index += 1) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        out += ALPHANUMERIC[(state >>> 16) % ALPHANUMERIC.length];
    }

    return out;
};

describe(mayBecomeSecret, () => {
    it.each([
        ["an sk- key", "sk-", randomLike(40)],
        ["a Stripe key", "sk_live_", randomLike(24)],
        ["a GitHub token", "ghp_", randomLike(36)],
        ["a fine-grained GitHub token", "github_pat_", randomLike(40)],
        ["a GitLab token", "glpat-", randomLike(20)],
        ["a Slack token", "xoxb-", randomLike(24)],
        ["an AWS access key id", "AKIA", "QWERTYUIOPASDFGH"],
        ["a Google API key", "AIza", randomLike(35)],
        ["a Hugging Face token", "hf_", randomLike(34)],
        ["an npm token", "npm_", randomLike(36)],
        ["a JWT", "eyJ", `${randomLike(20)}.${randomLike(30)}.${randomLike(32)}`],
        ["a value after its label", "API_KEY=", randomLike(24)],
        ["a value on the line after its label", "DB_PASSWORD=\n", "hunter22secret"],
        ["a password in a sentence", "my password is ", "hunter22secret"],
        ["a Bearer value", "Bearer ", randomLike(30)],
        ["a key block", ["-----BEGIN", " "].join(""), "PRIVATE KEY-----"],
    ])("sees %s at every length on its way, until the detector does", (_name, start, rest) => {
        const unseen = Array.from({ length: rest.length + 1 }, (_unused, length) => `here: ${start}${rest.slice(0, length)}`).filter(
            (text) => !mayBecomeSecret(text) && !containsSecret(text),
        );

        expect(unseen).toStrictEqual([]);
    });

    it("lets a finished sentence go, and a word that only looks like the start of a key", () => {
        for (const text of [
            "",
            "Hello there",
            "the sk-8 bus is late",
            "my password is expired, what now",
            "use hf_hub_download here",
            "a ghost_town",
            "task-list",
        ]) {
            expect(mayBecomeSecret(text)).toBe(false);
        }
    });
});
