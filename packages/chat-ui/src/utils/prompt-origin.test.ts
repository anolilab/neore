import { describe, expect, it } from "vitest";

import { promptOriginOf } from "./prompt-origin";

const typed = { text: "hello", type: "text" };
const sentBy = (origin: unknown) => {
    return { ...typed, providerMetadata: { neore: { origin } } };
};

describe(promptOriginOf, () => {
    it("names what sent a prompt nobody typed, wherever its part stands, and nothing for any other message", () => {
        expect(promptOriginOf([null, typed, sentBy({ id: "k1", kind: "api_key", name: "CI" })])).toStrictEqual({ kind: "api_key", name: "CI" });
        expect(promptOriginOf([typed, sentBy(null)])).toBeUndefined();
        expect(promptOriginOf([])).toBeUndefined();
    });

    it.each([{ kind: "schedule", name: "Every day" }, { kind: "schedule" }, { kind: "constructor", name: "x" }, { kind: "api_key", name: 1 }, {}])(
        "still says that nobody typed it when this app does not know what sent it: %j",
        (origin) => {
            expect(promptOriginOf([sentBy(origin)])).toStrictEqual({ kind: "other" });
        },
    );
});
