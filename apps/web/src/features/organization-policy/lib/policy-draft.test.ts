import { describe, expect, it } from "vitest";

import { checkDocument, documentText, EMPTY_POLICY, idsFromText, settingRuleOf, withAllowed, withKey, withSettingRule } from "./policy-draft";

describe("editing a policy", () => {
    it.each(["default-off", "default-on", "locked-off", "locked-on"] as const)("sets a setting to %s, and unset leaves no trace of it", (rule) => {
        const edited = withSettingRule(EMPTY_POLICY, "memoryEnabled", rule);

        expect(settingRuleOf(edited, "memoryEnabled")).toBe(rule);
        expect(settingRuleOf(edited, "dailyBriefEnabled")).toBe("unset");
        expect(withSettingRule(edited, "memoryEnabled", "unset")).toStrictEqual(EMPTY_POLICY);
    });

    it("keeps the other keys when one is taken out", () => {
        const policy = withKey(withKey(EMPTY_POLICY, "permissionCap", "ask"), "telemetry", "off");

        expect(withKey(policy, "permissionCap", undefined)).toStrictEqual({ schemaVersion: 1, telemetry: "off" });
    });

    it("lifts a list that was emptied, which the parser would refuse", () => {
        const listed = withAllowed(EMPTY_POLICY, "models", ["a"]);

        expect(listed.models).toStrictEqual({ allowed: ["a"] });
        expect(withAllowed(listed, "models", [])).toStrictEqual(EMPTY_POLICY);
    });

    it("reads ids by line or comma, each once and without spaces", () => {
        expect(idsFromText(" a \n\nb, a,\n c")).toStrictEqual(["a", "b", "c"]);
    });

    it("writes a document the server accepts", () => {
        const policy = withAllowed(withSettingRule(EMPTY_POLICY, "memoryEnabled", "locked-off"), "providers", ["openrouter"]);

        expect(checkDocument(documentText(policy))).toStrictEqual({ ok: true, policy });
        expect(checkDocument('{"schemaVersion":1,"providers":{"allowed":["nobody"]}}').ok).toBe(false);
    });
});
