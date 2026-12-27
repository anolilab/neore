import { describe, expect, it } from "vitest";

import {
    guessSecretProvider,
    holdSecrets,
    offeredSecret,
    secretToken,
    secretTokenIds,
    secretTokenParts,
    settleSecretToken,
    withSecretLine,
} from "./held-secrets";
import { redactSecrets } from "./secret-redaction";

const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A deterministic generator, so ids and the assembled look-alike keys are the same on each run. */
const generator = (seed: number): (() => number) => {
    let state = seed;

    return () => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

        return state / 2_147_483_648;
    };
};

const key = (seed: number, ...prefix: string[]): string => {
    const random = generator(seed);

    return prefix.join("") + Array.from({ length: 40 }, () => LETTERS[Math.floor(random() * LETTERS.length)]).join("");
};

const OPENAI = key(3, "sk", "-");
const GITHUB = key(5, "gh", "p_");
const BEARER = ["Bear", "er abcdefgh12345678xx"].join("");
const BLOCK_LABEL = ["OPENSSH ", "PRIVATE ", "KEY"].join("");
const KEY_BLOCK = [`-----BEGIN ${BLOCK_LABEL}-----`, key(7) + key(8), key(9) + key(10), `-----END ${BLOCK_LABEL}-----`].join("\n");

const JOINED_LABELS = /^AUTH_TOKEN: \[secret-\w{4}\];token: \[secret-\w{4}\]$/u;
const LABEL = ["pass", "word: "].join("");
const CONNECTION = ["Server=db", ["Pass", "word=hunter22"].join(""), "Database=prod"].join(";");

/** A labelled value, assembled at runtime so no literal here reads as a credential. */
const labelled = (value: string): string => ["DB_PASS", `WORD=${value}`].join("");

const hold = (text: string, options: { before?: string; settled?: string[]; takenIds?: string[] } = {}) =>
    holdSecrets(text, { random: generator(1), ...options });

describe("holdSecrets", () => {
    it.each([
        ["a key in a sentence", `use ${OPENAI} for staging`, [OPENAI]],
        ["two keys on one line", `${OPENAI} ${GITHUB}`, [OPENAI, GITHUB]],
        ["two keys with text between them", `openai ${OPENAI} and github ${GITHUB} please`, [OPENAI, GITHUB]],
        ["an env file", `# keys\nOPENAI_API_KEY=${OPENAI}\nPORT=3000\nGITHUB_TOKEN="${GITHUB}"\n`, [OPENAI, GITHUB]],
        ["the same key twice", `${OPENAI}\n${OPENAI}`, [OPENAI]],
        ["a key block and a key beside it", `${KEY_BLOCK}\nand ${OPENAI}`, [KEY_BLOCK, OPENAI]],
        ["a labelled password before a key", `DB_PASSWORD=hunter22 OPENAI_API_KEY=${OPENAI}`, ["hunter22", OPENAI]],
        ["two values only their labels make secret", "DB_PASSWORD=hunter22 API_TOKEN=abc123xyz", ["hunter22", "abc123xyz"]],
        ["a password and a key in a sentence", `my password is hunter22 and my key is ${OPENAI}`, ["hunter22", OPENAI]],
        ["spaced JSON", `{ "db_password": "hunter22", "api_key": "${OPENAI}" }`, ["hunter22", OPENAI]],
        ["compact JSON", `{"password":"hunter22","api_key":"${OPENAI}"}`, ["hunter22", OPENAI]],
        ["a quoted value over two lines", labelled('"alpha1x\nbeta2ysecret"'), ["alpha1x\nbeta2ysecret"]],
        ["a value on the line after its label", `{"password":"abc123xyz","api_key":"${OPENAI}"}\nDB_PASSWORD=\nhunter22x`, ["abc123xyz", OPENAI, "hunter22x"]],
        ["a header in a command", `curl -H "Authorization: ${BEARER}" https://x.example`, [BEARER]],
        ["a value before a comma", "secret: hunter22x, and more", ["hunter22x"]],
        ["a value that also stands elsewhere", `${labelled("Tr0ub4dorX")}\nDATABASE_URL=postgres://user:Tr0ub4dorX@host/db`, ["Tr0ub4dorX"]],
        ["a quoted value with an escaped quote", String.raw`{"db_password": "Kd8\"],vR2!mmQ7x"}`, [String.raw`Kd8\"],vR2!mmQ7x`]],
        ["a labelled password", "db password: hunter22secret", ["hunter22secret"]],
    ])("takes each secret out of %s, and puts it back exactly", (_name, text, values) => {
        const { held, text: safe } = hold(text);

        expect(held.map((secret) => secret.value)).toEqual(values);
        expect(secretTokenIds(safe)).toEqual(held.map((secret) => secret.id));
        expect(values.every((value) => !safe.includes(value))).toBe(true);

        let restored = safe;

        for (const secret of held) {
            restored = settleSecretToken(restored, secret.id, secret.value);
        }

        expect(restored).toBe(text);
    });

    it("leaves a text with no secret as it is", () => {
        expect(hold("PORT=3000 and nothing else")).toEqual({ held: [], text: "PORT=3000 and nothing else" });
    });

    it("leaves nothing of what the detector takes out, and restores every text, over random mixes of secrets and prose", () => {
        const random = generator(7);
        const made: string[] = [];
        const some = (length: number) => {
            const value = Array.from({ length }, () => LETTERS[Math.floor(random() * LETTERS.length)]).join("");

            made.push(value);

            return value;
        };
        const fragments = [
            () => "hello world ",
            () => "\n",
            () => `password: ${some(9)}`,
            () => `DB_PASSWORD=${some(8)}`,
            () => `sk-${some(40)}`,
            () => `"api_key": "${some(30)}",`,
            () => `Bearer ${some(24)}`,
            () => `my secret is ${some(12)}`,
            () => `https://x.example/?token=${some(30)}`,
            () => "[secret-ab2c]",
            () => `DB_PASSWORD="${some(7)}\n${some(9)}"`,
            () => `token:\n  ${some(10)}`,
            () => String.raw`{"db_password": "${some(4)}\"],${some(9)}"}`,
            () => `password='${some(3)}, ${some(8)}'`,
            () => `{"password":"${some(9)}","api_key":"${some(12)}"}`,
            () => "# note {",
            () => KEY_BLOCK,
        ];

        for (let round = 0; round < 1000; round += 1) {
            made.length = 0;

            const text = Array.from({ length: 1 + Math.floor(random() * 7) }, () => fragments[Math.floor(random() * fragments.length)]?.()).join(
                random() < 0.5 ? " " : "",
            );
            const { held, text: safe } = holdSecrets(text, { random });
            const redacted = redactSecrets(text);
            const left = made.filter((value) => safe.includes(value) && !redacted.includes(value));
            let restored = safe;

            for (const secret of held) {
                restored = settleSecretToken(restored, secret.id, secret.value);
            }

            expect({ left, safe: left.length > 0 ? safe : "", text: left.length > 0 ? text : "" }).toEqual({ left: [], safe: "", text: "" });
            expect(restored).toBe(text);
        }
    });

    it("holds a key block inside a line of JSON once, and leaves none of the other secrets behind", () => {
        const line = JSON.stringify({ client_secret: "abc123xyz", private_key: `${KEY_BLOCK}\n` });
        const pretty = JSON.stringify({ client_secret: "abc123xyz", private_key: `${KEY_BLOCK}\n` }, null, 2);

        for (const text of [line, pretty]) {
            const { held, text: safe } = hold(text);

            expect(safe).not.toContain("abc123xyz");
            expect(safe).not.toContain("BEGIN");
            expect(held.filter((secret) => secret.value.includes("BEGIN"))).toHaveLength(1);
        }
    });

    it("leaves a token that is already there alone, and holds what is new beside it", () => {
        const { held, text } = hold(`DB_PASSWORD=[secret-ab2c] OPENAI_API_KEY=${OPENAI}`);

        expect(held.map((secret) => secret.value)).toEqual([OPENAI]);
        expect(text).toContain("DB_PASSWORD=[secret-ab2c] OPENAI_API_KEY=[secret-");
    });

    it.each([
        ["password: ", "hunter22x"],
        ["DB_PASSWORD=\n", "hunter22x"],
    ])("holds a value whose label %j is in the draft already, and nothing of the draft", (before, value) => {
        expect(hold(value)).toEqual({ held: [], text: value });

        const { held, text } = hold(`${value} ok`, { before });

        expect(held.map((secret) => secret.value).join("")).toContain(value);
        expect(text).not.toContain(value);
        expect(hold("plain words", { before: `password: hunter22x\n` }).text).toBe("plain words");
    });

    it("does not hold what the person has decided about, and still finds what stands beside it", () => {
        const line = "I saved my OpenAI API key.";

        expect(hold(`DB_PASSWORD=${line}`).held).not.toEqual([]);
        expect(hold(`DB_PASSWORD=${line}`, { settled: [line] })).toEqual({ held: [], text: `DB_PASSWORD=${line}` });
        expect(hold(`use ${GITHUB} and ${OPENAI}`, { settled: [GITHUB] }).held.map((secret) => secret.value)).toEqual([OPENAI]);
    });

    it("does not let a short decided value break up another key", () => {
        for (const settled of ["1", "a", OPENAI.slice(10, 14)]) {
            expect(hold(`token: 1 and ${OPENAI}`, { settled: [settled] }).held.map((secret) => secret.value)).toContain(OPENAI);
        }
    });

    it.each([
        ["new password: Summer2024!", "Summer2024"],
        // eslint-disable-next-line sonarjs/no-hardcoded-passwords -- made up, to be found
        ["DB_PASSWORD=Summer2024!?#$", "Summer2024"],
        ["password: $$Summer2024", "Summer2024"],
        ["password: Summer2024.x9", "Summer2024"],
        ["password: 1!@#$%^&*()", "1"],
    ])("holds all of the secret in %j when only %j was decided about", (text, settled) => {
        const [secret] = hold(text).held;
        const result = hold(text, { settled: [settled] });

        expect(secret?.value.length).toBeGreaterThan(settled.length);
        expect(result.held.map(({ value }) => value)).toEqual([secret?.value]);
        expect(hold(result.text, { settled: [settled] }).held).toEqual([]);
    });

    it("does not ask again about a key block inside a decided text, nor about a remainder that was decided too", () => {
        const text = JSON.stringify({ private_key: `${KEY_BLOCK}\n` });
        const [block] = hold(text).held;
        const again = hold(text, { settled: [block?.value ?? ""] }).held.map(({ value }) => value);

        expect(hold(text, { settled: [block?.value ?? "", ...again] }).held).toEqual([]);

        const connection = `password: hunter22\n${CONNECTION}`;
        const beside = hold(connection, { settled: ["hunter22"] }).held.map(({ value }) => value);

        expect(hold(connection, { settled: ["hunter22", ...beside] }).held).toEqual([]);
    });

    it("never takes half a token into a value, so what is put back is the text as it was", () => {
        const text = `${labelled("qphtSjv94diDdcxB")} AUTH_TOKEN: r]@U<+Z* C&rZA "private_key":"${KEY_BLOCK}'!`;
        const settled: string[] = [];
        let draft = text;

        for (let review = 0; review < 5; review += 1) {
            const { held, text: safe } = hold(draft, { settled });

            draft = safe;

            for (const { id, value } of held) {
                expect(value).not.toContain("[secret-");
                settled.push(value);
                draft = settleSecretToken(draft, id, value);
            }
        }

        expect(draft).toBe(text);
    });

    it("holds a password of symbols beside a token, and leaves the punctuation around one", () => {
        const symbols = "!@#$%^]&*";

        expect(hold(`${LABEL}${symbols} [secret-ab2c]`).held.map(({ value }) => value)).toEqual([symbols]);
        expect(hold(`${LABEL}${symbols}\n${KEY_BLOCK}`).text).not.toContain(symbols);
        const member = JSON.stringify({ [LABEL.slice(0, -2)]: secretToken("ab2c") });

        expect(hold(`${member}, ok?`).held).toEqual([]);
        expect(hold(`${LABEL}[secret-ab2c]!`).held).toEqual([]);
    });

    it("holds the second secret of a line whose labels are joined by a semicolon", () => {
        const { held, text } = hold(`AUTH_TOKEN: ${OPENAI};token: ${["Summer", "2024"].join("")}`);

        expect(held).toHaveLength(2);
        expect(text).toMatch(JOINED_LABELS);
    });

    it("lets every draft go out once each secret was put back as typed", () => {
        const lines = [
            "password: hunter22",
            CONNECTION,
            JSON.stringify({ private_key: `${KEY_BLOCK}\n` }),
            String.raw`PRIVATE_KEY="${KEY_BLOCK.replaceAll("\n", String.raw`\n`)}\n"`,
            `DB_PASSWORD=${OPENAI}!?#$`,
            `"private_key":"${KEY_BLOCK}'!`,
            "token: 1 password: 1!@#$%",
        ];

        for (const first of lines) {
            for (const second of lines) {
                const draft = `${first}\n${second}`;
                const settled: string[] = [];
                let reviews = 0;

                for (let { held } = hold(draft, { settled }); held.length > 0 && reviews < 10; { held } = hold(draft, { settled })) {
                    settled.push(...held.map(({ value }) => value));
                    reviews += 1;
                }

                expect(reviews).toBeLessThan(6);
            }
        }
    });

    it("leaves a decided value whole when it begins with another secret of the draft", () => {
        const [short, long] = ["hunter22", "hunter22XYZ"];
        const { held, text } = hold(`${labelled(long)}\n${labelled(short)}\nagain ${short} and ${long}!`, { settled: [long] });

        expect(held.map(({ value }) => value)).toEqual([short]);
        expect(text.startsWith(`${labelled(long)}\n`)).toBe(true);
        // Not the decided text any more with a character right after it, so what is another secret in it goes.
        expect(text.match(/hunter22/gu)).toHaveLength(1);
    });

    it("takes no more than its share of time for more copies of a decided value", () => {
        const long = "hunter22XYZ";
        // Processor time: the wall clock also counts what a busy machine gives to others.
        const costOf = (copies: number): number => {
            const text = `${labelled("hunter22")}\n${`${long} `.repeat(copies)}`;
            const start = process.cpuUsage();

            hold(text, { settled: [long] });

            const { system, user } = process.cpuUsage(start);

            return system + user;
        };
        const least = (copies: number): number => Math.min(...Array.from({ length: 3 }, () => costOf(copies)));

        least(500);

        // Eight times the text: about 8 when it is read once, 64 when each copy is held against every other.
        expect(least(16_000) / least(2000)).toBeLessThan(24);
    });

    it("reads a value that ends in thousands of brackets in reasonable time", () => {
        const start = performance.now();
        const { held } = hold(labelled(`${"a".repeat(200_000)}${")".repeat(200_000)}`));

        expect(held).toHaveLength(1);
        expect(performance.now() - start).toBeLessThan(5000);
    });

    it("still takes a decided value for itself between quotes and separators", () => {
        for (const text of ['{"password":"Summer2024"}', "password: Summer2024, thanks", 'password: "Summer2024";']) {
            expect(hold(text, { settled: ["Summer2024"] }).text).toContain("Summer2024");
        }
    });

    it("reads a long line of many secrets in reasonable time", () => {
        const members = Array.from({ length: 4000 }, (_, index) => `"password":"hunter${String(index)}abcd"`).join(",");
        const start = performance.now();
        const { text } = hold(`{${members}}`);

        expect(text).not.toContain("hunter");
        expect(performance.now() - start).toBeLessThan(5000);
    });

    it("holds one key of a service account, not the line break after it", () => {
        const { held } = hold(JSON.stringify({ private_key: `${KEY_BLOCK}\n`, project_id: "demo" }, null, 2));

        expect(held).toHaveLength(1);
    });

    it("never reuses an id that is held, or that a draft already names", () => {
        const [first] = hold(OPENAI).held;
        const id = first?.id ?? "";

        expect(hold(OPENAI, { takenIds: [id] }).held[0]?.id).not.toBe(id);
        expect(hold(`${secretToken(id)} ${OPENAI}`).held[0]?.id).not.toBe(id);
    });
});

describe("secretTokenParts", () => {
    it("cuts a text at its tokens, in order, and loses nothing of it", () => {
        expect(secretTokenParts("a [secret-ab2c][secret-ab2c] b")).toEqual([
            ["a ", "ab2c"],
            ["", "ab2c"],
            [" b", undefined],
        ]);
        expect(secretTokenParts("")).toEqual([]);
        expect(secretTokenParts("plain")).toEqual([["plain", undefined]]);
    });
});

describe("settleSecretToken", () => {
    it("takes one of the two spaces along when the secret is left out, and no replacement pattern", () => {
        expect(settleSecretToken("use [secret-ab2c] for staging", "ab2c", "")).toBe("use for staging");
        expect(settleSecretToken("[secret-ab2c] is it", "ab2c", "")).toBe("is it");
        expect(settleSecretToken("a [secret-ab2c] b [secret-ab2c]", "ab2c", "$& saved")).toBe("a $& saved b $& saved");
        expect(settleSecretToken("a [secret-zz9z]", "ab2c", "x")).toBe("a [secret-zz9z]");
    });
});

describe("offeredSecret", () => {
    it("offers the word that is a secret, not the label before it, and nothing that could not be stored", () => {
        expect(offeredSecret("password: hunter2hunter2", 100, () => false)).toBe("password: hunter2hunter2");
        expect(offeredSecret(`use ${OPENAI}`, 100)).toBe(OPENAI);
        expect(offeredSecret("x".repeat(101), 100, () => false)).toBe("");
    });
});

describe("withSecretLine", () => {
    it("replaces every copy of each value, or goes after a draft the value has left", () => {
        expect(withSecretLine("a KEY b OTHER", ["", "KEY", "OTHER"], "$& saved")).toBe("a $& saved b $& saved");
        expect(withSecretLine("hello", ["gone"], "saved")).toBe("hello saved");
        expect(withSecretLine("hello ", [""], "saved")).toBe("hello saved");
        expect(withSecretLine("", [], "saved")).toBe("saved");
    });
});

describe("guessSecretProvider", () => {
    it.each([
        ["sk-ant-api03-abc", "anthropic"],
        ["sk-or-v1-abc", "openrouter"],
        ["gsk_abc", "groq"],
        ["xai-abc", "xai"],
        ["sk-proj-abc", "openai"],
        ["Bearer abc", undefined],
    ])("reads %s as %s, the specific prefix before the bare sk-", (value, provider) => {
        expect(guessSecretProvider(value)).toBe(provider);
    });
});
