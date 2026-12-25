/**
 * A form question as the host poses it (`question.ts`): the agent's form becomes fields of the host's own, the person's answers become the
 * agent's `content` again, and a form that asks for a secret or cannot be posed as it is is refused at once.
 */
import { describe, expect, it } from "vitest";

import { coreQuestionGate, cutText, mapForm, mentionsSecret, QUESTION_LIMITS } from "./question";

/** A half of an emoji, which the backend refuses: in unicode mode a pair is one character, so only a lone one matches. */
const LONE_SURROGATE = /\p{Surrogate}/u;

const SCRUB = (text: string): string => text.replaceAll("HUNTER2-VALUE", "***");

const form = (properties: Record<string, unknown>, required: string[] = [], extra: Record<string, unknown> = {}): Record<string, unknown> => {
    return { message: "Which one?", mode: "form", requestedSchema: { properties, required, type: "object", ...extra }, sessionId: "s" };
};

/** `count` properties named k0, k1 ..., each the same. */
const numbered = (count: number, property: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${String(index)}`, property]));

const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `c${String(index)}`);

const ready = (params: Record<string, unknown>) => {
    const mapped = mapForm(params, SCRUB);

    if (mapped.kind !== "ready") {
        throw new Error(`not ready: ${JSON.stringify(mapped)}`);
    }

    return mapped;
};

describe("a form as fields", () => {
    it("turns each property kind into a field with an id of the host's own", () => {
        const mapped = ready(
            form(
                {
                    count: { maximum: 9, minimum: 1, title: "Count", type: "integer" },
                    level: {
                        oneOf: [
                            { const: "lo", title: "Low" },
                            { const: "hi", title: "High" },
                        ],
                        title: "Level",
                        type: "string",
                    },
                    mode: { enum: ["fast", "slow"], type: "string" },
                    name: { description: "Your name", minLength: 2, title: "Name", type: "string" },
                    ok: { default: true, title: "Fine?", type: "boolean" },
                    plain: { items: { enum: ["x", "y"], type: "string" }, type: "array" },
                    rate: { maximum: 5, minimum: 0.5, type: "number" },
                    tags: {
                        items: {
                            anyOf: [
                                { const: "a", title: "A" },
                                { const: "b", title: "B" },
                            ],
                        },
                        maxItems: 2,
                        minItems: 1,
                        type: "array",
                    },
                    when: { format: "date", type: "string" },
                },
                ["name", "level"],
            ),
        );

        // In the order the form lists its properties (the keys are sorted here only for the linter): count, level, mode, name, ok, plain, rate, tags, when.
        expect(mapped.fields).toEqual([
            { id: "f0", kind: "integer", label: "Count", max: 9, min: 1, required: false },
            { choices: ["Low", "High"], id: "f1", kind: "choice", label: "Level", required: true },
            { choices: ["fast", "slow"], id: "f2", kind: "choice", label: "mode", required: false },
            { description: "Your name", id: "f3", kind: "text", label: "Name", min: 2, required: true },
            { default: true, id: "f4", kind: "boolean", label: "Fine?", required: false },
            { choices: ["x", "y"], id: "f5", kind: "multi_choice", label: "plain", required: false },
            { id: "f6", kind: "number", label: "rate", max: 5, min: 0.5, required: false },
            { choices: ["A", "B"], id: "f7", kind: "multi_choice", label: "tags", max: 2, min: 1, required: false },
            { format: "date", id: "f8", kind: "text", label: "when", required: false },
        ]);
        expect(mapped.message).toBe("Which one?");
    });

    it("never puts an agent key in a field, and maps the answers back to the agent's own keys and constants", () => {
        const mapped = ready(
            form(
                {
                    count: { type: "integer" },
                    level: {
                        oneOf: [
                            { const: "lo", title: "Low" },
                            { const: "hi", title: "High" },
                        ],
                        type: "string",
                    },
                    name: { type: "string" },
                    ok: { type: "boolean" },
                    tags: { items: { enum: ["a", "b", "c"] }, type: "array" },
                },
                ["name"],
            ),
        );

        // The ids are the host's own; a label falls back to the key only when the agent gave no title.
        expect(mapped.fields.map((field) => field.id)).toEqual(["f0", "f1", "f2", "f3", "f4"]);

        const content = mapped.toContent([
            { id: "f0", value: 4 },
            { id: "f1", value: [1] },
            { id: "f2", value: "Ada" },
            { id: "f3", value: false },
            { id: "f4", value: [2, 0] },
        ]);

        expect({ ...content }).toEqual({ count: 4, level: "hi", name: "Ada", ok: false, tags: ["c", "a"] });
    });

    it("leaves out an optional text answer that is empty, and an answer whose id or shape is not the form's", () => {
        const mapped = ready(form({ a: { type: "string" }, b: { type: "string" }, c: { enum: ["x"], type: "string" } }));
        const content = mapped.toContent([
            { id: "f0", value: "" },
            { id: "f1", value: 5 },
            { id: "f2", value: [3] },
            { id: "f9", value: "stray" },
        ]);

        expect(Object.keys(content)).toEqual([]);
    });

    it("builds the content with no prototype, so an agent key such as __proto__ or constructor is only a key", () => {
        const properties = JSON.parse('{"__proto__":{"type":"string","title":"Proto"},"constructor":{"type":"string"},"toString":{"type":"string"}}') as Record<
            string,
            unknown
        >;
        const mapped = ready(form(properties, ["__proto__"]));

        expect(mapped.fields.map((field) => field.label)).toEqual(["Proto", "constructor", "toString"]);
        expect(mapped.fields.map((field) => field.id)).toEqual(["f0", "f1", "f2"]);

        const content = mapped.toContent([
            { id: "f0", value: "own" },
            { id: "f1", value: "ctor" },
        ]);

        expect(Object.getPrototypeOf(content)).toBeNull();
        expect(Object.keys(content)).toEqual(["__proto__", "constructor"]);
        expect(JSON.stringify(content)).toBe('{"__proto__":"own","constructor":"ctor"}');
        // Nothing leaked onto the real prototypes.
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect(Object.prototype.toString.call({})).toBe("[object Object]");
    });

    it("makes every text printable: the user's secret values masked, control characters gone, line breaks in a label made spaces", () => {
        const mapped = ready(
            form(
                {
                    a: {
                        description: "line one\nline two\u{7} with HUNTER2-VALUE",
                        title: "Name\nof\u{202E}the HUNTER2-VALUE\tthing",
                        type: "string",
                    },
                },
                [],
                {},
            ),
        );
        const [field] = mapped.fields;

        expect(field?.label).toBe("Name of the *** thing");
        expect(field?.description).toBe("line one\nline two with ***");
        expect(mapForm({ ...form({}), message: "ask\u{0} HUNTER2-VALUE\u{1B}[31m" }, SCRUB)).toMatchObject({ message: "ask ***[31m" });
    });

    it("masks a value an invisible character splits, once the character is taken out", () => {
        const split = "HUNTER2-\u{200B}VALUE";
        const mapped = ready({ ...form({ a: { description: `see ${split}`, title: `${split} is`, type: "string" } }), message: `ask ${split}` });

        expect(mapped.message).toBe("ask ***");
        expect(mapped.fields[0]).toMatchObject({ description: "see ***", label: "*** is" });
    });

    it("cuts a label at 200 UTF-16 units, a description at 500 and the message at 2000, with an ellipsis, as the backend counts", () => {
        const long = "ä".repeat(600);
        const mapped = ready({ ...form({ a: { description: long, title: long, type: "string" } }), message: "m".repeat(2500) });

        expect(mapped.fields[0]?.label).toHaveLength(QUESTION_LIMITS.label);
        expect(mapped.fields[0]?.label.endsWith("…")).toBe(true);
        expect(mapped.fields[0]?.description).toHaveLength(QUESTION_LIMITS.description);
        expect(mapped.message).toHaveLength(QUESTION_LIMITS.message);
        expect(cutText("12345", 5)).toBe("12345");
        expect(cutText("123456", 5)).toBe("1234…");
        // An emoji is two units: one that straddles the cut goes whole.
        expect(cutText("😀😀😀", 5)).toBe("😀😀…");
        expect(cutText("😀😀😀", 4)).toBe("😀…");
        expect(cutText("a😀😀", 4)).toBe("a😀…");
        expect(cutText("😀😀😀", 1)).toBe("…");
    });

    // The backend counts UTF-16 units: one unit over its limit is a post it refuses, and the turn's output stops. Each capped text, an emoji at the cap.
    it.each([
        ["a label", QUESTION_LIMITS.label],
        ["a description", QUESTION_LIMITS.description],
        ["the message", QUESTION_LIMITS.message],
        ["a choice", QUESTION_LIMITS.label],
    ] as const)("keeps %s within its limit in units when an emoji sits at the cap", (name, limit) => {
        for (const head of [limit - 3, limit - 2, limit - 1, limit]) {
            const long = `${"a".repeat(head)}😀😀`;
            const mapped = ready(
                name === "a choice"
                    ? form({ a: { enum: [long], type: "string" } })
                    : { ...form({ a: { description: name === "a description" ? long : undefined, title: name === "a label" ? long : "T", type: "string" } }), message: name === "the message" ? long : "m" },
            );
            const [field] = mapped.fields;
            const shown = { "a choice": field?.choices?.[0], "a description": field?.description, "a label": field?.label, "the message": mapped.message }[name] as string;

            expect(shown.length).toBeLessThanOrEqual(limit);
            expect(shown).not.toMatch(LONE_SURROGATE);
        }
    });

    it("takes a default that is 4000 units and refuses 4001, whatever they are made of", () => {
        const mapped = ready(form({ a: { default: "😀".repeat(2000), type: "string" }, b: { default: `${"a".repeat(3999)}😀`, type: "string" } }));

        expect(mapped.fields[0]?.default).toBe("😀".repeat(2000));
        expect(mapped.fields[1]?.default).toBeUndefined();
    });

    it("still counts the agent's own minLength and maxLength in code points", () => {
        expect(ready(form({ a: { default: "😀😀", maxLength: 2, minLength: 2, type: "string" } })).fields[0]).toMatchObject({ default: "😀😀", max: 2, min: 2 });
    });

    it("falls back to the key and then to 'Question' for a label that is empty once cleaned", () => {
        const mapped = ready(form({ "\u{200B}": { type: "string" }, named: { title: " ", type: "string" }, plain: { title: "\u{200B}\u{7}", type: "string" } }));

        expect(mapped.fields.map((field) => field.label)).toEqual(["Question", "named", "plain"]);
        // A choice whose label is empty falls back to its constant, and one with neither is not posed.
        expect(ready(form({ a: { oneOf: [{ const: "x", title: " " }], type: "string" } })).fields[0]?.choices).toEqual(["x"]);
        expect(mapForm(form({ a: { oneOf: [{ const: " ", title: " " }], type: "string" } }), SCRUB)).toMatchObject({ reason: "unsupported" });
    });

    it("tells two choices of one name apart, and refuses a cut that would make two different choices one", () => {
        const twins = ready(
            form({
                a: {
                    oneOf: [
                        { const: "1", title: "Same" },
                        { const: "2", title: "Same" },
                        { const: "3", title: "Same" },
                    ],
                    type: "string",
                },
            }),
        );

        expect(twins.fields[0]?.choices).toEqual(["Same", "Same (2)", "Same (3)"]);
        expect({ ...twins.toContent([{ id: "f0", value: [2] }]) }).toEqual({ a: "3" });

        const head = "h".repeat(QUESTION_LIMITS.label);
        const cut = mapForm(form({ a: { enum: [`${head}-one`, `${head}-two`], type: "string" } }), SCRUB);

        expect(cut).toMatchObject({ kind: "refused", reason: "unsupported" });

        // The same long text twice is two choices with one name, as short ones are.
        const sameLong = ready(
            form({
                a: {
                    oneOf: [
                        { const: "1", title: `${head}x` },
                        { const: "2", title: `${head}x` },
                    ],
                    type: "string",
                },
            }),
        );

        expect(sameLong.fields[0]?.choices).toHaveLength(2);
        expect(new Set(sameLong.fields[0]?.choices).size).toBe(2);
        expect(sameLong.fields[0]?.choices?.every((choice) => choice.length <= QUESTION_LIMITS.label)).toBe(true);
    });

    it("keeps an agent's default only when it fits", () => {
        const mapped = ready(
            form({
                a: { default: "hello", type: "string" },
                b: { default: "x".repeat(QUESTION_LIMITS.textAnswer + 1), type: "string" },
                c: { default: "bell\u{7}", type: "string" },
                d: { default: "hi", enum: ["lo", "hi"], type: "string" },
                e: { default: "nope", enum: ["lo", "hi"], type: "string" },
                f: { default: 2.5, type: "integer" },
                g: { default: 7, type: "number" },
                h: { default: ["b"], items: { enum: ["a", "b"] }, type: "array" },
                i: { default: ["zz"], items: { enum: ["a", "b"] }, type: "array" },
                j: { default: false, type: "boolean" },
            }),
        );

        expect(mapped.fields.map((field) => field.default)).toEqual(["hello", undefined, undefined, [1], undefined, undefined, 7, [1], undefined, false]);
    });
});

describe("an agent's default on the wire", () => {
    const fields = (properties: Record<string, unknown>) => ready(form(properties)).fields.map((entry) => entry.default);

    it("is kept only when the core would take it as an answer: its length, format, range and number of picks", () => {
        expect(
            fields({
                a: { default: "ab", maxLength: 3, minLength: 2, type: "string" },
                c: { default: "abcd", maxLength: 3, type: "string" },
                d: { default: "x@y.co", format: "email", type: "string" },
                e: { default: "not an email", format: "email", type: "string" },
                f: { default: 5, maximum: 9, minimum: 1, type: "integer" },
                g: { default: 10, maximum: 9, type: "integer" },
                h: { default: 0, minimum: 1, type: "number" },
                i: { default: ["a", "b"], items: { enum: ["a", "b", "c"] }, maxItems: 2, type: "array" },
                j: { default: ["a", "b", "c"], items: { enum: ["a", "b", "c"] }, maxItems: 2, type: "array" },
                k: { default: ["a"], items: { enum: ["a", "b", "c"] }, minItems: 2, type: "array" },
            }),
        ).toEqual(["ab", undefined, "x@y.co", undefined, 5, undefined, undefined, [0, 1], undefined, undefined]);
    });
});

describe("a form that cannot be posed", () => {
    it.each([
        ["an object", form({ range: { type: "object" } }, ["range"])],
        ["a null", form({ range: { type: "null" }, x: { type: "string" } }, ["range"])],
        ["an array of numbers", form({ x: { items: { type: "number" }, type: "array" } }, ["x"])],
        ["an array with no items", form({ x: { type: "array" } }, ["x"])],
        ["a choice with none", form({ x: { enum: [], type: "string" } }, ["x"])],
        ["a choice that is not text", form({ x: { enum: [1, 2], type: "string" } }, ["x"])],
        ["a choice that repeats", form({ x: { enum: ["a", "a"], type: "string" } }, ["x"])],
        ["a number whose bounds cross", form({ x: { maximum: 1, minimum: 5, type: "number" } }, ["x"])],
        ["a text whose bounds cross", form({ x: { maxLength: 1, minLength: 5, type: "string" } }, ["x"])],
    ])("is refused when a required field is %s", (_name, params) => {
        expect(mapForm(params, SCRUB)).toMatchObject({ kind: "refused", reason: "unsupported" });
    });

    it.each([
        ["no schema", { message: "m", mode: "form", sessionId: "s" }],
        ["a schema that is text", { message: "m", mode: "form", requestedSchema: "no", sessionId: "s" }],
        ["properties that are a list", { message: "m", mode: "form", requestedSchema: { properties: [], type: "object" }, sessionId: "s" }],
        ["a schema that is not an object", { message: "m", mode: "form", requestedSchema: { type: "array" }, sessionId: "s" }],
        ["no property", form({})],
        ["a property that is text", form({ a: "string" })],
        ["a property that is null", form({ a: null })],
        ["a required name that is no property", form({ a: { type: "string" } }, ["missing"])],
        [
            "required that is text",
            { ...form({ a: { type: "string" } }), requestedSchema: { properties: { a: { type: "string" } }, required: "a", type: "object" } },
        ],
        ["a required name that is a number", form({ a: { type: "string" } }, [1 as unknown as string])],
        ["eleven fields", form(numbered(QUESTION_LIMITS.fields + 1, { type: "boolean" }))],
        ["more than fifty properties", form(numbered(51, { type: "object" }))],
        ["fifty-one choices", form({ a: { enum: names(QUESTION_LIMITS.choices + 1), type: "string" } })],
    ])("is refused when it has %s", (_name, params) => {
        expect(mapForm(params, SCRUB)).toMatchObject({ kind: "refused", reason: "unsupported" });
    });

    // A type the host knows but cannot pose as it is refuses the form even when the field is optional and the others are fine.
    const head = "h".repeat(QUESTION_LIMITS.label);

    it.each([
        ["more than fifty choices", { enum: names(QUESTION_LIMITS.choices + 1), type: "string" }],
        ["two choices a cut makes one", { enum: [`${head}-one`, `${head}-two`], type: "string" }],
        ["a choice with none", { enum: [], type: "string" }],
        ["bounds that cross", { maximum: 1, minimum: 5, type: "integer" }],
        ["an array of something else", { items: { type: "number" }, type: "array" }],
        ["a text whose bounds cross", { maxLength: 1, minLength: 5, type: "string" }],
    ])("is refused for an OPTIONAL field with %s, beside a field that is fine", (_name, property) => {
        expect(mapForm(form({ fine: { type: "string" }, odd: property }, ["fine"]), SCRUB)).toMatchObject({ kind: "refused", reason: "unsupported" });
    });

    it("poses exactly ten fields and fifty choices, the most there are", () => {
        const mapped = ready(form(numbered(QUESTION_LIMITS.fields, { type: "boolean" })));

        expect(mapped.fields).toHaveLength(QUESTION_LIMITS.fields);
        expect(mapped.fields.at(-1)?.id).toBe("f9");
        const choice = ready(form({ a: { enum: names(QUESTION_LIMITS.choices), type: "string" } }));

        expect(choice.fields[0]?.choices).toHaveLength(50);
    });

    it("leaves an unknown OPTIONAL field out and asks the rest, numbering the fields that remain", () => {
        const mapped = ready(form({ blob: { type: "null" }, name: { type: "string" }, ok: { type: "boolean" }, range: { type: "object" } }, ["name"]));

        expect(mapped.fields.map((field) => [field.id, field.label])).toEqual([
            ["f0", "name"],
            ["f1", "ok"],
        ]);
        // Only unknown fields: nothing to ask.
        expect(mapForm(form({ range: { type: "object" } }), SCRUB)).toMatchObject({ kind: "refused", reason: "unsupported" });
    });

    it("says what the agent asked even when it is refused, never shown as the agent's own words with control characters", () => {
        const refused = mapForm(form({ range: { type: "object" } }, ["range"], {}), SCRUB);

        expect(refused).toMatchObject({ message: "Which one?" });
    });
});

describe("a form that asks for a secret", () => {
    const secret = (params: Record<string, unknown>) => mapForm(params, SCRUB);

    it.each([
        ["password", { type: "string" }],
        ["Password", { type: "string" }],
        ["pass_word", { type: "string" }],
        ["passphrase", { type: "string" }],
        ["passcode", { type: "string" }],
        ["secret", { type: "string" }],
        ["clientSecret", { type: "string" }],
        ["token", { type: "string" }],
        ["accessToken", { type: "string" }],
        ["github-token", { type: "string" }],
        ["apiKey", { type: "string" }],
        ["API_KEY", { type: "string" }],
        ["APIKey", { type: "string" }],
        ["api.key", { type: "string" }],
        ["accessKey", { type: "string" }],
        ["privateKey", { type: "string" }],
        ["credentials", { type: "string" }],
        ["credential", { type: "string" }],
        ["pin", { type: "string" }],
        ["PIN", { type: "integer" }],
        ["otp", { type: "string" }],
        ["totp", { type: "string" }],
        ["oneTimeCode", { type: "string" }],
        ["one_time_password", { type: "string" }],
        ["verificationCode", { type: "string" }],
        ["sms_code", { type: "string" }],
        ["mfaCode", { type: "string" }],
        ["x", { description: "Enter your password", type: "string" }],
        ["x", { title: "Your API key", type: "string" }],
        ["x", { _meta: { "api-key": { provider: "p" } }, type: "string" }],
        ["x", { _meta: { secretValue: true }, type: "string" }],
        ["x", { description: "Paste the access key here", type: "string" }],
        ["x", { description: "The one-time code we sent you", type: "string" }],
        ["pass\u{200B}word", { type: "string" }],
        ["x", { title: "Your pass\u{200B} word", type: "string" }],
        ["x", { description: "Your \u{FF50}\u{FF41}\u{FF53}\u{FF53}\u{FF57}\u{FF4F}\u{FF52}\u{FF44}", type: "string" }],
        ["x", { description: "the api\u{202E}key", type: "string" }],
        ["token2", { type: "string" }],
    ])("declines a form whose field is %s %j", (key, property) => {
        const refused = secret(form({ [key]: property, other: { type: "string" } }));

        expect(refused.kind).toBe("refused");
        expect(refused).toMatchObject({ reason: "secret" });
    });

    it("names the labels of the fields that asked, each cut, at most ten, and is declined whatever else is wrong with the form", () => {
        const refused = secret(form({ apiKey: { title: "Your key", type: "string" }, note: { type: "string" }, range: { type: "object" } }, ["range"]));

        expect(refused).toMatchObject({ labels: ["Your key"], reason: "secret" });

        const many = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`password${String(index)}`, { type: "string" }]));

        // A number after the word is no way round it, and the labels are capped.
        const refusedMany = secret(form(many));

        expect(refusedMany).toMatchObject({ reason: "secret" });
        expect((refusedMany as { labels: string[] }).labels).toHaveLength(QUESTION_LIMITS.fields);
    });

    it("looks at the form's own title, description and meta keys too", () => {
        expect(secret(form({ a: { type: "string" } }, [], { title: "Enter your password" }))).toMatchObject({ reason: "secret" });
        expect(secret(form({ a: { type: "string" } }, [], { description: "We need a token" }))).toMatchObject({ reason: "secret" });
        expect(secret(form({ a: { type: "string" } }, [], { _meta: { "api-key": true } }))).toMatchObject({ reason: "secret" });
    });

    // Judged on whole words of the key, title or description: the table says which ordinary words are refused and which are not.
    it.each([
        ["keyboard layout", false],
        ["tokenizer", false],
        ["the author", false],
        ["pinned version", false],
        ["pinterest", false],
        ["passenger", false],
        ["secretary", false],
        ["monkey", false],
        ["primary key", false],
        ["foreign key", false],
        ["public key", false],
        ["country code", false],
        ["postal code", false],
        ["bypass words", false],
        ["compass", false],
        ["design tokens", true],
        ["token budget", true],
        ["a pin on the map", true],
        ["secret santa", true],
        ["license key", true],
        ["ssh key", true],
        ["backup code", true],
    ])("judges %j as a secret: %s", (text, expected) => {
        expect(mentionsSecret(text)).toBe(expected);
    });
});

describe("which fields can carry a secret", () => {
    const refusedBy = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}, message = "Which one?") =>
        mapForm({ ...form(properties, [], extra), message }, SCRUB).kind === "refused";

    it.each([
        ["a choice about JWT tokens", { a: { oneOf: [{ const: "jwt", title: "JWT tokens" }, { const: "cookie", title: "Session cookies" }], title: "Should sign-in use JWT tokens or session cookies?", type: "string" } }],
        ["a choice about where credentials are read from", { a: { enum: ["env", "file"], title: "Where should the app read its credentials from?", type: "string" } }],
        ["a multiple choice named token", { token: { items: { enum: ["a", "b"] }, type: "array" } }],
        ["a yes or no about a secret", { useSecret: { description: "Use the secret store?", title: "Secret", type: "boolean" } }],
        ["an integer maxTokens", { maxTokens: { type: "integer" } }],
        ["a number tokenBudget", { tokenBudget: { type: "number" } }],
        ["a text asking where the token should be stored", { where: { description: "Where should the token be stored?", title: "Location", type: "string" } }],
    ])("lets through %s", (_name, properties) => {
        expect(refusedBy(properties)).toBe(false);
    });

    it("does not let a where or how question skip the check when it holds a value that is a secret itself", () => {
        const key = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwx1234"].join("-");

        expect(refusedBy({ where: { description: `Where is the token ${key} kept?`, title: "Location", type: "string" } })).toBe(true);
        expect(refusedBy({ how: { description: `How was the token ${key.replaceAll("-", "-\u{200B}")} made?`, title: "Method", type: "string" } })).toBe(true);
        // The same question without the value stays through, as above.
        expect(refusedBy({ where: { description: "Where is the token kept?", title: "Location", type: "string" } })).toBe(false);
    });

    it.each([
        ["clientsecret"],
        ["authtoken"],
        ["dbpassword"],
        ["GITHUB_PAT"],
        ["github-pat"],
        ["Seed phrase"],
        ["recoveryPhrase"],
        ["Connection string"],
        ["connectionString"],
        ["DATABASE_URL"],
        ["dbUrl"],
        ["dsn"],
        ["githubtoken"],
    ])("declines a text field named %s", (key) => {
        expect(refusedBy({ [key]: { type: "string" } })).toBe(true);
    });

    it("keeps a name that only holds a secret word as a part, in a text field, apart", () => {
        for (const key of ["tokenizer", "author", "secretary", "path", "pat", "Pat", "keyboard", "stoke"]) {
            expect(refusedBy({ [key]: { type: "string" } })).toBe(false);
        }
    });

    it("judges a number only by a PIN or a one-time code", () => {
        for (const key of ["PIN", "pin", "otp", "oneTimeCode", "verificationCode", "passcode"]) {
            expect(refusedBy({ [key]: { type: "integer" } })).toBe(true);
        }

        for (const key of ["maxTokens", "secretSanta", "apiKeyCount", "password_length"]) {
            expect(refusedBy({ [key]: { type: "number" } })).toBe(false);
        }
    });

    it("never judges a choice, a multiple choice or a yes or no", () => {
        expect(refusedBy({ password: { enum: ["a", "b"], type: "string" } })).toBe(false);
        expect(refusedBy({ password: { items: { enum: ["a"] }, type: "array" } })).toBe(false);
        expect(refusedBy({ password: { type: "boolean" } })).toBe(false);
    });

    it("judges the message only where it asks for a secret and the form has a text field", () => {
        expect(refusedBy({ value: { type: "string" } }, {}, "Paste your GitHub token")).toBe(true);
        expect(refusedBy({ value: { type: "string" } }, {}, "Please enter the API key")).toBe(true);
        expect(refusedBy({ value: { type: "string" } }, {}, "What is your password?")).toBe(true);
        expect(refusedBy({ value: { type: "string" } }, {}, "Where should the token be stored?")).toBe(false);
        expect(refusedBy({ value: { type: "string" } }, {}, "The token is rotated daily. Which file?")).toBe(false);
        // No text field to paste it in: a choice or a yes or no is the agent's own options.
        expect(refusedBy({ value: { enum: ["a", "b"], type: "string" } }, {}, "Paste your GitHub token")).toBe(false);
        expect(refusedBy({ value: { type: "boolean" } }, {}, "Paste your GitHub token")).toBe(false);
    });

    it("names the refusing field by its title, or its key when the title is empty once cleaned, or 'Question'", () => {
        expect(mapForm(form({ a: { title: " ", type: "string" }, password: { title: " ", type: "string" } }), SCRUB)).toMatchObject({ labels: ["password"], reason: "secret" });
        expect(mapForm(form({ "\u{200B}password": { title: "\u{7}", type: "string" } }), SCRUB)).toMatchObject({ labels: ["password"], reason: "secret" });
        expect(mapForm({ ...form({ value: { type: "string" } }), message: "Paste your token" }, SCRUB)).toMatchObject({ labels: ["Question"], reason: "secret" });
        expect(mapForm(form({ value: { type: "string" } }, [], { title: " " }), SCRUB)).toMatchObject({ kind: "ready" });
    });
});

describe("a schema's optional members that are null", () => {
    it("read as absent, on the form and on each property", () => {
        const nulls = {
            default: null,
            description: null,
            enum: null,
            format: null,
            items: null,
            maximum: null,
            maxItems: null,
            maxLength: null,
            minimum: null,
            minItems: null,
            minLength: null,
            oneOf: null,
            title: null,
        };
        const mapped = ready({
            message: "m",
            mode: "form",
            requestedSchema: {
                _meta: null,
                description: null,
                properties: {
                    flag: { ...nulls, type: "boolean" },
                    pick: { ...nulls, items: { anyOf: null, enum: ["x", "y"] }, type: "array" },
                    pickOne: { ...nulls, enum: ["x"], type: "string" },
                    shown: { ...nulls, oneOf: [{ const: "k", description: null, title: null }], type: "string" },
                    text: { ...nulls, type: "string" },
                    whole: { ...nulls, type: "integer" },
                    wide: { ...nulls, type: "number" },
                },
                required: null,
                title: null,
                type: null,
            },
            sessionId: "s",
        });

        expect(mapped.fields.map((field) => [field.kind, field.label, field.choices])).toEqual([
            ["boolean", "flag", undefined],
            ["multi_choice", "pick", ["x", "y"]],
            ["choice", "pickOne", ["x"]],
            ["choice", "shown", ["k"]],
            ["text", "text", undefined],
            ["integer", "whole", undefined],
            ["number", "wide", undefined],
        ]);
        expect(mapped.fields.every((field) => field.default === undefined && field.min === undefined && field.max === undefined && field.description === undefined)).toBe(true);
    });
});

describe("a form nobody could answer", () => {
    it.each([
        ["more picks required than there are choices", { items: { enum: ["a", "b"] }, minItems: 3, type: "array" }, false],
        ["more picks required than there are choices, optional", { items: { enum: ["a", "b"] }, minItems: 3, type: "array" }, true],
        ["a required multiple choice that allows no pick", { items: { enum: ["a", "b"] }, maxItems: 0, type: "array" }, true],
        ["a required text that allows no character", { maxLength: 0, type: "string" }, true],
        ["a minimum above the maximum", { maximum: 1, minimum: 2, type: "number" }, false],
        ["whole numbers wanted where there is none", { maximum: 1.8, minimum: 1.2, type: "integer" }, false],
    ])("is unsupported: %s", (_name, property, required) => {
        expect(mapForm(form({ x: property }, required ? ["x"] : []), SCRUB)).toMatchObject({ kind: "refused", reason: "unsupported" });
    });

    it("poses an optional field that allows nothing but empty, and the largest pick count there is", () => {
        expect(mapForm(form({ x: { maxLength: 0, type: "string" } }), SCRUB).kind).toBe("ready");
        expect(mapForm(form({ x: { items: { enum: ["a", "b"] }, minItems: 2, type: "array" } }, ["x"]), SCRUB).kind).toBe("ready");
    });
});

describe("the core's gate", () => {
    const core = (answer: unknown) => {
        return {
            acpQuestionAsk: async () => (typeof answer === "string" ? answer : JSON.stringify(answer)),
            acpQuestionCancel: () => true,
            acpQuestionCancelSession: () => {},
        };
    };
    const ask = { agentLabel: "A", fields: [], message: "m", requestId: "r", sessionId: "s" };

    it("passes the outcomes the core gives, and reads the answers it checked", async () => {
        const answers = [
            { id: "f0", value: "x" },
            { id: "f1", value: [0] },
            { id: "f2", value: 2 },
            { id: "f3", value: true },
        ];

        expect(await coreQuestionGate(core({ answers, outcome: "answered" })).ask(ask)).toEqual({ answers, outcome: "answered" });

        const ends = await Promise.all(
            (["declined", "cancelled", "expired"] as const).map(async (outcome) => await coreQuestionGate(core({ outcome })).ask(ask)),
        );

        expect(ends).toEqual([{ outcome: "declined" }, { outcome: "cancelled" }, { outcome: "expired" }]);
    });

    it("is a cancel for anything it does not understand, so an agent is never left waiting", async () => {
        const odd = [
            "not json",
            { outcome: "answered" },
            { answers: [{ id: 1, value: "x" }], outcome: "answered" },
            { answers: [{ id: "f0", value: null }], outcome: "answered" },
            { answers: [{ id: "f0", value: { a: 1 } }], outcome: "answered" },
            { answers: [{ id: "f0", value: [1.5] }], outcome: "answered" },
            { outcome: "maybe" },
            null,
            [],
        ];
        const heard = await Promise.all(odd.map(async (outcome) => await coreQuestionGate(core(outcome)).ask(ask)));

        expect(heard).toEqual(
            odd.map(() => {
                return { outcome: "cancelled" };
            }),
        );

        const failing = coreQuestionGate({
            acpQuestionAsk: async () => {
                throw new Error("gone");
            },
            acpQuestionCancel: () => false,
            acpQuestionCancelSession: () => {},
        });

        expect(await failing.ask(ask)).toEqual({ outcome: "cancelled" });
    });
});
