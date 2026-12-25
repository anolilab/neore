/**
 * `POST /voice/transcribe`: what is refused has a status of its own and reaches no provider, and what is not answers at once,
 * keeps the connection busy, and ends with the text or the failure. The charge itself is `transcription.test.ts`.
 */
import type { HttpActionCtx } from "lunorash/server";
import { LunoraError } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_DICTATION_SECONDS } from "../lib/document-limits";
import { KEEP_ALIVE_MS, transcribeRecording } from "./transcription-http";

const { begin, limit, user } = vi.hoisted(() => {
    return {
        begin: vi.fn<(ctx: unknown, input: { audio: string; caller: unknown; seconds: number }) => Promise<() => Promise<string>>>(),
        limit: vi.fn<(...args: unknown[]) => Promise<{ ok: boolean }>>(),
        user: { current: undefined as { _id: string; activeOrganization?: { id: string }; plan?: string | null } | undefined },
    };
});

vi.mock("./lib/transcribe", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/transcribe")>()), beginTranscription: begin };
});
vi.mock("../auth/lib/helper", () => {
    return { getCurrentUserInternal: async () => user.current };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), checkRateLimit: limit };
});

const waitUntil = vi.fn();
const gateway = vi.fn();

const post = async (body: Uint8Array<ArrayBuffer>, durationMs: number | string = 2000): Promise<Response> =>
    await transcribeRecording(
        { waitUntil } as unknown as HttpActionCtx,
        new Request(`https://backend/voice/transcribe?durationMs=${String(durationMs)}`, { body, method: "POST" }),
        gateway,
    );

const RECORDING = new Uint8Array([1, 2, 3, 4]);

beforeEach(() => {
    vi.clearAllMocks();
    user.current = { _id: "u1", activeOrganization: { id: "org-1" }, plan: null };
    limit.mockResolvedValue({ ok: true });
    begin.mockResolvedValue(async () => "hello there");
});

afterEach(() => {
    vi.useRealTimers();
});

describe(transcribeRecording, () => {
    it("answers the text of the recording's own bytes, for the signed-in person and their organization", async () => {
        const recording = new Uint8Array(100_000).map((_value, index) => index % 251);
        const response = await post(recording);

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
        await expect(response.json()).resolves.toStrictEqual({ text: "hello there" });

        const input = begin.mock.calls[0]?.[1];

        expect(input).toMatchObject({ caller: { organizationId: "org-1", plan: null, userId: "u1" }, seconds: 23 });
        expect(Uint8Array.from(atob(input?.audio ?? ""), (character) => character.codePointAt(0) ?? 0)).toStrictEqual(recording);
        // The person may leave before the end: the charge is settled anyway.
        expect(waitUntil).toHaveBeenCalledOnce();
    });

    it("charges the longest recording no more than its length, whatever its encoder made of it", async () => {
        await post(new Uint8Array(3 * 1024 * 1024), MAX_DICTATION_SECONDS * 1000 + 200);

        expect(begin.mock.calls[0]?.[1].seconds).toBe(MAX_DICTATION_SECONDS);
    });

    it("sends spaces while the provider works, so the phone does not give up, and says at the end that it failed", async () => {
        vi.useFakeTimers();

        const provider = Promise.withResolvers<string>();

        begin.mockResolvedValue(async () => await provider.promise);

        const response = await post(RECORDING);
        const text = response.text();

        await vi.advanceTimersByTimeAsync(3 * KEEP_ALIVE_MS);
        provider.reject(new Error("502"));

        const body = await text;

        expect(body.startsWith("   {")).toBe(true);
        expect(JSON.parse(body)).toMatchObject({ error: { code: "TRANSCRIPTION_FAILED" } });
        expect(vi.getTimerCount()).toBe(0);
    });

    it("stops writing once the phone is gone", async () => {
        vi.useFakeTimers();

        const provider = Promise.withResolvers<string>();

        begin.mockResolvedValue(async () => await provider.promise);

        const response = await post(RECORDING);

        await response.body?.cancel();

        expect(vi.getTimerCount()).toBe(0);

        provider.resolve("nobody reads this");

        await expect(waitUntil.mock.calls[0]?.[0]).resolves.toStrictEqual({ text: "nobody reads this" });
    });

    it.each([
        ["FORBIDDEN", 403],
        ["TOO_MANY_REQUESTS", 429],
    ] as const)("gives a refusal (%s) its own status and words", async (code, status) => {
        begin.mockRejectedValue(new LunoraError(code, "Not today."));

        const response = await post(RECORDING);

        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toStrictEqual({ error: { code, message: "Not today." } });
    });

    it("tells nothing of an unexpected failure", async () => {
        begin.mockRejectedValue(new Error("secret detail"));

        const response = await post(RECORDING);

        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("secret detail");
    });

    it.each([
        ["no length", RECORDING, "", 400],
        ["a length past the limit", RECORDING, (MAX_DICTATION_SECONDS + 5) * 1000, 400],
        ["no audio", new Uint8Array(0), 2000, 400],
    ])("refuses %s before anything is charged", async (_case, body, durationMs, status) => {
        const response = await post(body, durationMs);

        expect(response.status).toBe(status);
        expect(begin).not.toHaveBeenCalled();
    });

    it("refuses a caller who is not signed in, and one who sends too many", async () => {
        limit.mockResolvedValue({ ok: false });

        const limited = await post(RECORDING);

        expect(limited.status).toBe(429);
        expect(limit).toHaveBeenCalledWith(expect.anything(), "voice/transcribe:free", { key: "u1", throws: false });

        user.current = undefined;

        const signedOut = await post(RECORDING);

        expect(signedOut.status).toBe(401);
        expect(begin).not.toHaveBeenCalled();
    });
});
