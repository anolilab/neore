/**
 * A key names no organization, project, bot or skill, so a send on a new thread brings no organization content into the run: the
 * thread is filed personal and the run reads nothing of an organization's chats, projects or shared skills. This pins what the route hands
 * the chat start, so a field that could carry one cannot be added without this test being read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ROUTES } from "./routes";
import { zChatRequestSchema } from "./schemas";

const { runChatStart } = vi.hoisted(() => {
    return { runChatStart: vi.fn() };
});

vi.mock("../chat/http", () => {
    return { runChatStart };
});

const chatRoute = ROUTES.find((candidate) => candidate.operationId === "createChat");

const NAMES_CONTENT = /organization|project|bot|skill/iu;

describe("POST /chat on a new thread", () => {
    beforeEach(() => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", "test-secret");
        runChatStart.mockResolvedValue(Response.json({ error: "stop here" }, { status: 500 }));
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        runChatStart.mockReset();
    });

    it("hands the chat start no organization, project, bot or skill, and marks the run as an outside agent's", async () => {
        await chatRoute
            ?.handler({
                body: { prompt: "hello", stream: false },
                ctx: {},
                identity: { userId: "key-owner" },
                params: {},
                query: {},
            } as never)
            .catch(() => undefined);

        const [, body, , options] = runChatStart.mock.calls[0] as [unknown, Record<string, unknown>, string, Record<string, unknown>];

        expect(Object.keys(body).toSorted((a, b) => a.localeCompare(b))).toEqual(["mode", "model", "prompt"]);
        expect(options).toMatchObject({ origin: "outside_agent" });
    });

    it("accepts no field that names an organization, project, bot or skill", () => {
        const fields = Object.keys(zChatRequestSchema.shape);

        expect(fields.length).toBeGreaterThan(0);
        expect(fields.filter((field) => NAMES_CONTENT.test(field))).toEqual([]);
    });
});
