/**
 * Route handlers load on their first request (`lazy` and the inline `import()`s in
 * `http.ts`), so a wrong module path, export name or route registration would only
 * show at runtime. These send a first request through the real router and check
 * that it reaches the handler the route names.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
    MAX_CHAT_EDIT_BODY_BYTES,
    MAX_CHAT_SEND_BODY_BYTES,
    MAX_MCP_RESOURCE_BODY_BYTES,
    MAX_MCP_TOOL_BODY_BYTES,
    MAX_OPTIMIZER_BODY_BYTES,
    MAX_RECORDING_BODY_BYTES,
    MAX_SAVED_PROMPT_BODY_BYTES,
} from "./chat/lib/body-limits";

const chatStartHttpAction = vi.fn(async () => new Response("chat started", { status: 202 }));
const handleUploadRequest = vi.fn(async () => new Response(null, { status: 201 }));

const editMessageHttpAction = vi.fn(async (_context: unknown, request: Request) => new Response(await request.text(), { status: 202 }));

vi.mock("./chat/http", () => {
    return { chatStartHttpAction, editMessageHttpAction };
});

const transcribeRecording = vi.fn();

vi.mock("./voice/transcription-http", () => {
    return { transcribeRecording };
});

vi.mock("./lib/upload-route", () => {
    return { handleUploadRequest, refuseDeclaredPurpose: () => undefined };
});

const lunoraCtx = { auth: { userId: undefined } };
const files = { bucket: "files" };

let httpApp: typeof import("./http").httpApp;

beforeAll(async () => {
    vi.stubEnv("ADMIN", "admin@test.com");
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-that-is-long-enough");
    vi.stubEnv("ENCRYPTION_KEY", btoa("k".repeat(32)));
    vi.stubEnv("ENVIRONMENT", "development");
    vi.stubEnv("JWKS", '{"keys":[]}');
    vi.stubEnv("SITE_URL", "http://localhost:5173");

    ({ httpApp } = await import("./http"));
});

afterAll(() => {
    vi.unstubAllEnvs();
});

const send = async (path: string, init: RequestInit, context: object = lunoraCtx): Promise<Response> =>
    await httpApp.request(path, init, { __lunoraCtx: context, FILES: files });

// Signed in, with what picking a thread's shard and running on it take.
const signedInCtx = {
    auth: { userId: "user-1" },
    forShard: () => {
        return { runMutation: async () => null, runQuery: async () => null };
    },
};

describe("lazy HTTP routes", () => {
    it("loads the chat module on the first /chat/start and hands it the request", async () => {
        const response = await send("/chat/start", { body: JSON.stringify({ prompt: "hi" }), method: "POST" });

        expect(response.status).toBe(202);
        await expect(response.text()).resolves.toBe("chat started");
        expect(chatStartHttpAction).toHaveBeenCalledOnce();

        const [context, request] = chatStartHttpAction.mock.calls[0] as unknown as [unknown, Request];

        expect(context).toBe(lunoraCtx);
        expect(new URL(request.url).pathname).toBe("/chat/start");
        await expect(request.json()).resolves.toStrictEqual({ prompt: "hi" });
    });

    const cappedRoutes = [
        ["/chat/media", MAX_CHAT_SEND_BODY_BYTES],
        ["/chat/edit", MAX_CHAT_EDIT_BODY_BYTES],
        ["/chat/improve-prompt", MAX_OPTIMIZER_BODY_BYTES],
        ["/chat/optimize-system-prompt", MAX_OPTIMIZER_BODY_BYTES],
        ["/chat/iterate-prompt", MAX_OPTIMIZER_BODY_BYTES],
        ["/prompts/optimize", MAX_SAVED_PROMPT_BODY_BYTES],
        ["/mcp/resource", MAX_MCP_RESOURCE_BODY_BYTES],
        ["/mcp/tool", MAX_MCP_TOOL_BODY_BYTES],
        ["/voice/transcribe", MAX_RECORDING_BODY_BYTES],
    ] as const;

    it.each(cappedRoutes)("answers 413 for a signed-in body past the cap on %s", async (path, cap) => {
        const response = await send(path, { body: "x".repeat(cap + 1), method: "POST" }, signedInCtx);

        expect(response.status).toBe(413);
    });

    it.each(cappedRoutes)("answers 401 to a signed-out request on %s without reading its body", async (path) => {
        const pull = vi.fn();
        const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });

        const response = await send(path, { body, duplex: "half", method: "POST" } as RequestInit);

        expect(response.status).toBe(401);
        expect(pull).not.toHaveBeenCalled();
    });

    it("hands a body under the cap to the handler through the thread-shard routing", async () => {
        const body = JSON.stringify({ messageId: "message-1", threadId: "thread-1" });

        const response = await send("/chat/edit", { body, method: "POST" }, signedInCtx);

        expect(response.status).toBe(202);
        await expect(response.text()).resolves.toBe(body);
    });

    it("hands a recording's bytes and the gateway's binding to the voice module", async () => {
        const fetch = vi.fn(async () => Response.json({ text: "hi" }));

        transcribeRecording.mockImplementation(async (_context: unknown, request: Request, gateway: (url: string) => Promise<Response>) => {
            await gateway("https://llm-gateway.internal/internal/transcription");

            return new Response(await request.arrayBuffer());
        });

        const response = await httpApp.request(
            "/voice/transcribe?durationMs=2000",
            { body: new Uint8Array([1, 2, 3]), method: "POST" },
            { __lunoraCtx: signedInCtx, SERVICE_LLM_GATEWAY: { fetch } },
        );

        expect(new Uint8Array(await response.arrayBuffer())).toStrictEqual(new Uint8Array([1, 2, 3]));
        expect(fetch).toHaveBeenCalledOnce();
    });

    it("loads the upload module on the first TUS create and passes the FILES bucket", async () => {
        const response = await send("/uploads", { headers: { "Tus-Resumable": "1.0.0", "Upload-Length": "4" }, method: "POST" });

        expect(response.status).toBe(201);
        expect(handleUploadRequest).toHaveBeenCalledOnce();

        const [context, request, bucket] = handleUploadRequest.mock.calls[0] as unknown as [unknown, Request, unknown];

        expect(context).toBe(lunoraCtx);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/uploads");
        expect(bucket).toBe(files);
    });

    it("routes a PATCH to an upload id to the same lazily loaded handler", async () => {
        handleUploadRequest.mockClear();

        await send("/uploads/abc123", { body: "data", headers: { "Tus-Resumable": "1.0.0", "Upload-Offset": "0" }, method: "PATCH" });

        expect(handleUploadRequest).toHaveBeenCalledOnce();

        const [, request] = handleUploadRequest.mock.calls[0] as unknown as [unknown, Request];

        expect(new URL(request.url).pathname).toBe("/uploads/abc123");
    });
});
