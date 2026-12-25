import { describe, expect, it } from "vitest";

import { destinationKey, emptyDestination, fitsDestination, isSavableSecret, MCP_DESTINATION, savesSecret, uniquelyNamed } from "./secret-destination";

const SERVERS = [{ name: "Linear" }];
const header = (over: Partial<ReturnType<typeof emptyDestination>> = {}) => {
    return { ...emptyDestination(MCP_DESTINATION), server: "Linear", ...over };
};

describe("where a secret can go", () => {
    it("takes a provider key, and a header on a server the person has", () => {
        expect(fitsDestination(" gsk_abc ", emptyDestination("groq"), [])).toBe(true);
        expect(fitsDestination("Bearer abc", header(), SERVERS)).toBe(true);
        // Judged as it is stored: its outer spaces count, a line break a paste brought does not.
        expect(fitsDestination(`${"a".repeat(499)} \n`, emptyDestination("groq"), [])).toBe(true);
        expect(fitsDestination(`${"a".repeat(500)} `, emptyDestination("groq"), [])).toBe(false);
    });

    it.each([
        ["nothing chosen", "abc", emptyDestination(), SERVERS],
        ["an empty value", "\n", emptyDestination("groq"), SERVERS],
        ["a value with a line break", "a\nb", emptyDestination("groq"), SERVERS],
        ["a key longer than a provider key", "a".repeat(501), emptyDestination("groq"), SERVERS],
        ["a server the person does not have", "abc", header({ server: "Other" }), SERVERS],
        ["no header name", "abc", header({ header: " " }), SERVERS],
    ])("refuses %s", (_case, value, destination, servers) => {
        expect(fitsDestination(value, destination, servers)).toBe(false);
    });

    it("tells a place that stores the secret from a choice that does not, and a value nothing can store", () => {
        expect(savesSecret(header())).toBe(true);
        expect(savesSecret(emptyDestination("leave-out"))).toBe(false);
        expect(isSavableSecret("line one\nline two")).toBe(false);
    });

    it("knows the same header whatever its case, and offers no server whose name another one has", () => {
        expect(destinationKey(header({ header: "authorization " }))).toBe(destinationKey(header()));
        expect(uniquelyNamed([{ name: "a" }, { name: "b" }, { name: "a" }])).toStrictEqual([{ name: "b" }]);
    });
});
