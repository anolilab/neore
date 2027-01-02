import { beforeEach, describe, expect, it, vi } from "vitest";

import { hostSendHttpAction } from "./send";

const caller = vi.hoisted(() => {
    return { user: null as null | { _id: string; plan?: string | null } };
});

vi.mock("../auth/lib/helper", () => {
    return { getCurrentUserInternal: async () => caller.user };
});

const PERSONAL = { organizationId: null };

/** An HTTP action's context: the sign-in names session `s-1`, which `getSessionOrganizationForCap` places as `placed`. */
const contextOf = (runMutation: unknown, placed: null | { organizationId: string | null } = PERSONAL, sessionId: string | null = "s-1") =>
    ({
        auth: { getIdentity: async () => (sessionId === null ? {} : { sessionId }) },
        runMutation,
        runQuery: vi.fn(async () => placed),
    }) as never;

const post = (body: unknown): Request => new Request("https://example.test/hosts/send", { body: JSON.stringify(body), method: "POST" });

describe("POST /hosts/send for a signed-in owner", () => {
    beforeEach(() => {
        vi.stubEnv("LLM_GATEWAY_SIGNING_SECRET", "secret");
        caller.user = { _id: "owner-1", plan: null };
    });

    it("forwards the prompt without its hidden characters, for the caller, to the send mutation", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "busy" as const };
        });

        await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-1", text: "fix\u{E0041} the\u{202E} bug", threadId: "thread-1" }));

        expect(runMutation).toHaveBeenCalledTimes(1);
        const args = (runMutation.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];

        expect(args).toMatchObject({ requestId: "req-1", text: "fix the bug", threadId: "thread-1", userId: "owner-1" });
    });

    it("cleans the hidden characters out of a body within the cap, and sends the prompt that remains", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "busy" as const };
        });
        const zeroWidthSpace = "\u{200B}";
        const text = `${"x".repeat(20_000)}${zeroWidthSpace.repeat(5000)}`;

        await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-1", text, threadId: "thread-1" }));

        const args = (runMutation.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];

        expect(args).toMatchObject({ text: "x".repeat(20_000) });
    });

    it("tells the page, as its own refusal, that the computer would not take the account guidance", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "context_unsupported" as const };
        });
        const response = await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-1", text: "fix it", threadId: "thread-1" }));

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "context_unsupported" });
    });

    it("sends nothing for a caller who is not signed in", async () => {
        caller.user = null;
        const runMutation = vi.fn();

        const response = await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-1", text: "fix the bug", threadId: "thread-1" }));

        expect(response.status).toBe(401);
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("sends the caller's verified organization with the prompt, so a personal host chat is capped by the space it is used from", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "not_allowed" as const };
        });

        const response = await hostSendHttpAction(
            contextOf(runMutation, { organizationId: "org-a" }),
            post({ requestId: "req-1", text: "fix it", threadId: "thread-1" }),
        );

        const args = (runMutation.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];

        expect(args).toMatchObject({ organizationId: "org-a", userId: "owner-1" });
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({ error: "not_allowed" });
    });

    it("tells the send mutation when the sign-in is an admin acting as the person, so it carries no account guidance, and otherwise says it is not", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "busy" as const };
        });

        await hostSendHttpAction(
            contextOf(runMutation, { impersonating: true, organizationId: null } as never),
            post({ requestId: "req-1", text: "fix it", threadId: "thread-1" }),
        );
        await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-2", text: "fix it", threadId: "thread-1" }));

        const [first, second] = runMutation.mock.calls.map((call) => (call as unknown as [unknown, Record<string, unknown>])[1]);

        expect(first).toMatchObject({ impersonated: true });
        expect(second).toMatchObject({ impersonated: false });
    });

    it("sends nothing for a sign-in whose session cannot be validated, or that names none, rather than read it as the personal space", async () => {
        const runMutation = vi.fn();

        const expired = await hostSendHttpAction(contextOf(runMutation, null), post({ requestId: "req-1", text: "fix it", threadId: "thread-1" }));
        const unnamed = await hostSendHttpAction(
            contextOf(runMutation, { organizationId: null }, null),
            post({ requestId: "req-2", text: "fix it", threadId: "thread-1" }),
        );

        expect(expired.status).toBe(401);
        expect(unnamed.status).toBe(401);
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("hands on that the person typed the text only when the client says so, and refuses anything but a yes or a no", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "busy" as const };
        });
        const send = async (typed?: unknown) =>
            await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-1", text: "fix it", threadId: "thread-1", typed }));

        await send(true);
        await send(false);
        await send();

        await expect(send("true")).resolves.toMatchObject({ status: 400 });
        expect(runMutation.mock.calls.map((call) => (call as unknown as [unknown, Record<string, unknown>])[1].typed)).toEqual([true, undefined, undefined]);
    });

    it("hands on that strangers wrote in the text, and refuses anything else said in that place", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "busy" as const };
        });
        const send = async (taint?: unknown) =>
            await hostSendHttpAction(contextOf(runMutation), post({ requestId: "req-1", taint, text: "fix it", threadId: "thread-1" }));

        await send("web");
        await send();

        for (const unknown of ["files", "", null, [], ["web"], false]) {
            await expect(send(unknown)).resolves.toMatchObject({ status: 400 });
        }

        expect(runMutation.mock.calls.map((call) => (call as unknown as [unknown, Record<string, unknown>])[1].taint)).toEqual(["web", undefined]);
    });

    it("marks the prompt with what only the server knows, beside the draft's own source", async () => {
        const runMutation = vi.fn(async () => {
            return { outcome: "busy" as const };
        });
        const send = async (placed: Record<string, unknown>, draftFrom?: string) =>
            await hostSendHttpAction(
                contextOf(runMutation, { organizationId: null, ...placed }),
                post({ draftFrom, requestId: "req-1", text: "fix it", threadId: "thread-1" }),
            );

        await send({ extension: true });
        await send({ impersonating: true }, "assistantText");
        await send({});

        expect(runMutation.mock.calls.map((call) => (call as unknown as [unknown, Record<string, unknown>])[1].notTyped)).toEqual([
            { draft: "extension" },
            { draft: "assistantText", impersonated: true },
            {},
        ]);
    });
});
