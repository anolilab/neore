/**
 * One reference id through both boundaries a send crosses, with the real functions of each: the gateway's request validation
 * (`services/llm-gateway/src/middleware/input-validation.ts`, which answers 400 for an id it does not know) and the backend's
 * `resolveMediaReferences` (which resolves it or answers 404). An id one side accepts and the other refuses fails here.
 */
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { resolveMediaReferences } from "./http";

const ROW_KIND = /^(?:file|doc):/u;
// Loaded by a computed path so the backend's type check does not compile the gateway's sources under its own settings.
const gatewayModule = new URL("../../../services/llm-gateway/src/middleware/input-validation.ts", import.meta.url).href;
const { chatInputValidationMiddleware } = (await import(gatewayModule)) as { chatInputValidationMiddleware: MiddlewareHandler };

const THREAD_ID = "k17a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const MESSAGE_ID = "k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";
const SIGNED_URL = "https://files.example.test/signed-from-key.png";

const gatewayStatus = async (referenceIds: string[], referenceImages: string[]): Promise<number> => {
    const app = new Hono();

    app.post("/v1/chat", chatInputValidationMiddleware, (c) => c.json({ ok: true }));

    const response = await app.fetch(
        new Request("http://localhost/v1/chat", {
            body: JSON.stringify({ model: "gpt-4o-mini", referenceIds, referenceImages }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
        }),
    );

    return response.status;
};

const resolved = async (referenceIds: string[], referenceImages: string[]) => {
    const runQuery = vi.fn(async () => {
        return { keys: referenceIds.map(() => "agent-files/aaaa/00000000-0000-4000-8000-000000000001"), refused: false };
    });
    // The vault check as `reference-gate.ts` answers an id of no kind it knows: refused.
    const gate = vi.fn(async (_reference: unknown, args: { referenceIds: string[] }) => {
        return { chatIds: [], refused: args.referenceIds.some((id) => !ROW_KIND.test(id)), storageKeys: [] };
    });
    const context = {
        forShard: () => {
            return { runQuery: gate };
        },
        runQuery,
        storage: { getSignedUrl: async () => SIGNED_URL },
    };

    return await resolveMediaReferences(context as never, {
        referenceIds,
        references: referenceImages,
        threadId: THREAD_ID,
        unlockProof: undefined,
        userId: "u",
    });
};

describe("a gallery tick's reference id, across the gateway and the backend", () => {
    it("passes the gateway's check and is resolved to a URL the server signed", async () => {
        const ids = [`msg:${MESSAGE_ID}:0`, `msg:${MESSAGE_ID}:12`];
        const urls = ["https://x.test/a.png", "https://x.test/b.png"];

        await expect(gatewayStatus(ids, urls)).resolves.toBe(200);
        await expect(resolved(ids, urls)).resolves.toEqual([SIGNED_URL, SIGNED_URL]);
    });

    it("is refused by the gateway exactly where the backend refuses it", async () => {
        for (const id of ["msg:x", "msg:x:-1", "msg:x:1234", "msg::1", "msg:x:1:2", "MSG:x:1", "msg:x:1.5"]) {
            await expect(gatewayStatus([id], ["https://x.test/a.png"])).resolves.toBe(400);
            await expect(resolved([id], ["https://x.test/a.png"])).resolves.toBeNull();
        }
    });
});
