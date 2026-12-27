import { describe, expect, it, vi } from "vitest";

import { createSendSessions } from "../send-sessions";
import { postAddToTurn } from "./post-add";

const input = { requestId: "r1", steer: true as const, text: "go left", threadId: "t1" };
const reply = (body: unknown, status = 200) => Response.json(body, { headers: { "content-type": "application/json" }, status });

const setup = (token: () => Promise<string | null> = async () => "jwt") => {
    const sessions = createSendSessions();
    const forget = vi.fn();
    const requests: { init: RequestInit; url: string }[] = [];
    const fetcher = {
        answer: async (): Promise<Response> => reply({ callId: "call-1", steered: true }),
        fetch: async (url: string, init: RequestInit): Promise<Response> => {
            requests.push({ init, url });

            return await fetcher.answer();
        },
    };
    const run = async (extra: { draftFrom?: "suggestion" } = {}) =>
        await postAddToTurn({ backendUrl: "https://backend.test", fetch: fetcher.fetch, forget, input: { ...input, ...extra }, sessions, token });

    return { fetcher, forget, requests, run, sessions };
};

describe("an add into the running turn", () => {
    it("posts one steer with the signed-in token, and carries where words the person did not type came from", async () => {
        const { forget, requests, run } = setup();

        expect(await run({ draftFrom: "suggestion" })).toMatchObject({ callId: "call-1", ok: true });
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe("https://backend.test/hosts/send");
        expect(new Headers(requests[0]?.init.headers).get("authorization")).toBe("Bearer jwt");
        expect(JSON.parse(String(requests[0]?.init.body))).toMatchObject({ draftFrom: "suggestion", steer: true, text: "go left" });
        expect(forget).not.toHaveBeenCalled();
    });

    it("sends nothing without a sign-in", async () => {
        const { requests, run } = setup(async () => null);

        expect(await run()).toEqual({ error: "not_authenticated", ok: false });
        expect(requests).toEqual([]);
    });

    it("sends nothing, and says there is no sign-in, when the token cannot be read", async () => {
        const { forget, requests, run } = setup(async () => {
            throw new Error("keychain locked");
        });

        expect(await run()).toEqual({ error: "not_authenticated", ok: false });
        expect(requests).toEqual([]);
        expect(forget).not.toHaveBeenCalled();
    });

    it("sends nothing, and forgets, when the sign-out came while the token was read", async () => {
        const gate = Promise.withResolvers<string>();
        const { forget, requests, run, sessions } = setup(async () => await gate.promise);
        const pending = run();

        sessions.signOut();
        gate.resolve("jwt");

        expect(await pending).toEqual({ error: "unreachable", ok: false });
        expect(requests).toEqual([]);
        expect(forget).toHaveBeenCalledOnce();
    });

    it("stops the request a sign-out finds under way, drops its answer and forgets", async () => {
        const { fetcher, forget, requests, run, sessions } = setup();

        fetcher.answer = async () => {
            sessions.signOut();

            // The request is gone with the session: its signal says so.
            expect((requests[0]?.init.signal as AbortSignal).aborted).toBe(true);

            return reply({ callId: "call-1", steered: true });
        };

        expect(await run()).toEqual({ error: "unreachable", ok: false });
        expect(forget).toHaveBeenCalledOnce();
    });

    it("sends nothing while a sign-out runs", async () => {
        const { requests, run, sessions } = setup();

        sessions.signOut();

        expect(await run()).toEqual({ error: "unreachable", ok: false });
        expect(requests).toEqual([]);
    });
});
