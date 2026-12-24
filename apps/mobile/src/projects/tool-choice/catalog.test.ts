import { describe, expect, it } from "vitest";

import { choosableKeys, isOptionOn, serverOptionsOf, withToggled } from "./catalog";
import { TOOL_CHOICE_LOCALES, toolChoiceText } from "./text";

const connected = { hasRefreshToken: true, status: "connected" };

describe(serverOptionsOf, () => {
    it("offers the servers the person added, then the connected apps", () => {
        const options = serverOptionsOf({
            connectors: [{ connection: connected, name: "Linear", slug: "linear" }],
            mcpServers: [{ name: "Docs", url: "https://docs.example.com/mcp" }],
        });

        expect(options.map((option) => option.name)).toStrictEqual(["Docs", "Linear"]);
        expect(options.map((option) => option.key.split("=", 1)[0])).toStrictEqual(["mcp", "connector"]);
        expect(options.every((option) => !option.isShared)).toBe(true);
    });

    it("leaves out an app that is not connected or cannot refresh an expired sign-in", () => {
        const options = serverOptionsOf({
            connectors: [
                { connection: undefined, name: "Never connected", slug: "never" },
                { connection: { hasRefreshToken: false, status: "expired" }, name: "Expired", slug: "expired" },
                { connection: { hasRefreshToken: true, status: "expired" }, name: "Refreshable", slug: "refreshable" },
                { connection: { hasRefreshToken: false, status: "error" }, name: "Retried", slug: "retried" },
            ],
            mcpServers: [],
        });

        expect(options.map((option) => option.name)).toStrictEqual(["Refreshable", "Retried"]);
    });

    it("shows two servers at one address as shared, never hides them", () => {
        const options = serverOptionsOf({
            connectors: [],
            mcpServers: [
                { name: "One", url: "https://same.example.com/mcp" },
                { name: "Two", url: "https://same.example.com/mcp" },
                { name: "Own", url: "https://own.example.com/mcp" },
            ],
        });

        expect(options.map((option) => [option.name, option.isShared])).toStrictEqual([
            ["One", true],
            ["Two", true],
            ["Own", false],
        ]);
        // "Only these" starts from the servers a key can name alone.
        expect(choosableKeys(options)).toStrictEqual([options[2]?.key]);
    });
});

describe(withToggled, () => {
    it("adds a key once and removes it", () => {
        expect(withToggled(["a"], "b", true)).toStrictEqual(["a", "b"]);
        expect(withToggled(["a", "b"], "b", true)).toStrictEqual(["a", "b"]);
        expect(withToggled(["a", "b"], "a", false)).toStrictEqual(["b"]);
    });

    it("keeps a saved key the list no longer offers, and may end empty (none)", () => {
        expect(withToggled(["gone", "a"], "a", false)).toStrictEqual(["gone"]);
        expect(withToggled(["a"], "a", false)).toStrictEqual([]);
    });

    it("starts from none when there was no choice", () => {
        expect(withToggled(undefined, "a", true)).toStrictEqual(["a"]);
    });
});

describe(isOptionOn, () => {
    const option = { isShared: false, key: "mcp=x", name: "X" };

    it("reads off for no choice, on for a named server, and never on for a shared address", () => {
        expect(isOptionOn(undefined, option)).toBe(false);
        expect(isOptionOn(["mcp=x"], option)).toBe(true);
        expect(isOptionOn(["mcp=x"], { ...option, isShared: true })).toBe(false);
        expect(isOptionOn([], option)).toBe(false);
    });
});

describe("the tool choice words", () => {
    it("has every key in every locale", () => {
        const english = Object.keys(toolChoiceText("en")).toSorted((a, b) => a.localeCompare(b));

        for (const locale of TOOL_CHOICE_LOCALES) {
            expect(Object.keys(toolChoiceText(locale)).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(english);
        }
    });
});
