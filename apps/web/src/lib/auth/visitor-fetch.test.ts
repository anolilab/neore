import { CLIENT_ADDRESS_HEADER, clientAddressKey, readClientAddress } from "@neore/client-address";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchSessionToken } from "./lunora-auth-start";
import { sendForVisitor } from "./visitor-fetch";

const BACKEND = "https://api.example.com";
const VISITOR = { "cf-connecting-ip": "203.0.113.7", cookie: "neore.session_token=s" };

describe("a request the web Worker makes for a visitor", () => {
    const sent = vi.fn<typeof fetch>();
    let key: string;

    beforeEach(async () => {
        key = await clientAddressKey("shared");
        vi.stubEnv("CLIENT_ADDRESS_KEY", key);
        sent.mockReset();
        sent.mockImplementation(async () => Response.json({ token: "a.b.c" }));
        vi.stubGlobal("fetch", sent);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    const arrived = async () => {
        const [input, init] = sent.mock.calls[0]!;

        return await readClientAddress(new Request(input as RequestInfo, init), key);
    };

    it("says where the visitor is, for the token of a page load too", async () => {
        await fetchSessionToken(BACKEND, new Headers(VISITOR), { cookiePrefix: "neore" });

        await expect(arrived()).resolves.toBe("203.0.113.7");
    });

    it("keeps method, body and headers of the call", async () => {
        await sendForVisitor(`${BACKEND}/_lunora/rpc`, { body: "{}", headers: { authorization: "Bearer t" }, method: "POST" }, new Headers(VISITOR));

        const [, init] = sent.mock.calls[0]!;

        expect(init).toMatchObject({ body: "{}", method: "POST" });
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer t");
        await expect(arrived()).resolves.toBe("203.0.113.7");
    });

    it("drops what the visitor claims where nothing can be signed", async () => {
        vi.stubEnv("CLIENT_ADDRESS_KEY", "");

        const claimed = new Headers({ ...VISITOR, [CLIENT_ADDRESS_HEADER]: "1,198.51.100.1,00", "x-real-ip": "198.51.100.1" });

        await sendForVisitor(`${BACKEND}/api/auth/token`, { headers: claimed }, claimed);

        const headers = new Headers(sent.mock.calls[0]![1]?.headers);

        expect(headers.has(CLIENT_ADDRESS_HEADER)).toBe(false);
        expect(headers.has("x-real-ip")).toBe(false);
    });
});
