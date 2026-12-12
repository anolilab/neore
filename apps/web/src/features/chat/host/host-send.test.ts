import { forgetAllUnlockProofs, rememberUnlockProof } from "@neore/client-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/server-functions", () => {
    return { default: async () => "token-1" };
});
vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "https://backend.test" } };
});

const { sendHostMessage } = await import("./host-send");

const INPUT = { requestId: "r1", text: "fix it", threadId: "t1" };

const answering = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status }));

describe("sendHostMessage", () => {
    afterEach(() => {
        forgetAllUnlockProofs();
    });

    it("carries the thread's unlock proof, and only that thread's", async () => {
        rememberUnlockProof("t1", "proof-1", Date.now() + 60_000);

        const fetcher = answering(200, { duplicate: true });

        await sendHostMessage(INPUT, { fetch: fetcher as never });
        await sendHostMessage({ ...INPUT, threadId: "t2" }, { fetch: fetcher as never });

        const calls = fetcher.mock.calls as unknown as [URL, RequestInit][];
        const bodies = calls.map(([, init]) => JSON.parse(init.body as string) as Record<string, unknown>);

        expect(bodies[0]).toEqual({ ...INPUT, unlockProof: "proof-1" });
        expect(bodies[1]).not.toHaveProperty("unlockProof");
    });

    it("posts the prompt with the caller's bearer to the backend, and nowhere else", async () => {
        const fetcher = answering(200, { messageId: "m1", streamId: "s1", streamToken: "x" });

        await expect(sendHostMessage(INPUT, { fetch: fetcher as never })).resolves.toEqual({ ok: true, streamId: "s1" });

        const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];

        expect(url.href).toBe("https://backend.test/hosts/send");
        expect(init.method).toBe("POST");
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer token-1");
        expect(JSON.parse(init.body as string)).toEqual(INPUT);
    });

    it("treats a repeat of an earlier request as sent, and says so with the turn that request started", async () => {
        await expect(sendHostMessage(INPUT, { fetch: answering(200, { duplicate: true }) as never })).resolves.toEqual({ duplicate: true, ok: true });
        await expect(sendHostMessage(INPUT, { fetch: answering(200, { duplicate: true, streamId: "s0" }) as never })).resolves.toEqual({
            duplicate: true,
            ok: true,
            streamId: "s0",
        });
    });

    it("names why the backend refused, and calls anything else unreachable", async () => {
        await expect(sendHostMessage(INPUT, { fetch: answering(409, { error: "offline" }) as never })).resolves.toEqual({ error: "offline", ok: false });
        await expect(sendHostMessage(INPUT, { fetch: answering(409, { error: "turn_running" }) as never })).resolves.toEqual({
            error: "turn_running",
            ok: false,
        });
        await expect(sendHostMessage(INPUT, { fetch: answering(409, { error: "session_starting" }) as never })).resolves.toEqual({
            error: "session_starting",
            ok: false,
        });
        await expect(sendHostMessage(INPUT, { fetch: answering(409, { error: "fork_pending" }) as never })).resolves.toEqual({
            error: "fork_pending",
            ok: false,
        });
        await expect(sendHostMessage(INPUT, { fetch: answering(403, { error: "not_allowed" }) as never })).resolves.toEqual({
            error: "not_allowed",
            ok: false,
        });
        await expect(sendHostMessage(INPUT, { fetch: answering(403, { error: "left_organization" }) as never })).resolves.toEqual({
            error: "left_organization",
            ok: false,
        });
        await expect(sendHostMessage(INPUT, { fetch: answering(500, { error: "something new" }) as never })).resolves.toEqual({
            error: "unreachable",
            ok: false,
        });
        await expect(sendHostMessage(INPUT, { fetch: vi.fn(async () => new Response("<html>", { status: 502 })) as never })).resolves.toEqual({
            error: "unreachable",
            ok: false,
        });
        await expect(
            sendHostMessage(INPUT, {
                fetch: vi.fn(async () => {
                    throw new TypeError("network connection lost");
                }) as never,
            }),
        ).resolves.toEqual({ error: "unreachable", ok: false });
    });
});
