import { describe, expect, it } from "vitest";

import { newCredentialedMcpServerNames } from "./mcp-url-credentials";

const LOGIN_URL = "https://user:secret@docs.example/mcp"; // secret-scanner:allow
const OLD_LOGIN_URL = "https://user:secret@old.example/mcp"; // secret-scanner:allow
const USERNAME_ONLY_URL = "https://token@docs.example/mcp"; // secret-scanner:allow

const server = (name: string, url: string) => {
    return { name, url };
};

describe("newCredentialedMcpServerNames", () => {
    it("names a new server whose address carries a login", () => {
        expect(newCredentialedMcpServerNames([server("Docs", LOGIN_URL)], [])).toEqual(["Docs"]);
        expect(newCredentialedMcpServerNames([server("Docs", USERNAME_ONLY_URL)], undefined)).toEqual(["Docs"]);
    });

    it("names a server whose address changed to one with a login", () => {
        expect(newCredentialedMcpServerNames([server("Docs", LOGIN_URL)], [server("Docs", "https://docs.example/mcp")])).toEqual(["Docs"]);
    });

    it("leaves a server already saved with a login alone, so another save is not blocked by it", () => {
        const saved = [server("Old", OLD_LOGIN_URL)];

        expect(newCredentialedMcpServerNames([...saved, server("New", "https://new.example/mcp")], saved)).toEqual([]);
    });

    it("accepts plain addresses and ignores a value that is not an address", () => {
        expect(newCredentialedMcpServerNames([server("A", "https://a.example/mcp?x=1"), server("B", "not a url")], [])).toEqual([]);
    });
});
