/** A key that is not a thread's owner is refused with 409 `conflict` while the owner has a request open that only they can answer. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OWNER_REQUEST_OPEN_CODE } from "../chat/lib/owner-guard-codes";
import { ROUTES } from "./routes";

const { runChatStart } = vi.hoisted(() => {
    return { runChatStart: vi.fn() };
});

vi.mock("../chat/http", () => {
    return { runChatStart };
});

const chatRoute = ROUTES.find((candidate) => candidate.operationId === "createChat");

describe("POST /chat into a thread the owner has a request open in", () => {
    beforeEach(() => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", "test-secret");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        runChatStart.mockReset();
    });

    it("documents the 409 and answers conflict with the code in its details", async () => {
        runChatStart.mockResolvedValue(
            Response.json({ code: OWNER_REQUEST_OPEN_CODE, error: OWNER_REQUEST_OPEN_CODE, message: "The owner has a request open." }, { status: 409 }),
        );

        expect(chatRoute?.mayConflict).toBe(true);
        await expect(
            chatRoute?.handler({
                body: { prompt: "hello", stream: false, threadId: "t1" },
                ctx: {},
                identity: { userId: "key-owner" },
                params: {},
                query: {},
            } as never),
        ).rejects.toMatchObject({ code: "conflict", details: { code: OWNER_REQUEST_OPEN_CODE }, status: 409 });
    });
});
