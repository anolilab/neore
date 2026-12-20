import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";

import { RETURN_TO_HEADER, withVerificationReturn } from "./verification-return";

/**
 * The real better-auth routes with the same mail hook as `auth.ts`: an unverified password sign-in sends the header, and the
 * link in the mail, once followed, redirects to the destination (not `/`).
 */
const BASE = "https://app.test";

const makeAuth = (sent: { url: string }[], sendOnSignUp = false) =>
    betterAuth({
        baseURL: BASE,
        database: memoryAdapter({ account: [], session: [], user: [], verification: [] }),
        emailAndPassword: { enabled: true, requireEmailVerification: true },
        emailVerification: {
            sendOnSignIn: true,
            sendOnSignUp,
            sendVerificationEmail: async ({ url }, request) => {
                sent.push({ url: withVerificationReturn(url, request?.headers.get(RETURN_TO_HEADER)) });
            },
        },
        secret: "test-secret-test-secret-test-secret-00",
    });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`${BASE}/api/auth${path}`, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", origin: BASE, ...headers },
        method: "POST",
    });

const followVerificationLink = async (destination: string | undefined) => {
    const sent: { url: string }[] = [];
    const auth = makeAuth(sent);

    await auth.handler(post("/sign-up/email", { email: "ada@example.com", name: "Ada", password: "correct horse battery" }));
    sent.length = 0;

    const signIn = await auth.handler(
        post("/sign-in/email", { email: "ada@example.com", password: "correct horse battery" }, destination ? { [RETURN_TO_HEADER]: destination } : {}),
    );

    expect(signIn.status).toBe(403);
    expect(sent).toHaveLength(1);

    return auth.handler(new Request(sent[0]!.url, { headers: { origin: BASE } }));
};

describe("the verification link of an unverified password sign-in", () => {
    it("redirects to the destination the sign-in sent", async () => {
        const response = await followVerificationLink("/chat/thread-7?model=x#message-1:2");

        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/chat/thread-7?model=x#message-1:2");
    });

    it.each([undefined, "//evil.test/x", "https://evil.test/x"])("still redirects to / for %j, never to another origin", async (destination) => {
        const response = await followVerificationLink(destination);

        expect(response.headers.get("location")).toBe("/");
    });
});

const followSignUpLink = async (callbackURL: string) => {
    const sent: { url: string }[] = [];
    const auth = makeAuth(sent, true);

    await auth.handler(post("/sign-up/email", { callbackURL, email: "ada@example.com", name: "Ada", password: "correct horse battery" }));

    expect(sent).toHaveLength(1);

    return { response: await auth.handler(new Request(sent[0]!.url, { headers: { origin: BASE } })), url: sent[0]!.url };
};

describe("the verification link of a sign-up", () => {
    it.each([`${BASE}/snapshot/abc123`, `${BASE}/de/snapshot/abc123`, `${BASE}//snapshot/abc123`])(
        "carries / and no token when the sign-up's callbackURL is %s",
        async (callbackURL) => {
            const { response, url } = await followSignUpLink(callbackURL);

            expect(url).not.toContain("abc123");
            expect(response.headers.get("location")).toBe("/");
        },
    );

    it("keeps an ordinary callbackURL", async () => {
        const { response } = await followSignUpLink(`${BASE}/chat/thread-7`);

        expect(response.headers.get("location")).toBe(`${BASE}/chat/thread-7`);
    });
});
