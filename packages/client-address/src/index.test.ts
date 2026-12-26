import { beforeAll, describe, expect, it } from "vitest";

import { CLIENT_ADDRESS_HEADER, CLIENT_ADDRESS_WINDOW_MS, clientAddressKey, readClientAddress, withClientAddress, WORKERS_ADDRESS } from ".";

const URL_OF_CALL = "https://api.example.com/api/auth/token?x=1";
const NOW = 1_800_000_000_000;

describe("the address of a person behind one of our Workers", () => {
    let key: string;

    beforeAll(async () => {
        key = await clientAddressKey("the secret the backend and the gateway share");
    });

    const sent = async (address: string | null, headers: HeadersInit = {}, over: { key?: string; method?: string; url?: string } = {}) =>
        await withClientAddress(headers, { address, key, method: "GET", now: NOW, url: URL_OF_CALL, ...over });
    const read = async (headers: HeadersInit, over: { method?: string; now?: number; url?: string } = {}) =>
        await readClientAddress(new Request(over.url ?? URL_OF_CALL, { headers, method: over.method ?? "GET" }), key, over.now ?? NOW);

    it.each(["203.0.113.7", "2001:db8::7"])("arrives as the Worker saw it: %s", async (address) => {
        await expect(read(await sent(address, { "cf-connecting-ip": "198.51.100.1" }))).resolves.toBe(address);
    });

    it("is the edge's own on a direct request", async () => {
        await expect(read({ "cf-connecting-ip": "203.0.113.7" })).resolves.toBe("203.0.113.7");
    });

    it.each([{}, { "cf-connecting-ip": WORKERS_ADDRESS }, { "cf-connecting-ip": "somewhere, else" }])("is not known from %j", async (headers) => {
        await expect(read(headers as HeadersInit)).resolves.toBeNull();
    });

    it("is never the caller's own word", async () => {
        const claimed = await sent(null, { [CLIENT_ADDRESS_HEADER]: "1,203.0.113.7,00", "x-real-ip": "203.0.113.7" });

        expect(claimed.has(CLIENT_ADDRESS_HEADER)).toBe(false);
        expect(claimed.has("x-real-ip")).toBe(false);
    });

    it.each([
        ["another path", {}, { url: "https://api.example.com/_lunora/rpc" }],
        ["another method", {}, { method: "POST" }],
        ["another time", {}, { now: NOW + CLIENT_ADDRESS_WINDOW_MS + 1 }],
        ["a time ahead", {}, { now: NOW - CLIENT_ADDRESS_WINDOW_MS - 1 }],
        ["another key", { key: "ab".repeat(32) }, {}],
    ])("does not hold for %s, and the sender's own address does not take its place", async (_, signed, asked) => {
        const headers = await sent("203.0.113.7", { "cf-connecting-ip": "203.0.113.7" }, signed);

        await expect(read(headers, asked)).resolves.toBeNull();
    });

    it("cannot be changed on the way", async () => {
        const headers = await sent("203.0.113.7");

        headers.set(CLIENT_ADDRESS_HEADER, headers.get(CLIENT_ADDRESS_HEADER)!.replace("203.0.113.7", "203.0.113.8"));

        await expect(read(headers)).resolves.toBeNull();
    });
});
