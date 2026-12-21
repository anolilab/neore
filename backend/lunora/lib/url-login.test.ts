import { describe, expect, it } from "vitest";

import { urlCarriesLogin } from "./url-login";

describe(urlCarriesLogin, () => {
    const WITH_LOGIN = ["https://user:secret@docs.example/mcp", "https://token@docs.example/mcp", "https://:secret@docs.example/mcp"]; // secret-scanner:allow

    it.each(WITH_LOGIN)("is true for %s", (url) => {
        expect(urlCarriesLogin(url)).toBe(true);
    });

    it.each(["https://docs.example/mcp?user=a@b", "https://docs.example/@mcp", "not an address", ""])("is false for %s", (url) => {
        expect(urlCarriesLogin(url)).toBe(false);
    });
});
