import {
    EMBEDDING_MODEL_ID as SHARED_EMBEDDING_ID,
    MAX_POLICY_ENTRY_CHARS,
    RERANK_MODEL_ID as SHARED_RERANK_ID,
    WORKERS_AI_PROVIDER as SHARED_PROVIDER,
} from "@neore/ai/organization-policy";
import { describe, expect, it } from "vitest";

import { EMBEDDING_MODEL_ID, RERANK_MODEL_ID, WORKERS_AI_PROVIDER } from "../../chat/lib/embedding-model-ids";
import { MAX_LENGTH } from "../../lib/validators";

import {
    MANAGED_SETTINGS,
    MAX_ALLOWED_MODELS,
    MAX_ALLOWED_PROVIDERS,
    MAX_POLICY_CHARS,
    parseOrganizationPolicy,
    parseOrganizationPolicyForSave,
    policyProviderIds,
    permissionCapOf,
    readPolicyState,
    serializeOrganizationPolicy,
} from "./organization-policy";

const parse = (document: unknown) => parseOrganizationPolicy(typeof document === "string" ? document : JSON.stringify(document));

const rejected = (document: unknown): string => {
    const result = parse(document);

    if (result.ok) {
        throw new Error("expected the policy to be rejected");
    }

    return result.error;
};

describe("parseOrganizationPolicy providers", () => {
    it("accepts a provider list, beside a model list, and stores it in a fixed order", () => {
        const result = parse({ providers: { allowed: ["openrouter", "google"] }, schemaVersion: 1 });

        expect(result).toEqual({ ok: true, policy: { providers: { allowed: ["openrouter", "google"] }, schemaVersion: 1 } });
        expect(parse({ models: { allowed: ["a/b"] }, providers: { allowed: ["google"] }, schemaVersion: 1 }).ok).toBe(true);
    });

    it("leaves a policy with no providers key unrestricted", () => {
        expect(parse({ schemaVersion: 1 })).toEqual({ ok: true, policy: { schemaVersion: 1 } });
    });

    it("applies the strict rules of the model list", () => {
        expect(rejected({ providers: ["a"], schemaVersion: 1 })).toContain("providers must be an object");
        expect(rejected({ providers: {}, schemaVersion: 1 })).toContain("providers.allowed must be a list");
        expect(rejected({ providers: { allowed: [], extra: 1 }, schemaVersion: 1 })).toContain("unknown key");
        expect(rejected({ providers: { allowed: [] }, schemaVersion: 1 })).toContain("must not be empty");
        expect(rejected({ providers: { allowed: ["a", "a"] }, schemaVersion: 1 })).toContain("twice");
        expect(
            rejected({ providers: { allowed: Array.from({ length: MAX_ALLOWED_PROVIDERS + 1 }, (_, index) => `p${String(index)}`) }, schemaVersion: 1 }),
        ).toContain("more than");

        for (const bad of [1, null, "", " padded", "padded ", { id: "a" }]) {
            expect(parse({ providers: { allowed: [bad] }, schemaVersion: 1 }).ok).toBe(false);
        }
    });

    it("refuses a repeated providers key", () => {
        expect(rejected('{"providers":{"allowed":["a"]},"providers":{"allowed":["b"]},"schemaVersion":1}')).toContain("repeats a key");
    });
});

describe("parseOrganizationPolicy unsentText", () => {
    it("takes off and on, and refuses anything else rather than reading it as allowed", () => {
        expect(parse({ schemaVersion: 1, unsentText: "off" })).toEqual({ ok: true, policy: { schemaVersion: 1, unsentText: "off" } });
        expect(parse({ schemaVersion: 1, unsentText: "on" })).toEqual({ ok: true, policy: { schemaVersion: 1, unsentText: "on" } });
        expect(rejected({ schemaVersion: 1, unsentText: false })).toContain("unsentText must be one of off, on");
    });
});

describe("parseOrganizationPolicy retention", () => {
    it.each([30, 90, 365])("accepts a window of %i days, and keeps it through the stored text", (archivedDays) => {
        const result = parse({ retention: { archivedDays }, schemaVersion: 1 });

        expect(result).toEqual({ ok: true, policy: { retention: { archivedDays }, schemaVersion: 1 } });
        expect(result.ok && parse(serializeOrganizationPolicy(result.policy))).toEqual(result);
    });

    it.each([[0], [7], [89], [-30], ["90"], [null], [true], [90.5]])("refuses the window %j", (archivedDays) => {
        expect(rejected({ retention: { archivedDays }, schemaVersion: 1 })).toContain("retention.archivedDays must be one of 30, 90, 365");
    });

    it("refuses any other shape, so a slip never reads as a window", () => {
        expect(rejected({ retention: 90, schemaVersion: 1 })).toContain("retention must be an object");
        expect(rejected({ retention: null, schemaVersion: 1 })).toContain("retention must be an object");
        expect(rejected({ retention: {}, schemaVersion: 1 })).toContain("retention.archivedDays");
        expect(rejected({ retention: { archivedDays: 90, extra: 1 }, schemaVersion: 1 })).toContain("unknown key");
        expect(rejected('{"retention":{"archivedDays":365},"retention":{"archivedDays":30},"schemaVersion":1}')).toContain("repeats a key");
    });
});

describe("parseOrganizationPolicyForSave providers", () => {
    const save = (providers: ReadonlyArray<string>) => parseOrganizationPolicyForSave(JSON.stringify({ providers: { allowed: providers }, schemaVersion: 1 }));

    it("accepts every provider id a run can be served by", () => {
        expect(save(["openrouter", "google", "openai"]).ok).toBe(true);
        expect(save([...policyProviderIds()]).ok).toBe(true);
    });

    it("refuses an id no provider has, names it and the valid ids, and points Claude at openrouter", () => {
        for (const bad of ["anthropic", "OpenAI", "external"]) {
            const result = save(["openrouter", bad]);

            expect(result.ok).toBe(false);
            expect(result.ok ? "" : result.error).toContain(`"${bad}"`);
            expect(result.ok ? "" : result.error).toContain("openrouter, ");
            expect(result.ok ? "" : result.error).toContain("Claude models are served through");
        }
    });

    it("still reads a stored document with an unknown id, so it keeps failing closed", () => {
        const document = JSON.stringify({ providers: { allowed: ["anthropic"] }, schemaVersion: 1 });

        expect(parseOrganizationPolicy(document)).toMatchObject({ ok: true, policy: { providers: { allowed: ["anthropic"] } } });
        expect(readPolicyState(document)).toMatchObject({ kind: "policy" });
    });

    it("leaves a policy with no provider list to the other checks", () => {
        expect(parseOrganizationPolicyForSave('{"schemaVersion":1}').ok).toBe(true);
        expect(parseOrganizationPolicyForSave('{"schemaVersion":2}').ok).toBe(false);
    });
});

describe("parseOrganizationPolicy", () => {
    it("accepts the smallest policy", () => {
        expect(parse({ schemaVersion: 1 })).toEqual({ ok: true, policy: { schemaVersion: 1 } });
    });

    it("accepts a model lock, setting rules and a permission cap", () => {
        const result = parse({
            models: { allowed: ["model-a", "model-b"] },
            permissionCap: "ask",
            schemaVersion: 1,
            settings: { memoryEnabled: { locked: true, value: false }, threadSummariesEnabled: { locked: false, value: true } },
        });

        expect(result).toEqual({
            ok: true,
            policy: {
                models: { allowed: ["model-a", "model-b"] },
                permissionCap: "ask",
                schemaVersion: 1,
                settings: { memoryEnabled: { locked: true, value: false }, threadSummariesEnabled: { locked: false, value: true } },
            },
        });
    });

    it("accepts every managed setting with its own type", () => {
        const settings = Object.fromEntries(Object.keys(MANAGED_SETTINGS).map((key) => [key, { locked: true, value: true }]));

        expect(parse({ schemaVersion: 1, settings }).ok).toBe(true);
    });

    describe("unknown keys", () => {
        it("rejects an unknown top-level key", () => {
            expect(rejected({ memberLimit: 3, schemaVersion: 1 })).toContain('unknown key "memberLimit"');
        });

        it("rejects an unknown key inside models", () => {
            expect(rejected({ models: { allowed: ["a"], blocked: ["b"] }, schemaVersion: 1 })).toContain('unknown key "blocked"');
        });

        it("rejects an unknown key inside a setting rule", () => {
            expect(rejected({ schemaVersion: 1, settings: { memoryEnabled: { extra: 1, locked: true, value: true } } })).toContain('unknown key "extra"');
        });

        it("rejects an inherited object property name as a top-level key", () => {
            expect(rejected('{"schemaVersion":1,"__proto__":{}}')).toContain("unknown key");
            expect(rejected({ constructor: {}, schemaVersion: 1 })).toContain("unknown key");
        });
    });

    describe("repeated keys", () => {
        it("rejects a repeated key whose last value would hide an unknown rule", () => {
            expect(rejected('{"schemaVersion":1,"models":{"blocked":["x"]},"models":{"allowed":["a"]}}')).toContain("repeats a key");
        });

        it("rejects a repeated key inside a nested object", () => {
            expect(rejected('{"schemaVersion":1,"settings":{"memoryEnabled":{"locked":true,"locked":false,"value":true}}}')).toContain("repeats a key");
        });

        it("rejects a repeated key inside an object held by an array", () => {
            expect(rejected('{"schemaVersion":1,"models":{"allowed":[{"id":"a","id":"b"}]}}')).toContain("repeats a key");
        });

        it("treats an escaped spelling of a key as the same key", () => {
            expect(rejected(String.raw`{"schemaVersion":1,"\u0073chemaVersion":1}`)).toContain("repeats a key");
        });

        it("does not repeat the key back in the error", () => {
            const key = `k${"x".repeat(400)}`;

            expect(rejected(`{"schemaVersion":1,"${key}":1,"${key}":2}`).length).toBeLessThan(120);
        });

        it("accepts the same key in two different objects", () => {
            const result = parse(
                '{"schemaVersion":1,"settings":{"memoryEnabled":{"locked":true,"value":true},"threadSummariesEnabled":{"locked":false,"value":false}}}',
            );

            expect(result.ok).toBe(true);
        });

        it("accepts a document with no repeated key and parses it as before", () => {
            expect(parse('{"schemaVersion":1,"models":{"allowed":["a"]},"permissionCap":"ask"}')).toEqual({
                ok: true,
                policy: { models: { allowed: ["a"] }, permissionCap: "ask", schemaVersion: 1 },
            });
        });

        it("does not mistake a string value that looks like a key for one", () => {
            const result = parse(String.raw`{"schemaVersion":1,"models":{"allowed":["\"schemaVersion\":1","a\",\"allowed\":"]}}`);

            expect(result).toEqual({ ok: true, policy: { models: { allowed: ['"schemaVersion":1', 'a","allowed":'] }, schemaVersion: 1 } });
        });
    });

    describe("schemaVersion", () => {
        it("rejects a missing schemaVersion", () => {
            expect(rejected({})).toContain("schemaVersion is required");
        });

        it("rejects an unknown schemaVersion", () => {
            expect(rejected({ schemaVersion: 2 })).toContain("schemaVersion must be 1");
            expect(rejected({ schemaVersion: 0 })).toContain("schemaVersion must be 1");
        });

        it("rejects a schemaVersion of the wrong type", () => {
            expect(rejected({ schemaVersion: "1" })).toContain("schemaVersion must be 1");
            expect(rejected({ schemaVersion: null })).toContain("schemaVersion must be 1");
        });
    });

    describe("wrong types", () => {
        it.each([["null"], ["[]"], ['"text"'], ["1"], ["not json"], [""]])("rejects %s as the whole document", (text) => {
            expect(parse(text).ok).toBe(false);
        });

        it("rejects models that are not an object, or allowed that is not a list", () => {
            expect(rejected({ models: ["a"], schemaVersion: 1 })).toContain("models must be an object");
            expect(rejected({ models: { allowed: "a" }, schemaVersion: 1 })).toContain("models.allowed must be a list");
            expect(rejected({ models: {}, schemaVersion: 1 })).toContain("models.allowed must be a list");
        });

        it("rejects a model id that is not a plain non-empty string", () => {
            for (const bad of [1, null, "", " padded", "padded ", { id: "a" }, "x".repeat(501)]) {
                expect(parse({ models: { allowed: [bad] }, schemaVersion: 1 }).ok).toBe(false);
            }
        });

        it("rejects an empty or oversized model list and a repeated model", () => {
            expect(rejected({ models: { allowed: [] }, schemaVersion: 1 })).toContain("must not be empty");
            expect(
                rejected({ models: { allowed: Array.from({ length: MAX_ALLOWED_MODELS + 1 }, (_, index) => `m${String(index)}`) }, schemaVersion: 1 }),
            ).toContain("more than");
            expect(rejected({ models: { allowed: ["a", "a"] }, schemaVersion: 1 })).toContain("twice");
        });

        it("rejects a permission cap that is not off, ask or auto", () => {
            for (const bad of ["always", "", 1, null, ["ask"]]) {
                expect(parse({ permissionCap: bad, schemaVersion: 1 }).ok).toBe(false);
            }
        });

        it("accepts a thread mode ceiling of supervised or auto, and a policy with none", () => {
            expect(parse({ maxThreadMode: "supervised", schemaVersion: 1 })).toEqual({ ok: true, policy: { maxThreadMode: "supervised", schemaVersion: 1 } });
            expect(parse({ maxThreadMode: "auto", permissionCap: "ask", schemaVersion: 1 })).toEqual({
                ok: true,
                policy: { maxThreadMode: "auto", permissionCap: "ask", schemaVersion: 1 },
            });
            expect(parse({ schemaVersion: 1 })).toEqual({ ok: true, policy: { schemaVersion: 1 } });
        });

        it("rejects a thread mode ceiling that is not supervised or auto, full included", () => {
            for (const bad of ["full", "", "Auto", 1, null, ["auto"], { mode: "auto" }]) {
                expect(parse({ maxThreadMode: bad, schemaVersion: 1 }).ok).toBe(false);
            }

            expect(rejected({ maxThreadMode: "full", schemaVersion: 1 })).toContain("maxThreadMode must be one of supervised, auto");
        });

        it("accepts telemetry off or on, and rejects anything else", () => {
            expect(parse({ schemaVersion: 1, telemetry: "off" })).toEqual({ ok: true, policy: { schemaVersion: 1, telemetry: "off" } });
            expect(parse({ schemaVersion: 1, telemetry: "on" })).toEqual({ ok: true, policy: { schemaVersion: 1, telemetry: "on" } });

            for (const bad of [false, true, null, "", "Off", "none", ["off"], { off: true }]) {
                expect(rejected({ schemaVersion: 1, telemetry: bad })).toContain("telemetry must be one of off, on");
            }
        });

        it("rejects settings that are not an object, and a rule that is not an object", () => {
            expect(rejected({ schemaVersion: 1, settings: [] })).toContain("settings must be an object");
            expect(rejected({ schemaVersion: 1, settings: { memoryEnabled: true } })).toContain("settings.memoryEnabled must be an object");
        });

        it("rejects a locked flag or value of the wrong type, or either one missing", () => {
            expect(rejected({ schemaVersion: 1, settings: { memoryEnabled: { locked: "yes", value: true } } })).toContain("locked must be true or false");
            expect(rejected({ schemaVersion: 1, settings: { memoryEnabled: { value: true } } })).toContain("locked must be true or false");
            expect(rejected({ schemaVersion: 1, settings: { memoryEnabled: { locked: true, value: "on" } } })).toContain("value must be a boolean");
            expect(rejected({ schemaVersion: 1, settings: { memoryEnabled: { locked: true } } })).toContain("value must be a boolean");
        });
    });

    describe("settings that are not managed", () => {
        it("rejects a lock on an unknown key", () => {
            expect(rejected({ schemaVersion: 1, settings: { selectedModel: { locked: true, value: true } } })).toContain("is not a managed setting");
        });

        it("rejects a default on an unknown key as well", () => {
            expect(rejected({ schemaVersion: 1, settings: { notASetting: { locked: false, value: false } } })).toContain("is not a managed setting");
        });

        it("does not treat inherited object properties as managed keys", () => {
            for (const key of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
                expect(rejected(`{"schemaVersion":1,"settings":{"${key}":{"locked":true,"value":true}}}`)).toContain("is not a managed setting");
            }
        });
    });

    describe("size", () => {
        it("rejects a document above the size cap before parsing it", () => {
            expect(rejected(" ".repeat(MAX_POLICY_CHARS + 1))).toContain("larger than");
        });

        it("does not repeat a long key back in the error", () => {
            expect(rejected({ [`k${"x".repeat(400)}`]: 1, schemaVersion: 1 }).length).toBeLessThan(120);
        });
    });
});

describe("serializeOrganizationPolicy", () => {
    it("writes equal policies as equal text, whatever the input key order", () => {
        const first = parse(
            '{"permissionCap":"off","schemaVersion":1,"settings":{"threadSummariesEnabled":{"value":true,"locked":true},"memoryEnabled":{"value":false,"locked":false}},"models":{"allowed":["a"]}}',
        );
        const second = parse({
            models: { allowed: ["a"] },
            permissionCap: "off",
            schemaVersion: 1,
            settings: { memoryEnabled: { locked: false, value: false }, threadSummariesEnabled: { locked: true, value: true } },
        });

        if (!first.ok || !second.ok) {
            throw new Error("both policies are valid");
        }

        expect(serializeOrganizationPolicy(first.policy)).toBe(serializeOrganizationPolicy(second.policy));
    });

    it("round-trips through the parser", () => {
        const first = parse({ maxThreadMode: "supervised", models: { allowed: ["a", "b"] }, permissionCap: "auto", schemaVersion: 1 });

        if (!first.ok) {
            throw new Error("valid policy");
        }

        expect(parse(serializeOrganizationPolicy(first.policy))).toEqual(first);
    });
});

describe("permissionCapOf", () => {
    const document = (policy: object) => JSON.stringify({ schemaVersion: 1, ...policy });

    it("allows auto with no row, and with a policy that sets no cap", () => {
        expect(permissionCapOf(readPolicyState(undefined))).toBe("auto");
        expect(permissionCapOf(readPolicyState(null))).toBe("auto");
        expect(permissionCapOf(readPolicyState(document({ models: { allowed: ["m"] } })))).toBe("auto");
    });

    it("returns the cap the policy sets", () => {
        expect(permissionCapOf(readPolicyState(document({ permissionCap: "ask" })))).toBe("ask");
        expect(permissionCapOf(readPolicyState(document({ permissionCap: "off" })))).toBe("off");
    });

    it("caps a policy that can no longer be read at ask, never auto", () => {
        expect(permissionCapOf(readPolicyState("{ not json"))).toBe("ask");
        expect(permissionCapOf(readPolicyState(document({ permissionCap: "superuser" })))).toBe("ask");
    });
});

describe("the retired dailyBriefEnabled setting", () => {
    const stored = {
        models: { allowed: ["model-a"] },
        permissionCap: "ask",
        schemaVersion: 1,
        settings: { dailyBriefEnabled: { locked: true, value: true }, memoryEnabled: { locked: true, value: false } },
    };

    it("is no longer a managed setting", () => {
        expect(Object.keys(MANAGED_SETTINGS)).not.toContain("dailyBriefEnabled");
    });

    it("is accepted on read, ignored, and every other restriction is kept", () => {
        expect(parse(stored)).toEqual({
            ignoredSettings: ["dailyBriefEnabled"],
            ok: true,
            policy: {
                models: { allowed: ["model-a"] },
                permissionCap: "ask",
                schemaVersion: 1,
                settings: { memoryEnabled: { locked: true, value: false } },
            },
        });
    });

    it("is dropped from the text a save stores", () => {
        const saved = parseOrganizationPolicyForSave(JSON.stringify(stored));

        if (!saved.ok) {
            throw new Error(saved.error);
        }

        expect(saved.ignoredSettings).toEqual(["dailyBriefEnabled"]);
        expect(serializeOrganizationPolicy(saved.policy)).not.toContain("dailyBriefEnabled");
    });

    it("does not make the document unreadable whatever shape the entry has", () => {
        for (const entry of ["off", null, 3, { locked: "yes" }, { extra: 1, locked: true, value: true }]) {
            expect(parse({ ...stored, settings: { dailyBriefEnabled: entry } })).toMatchObject({ ignoredSettings: ["dailyBriefEnabled"], ok: true });
        }
    });

    it("still rejects an unknown key beside it", () => {
        expect(rejected({ ...stored, settings: { dailyBriefEnabled: { locked: true, value: true }, typoEnabled: { locked: true, value: true } } })).toContain(
            "not a managed setting",
        );
    });
});

describe("the shared parser's copies of backend constants", () => {
    it("agrees with the limits and the search model ids the backend enforces", () => {
        expect(MAX_POLICY_ENTRY_CHARS).toBe(MAX_LENGTH.short);
        expect(SHARED_EMBEDDING_ID).toBe(EMBEDDING_MODEL_ID);
        expect(SHARED_RERANK_ID).toBe(RERANK_MODEL_ID);
        expect(SHARED_PROVIDER).toBe(WORKERS_AI_PROVIDER);
    });
});
