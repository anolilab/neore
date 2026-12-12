/**
 * The prompt optimizers continue a thread's context, whose idle notes are read in the run's space when the thread has none
 * of its own. That space is the caller's active organization read from their sign-in on the server, never a field of the body.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../auth/lib/helper", () => {
    return {
        getCurrentUserInternal: async () => {
            return { _id: "user-a", plan: null };
        },
    };
});

const { improvePromptHttpAction, iteratePromptHttpAction, optimizeSystemPromptHttpAction } = await import("./http");

const post = (body: unknown) => new Request("https://x/chat/optimize", { body: JSON.stringify(body), method: "POST" });

/** A request whose sign-in is in `organizationId` (`null`: the personal space); returns the context and the arguments it ran the action with. */
const signedInIn = (organizationId: string | null) => {
    const runAction = vi.fn(async () => {
        return { improvedPrompt: "better" };
    });

    return {
        context: {
            auth: {
                getIdentity: async () => {
                    return { sessionId: "session-1" };
                },
            },
            runAction,
            runQuery: vi.fn(async () => {
                return { organizationId };
            }),
        } as never,
        runAction,
    };
};

// A client names a space of its own: it is never believed.
const FORGED = { organizationId: "org-forged" };

const handlers = {
    improvePrompt: async (context: never) => await improvePromptHttpAction(context, post({ ...FORGED, prompt: "write a poem" })),
    iteratePrompt: async (context: never) =>
        await iteratePromptHttpAction(context, post({ ...FORGED, iterateInput: "shorter", lastOptimizedPrompt: "write a poem" })),
    optimizeSystemPrompt: async (context: never) => await optimizeSystemPromptHttpAction(context, post({ ...FORGED, prompt: "be helpful" })),
};

describe.each(Object.keys(handlers) as (keyof typeof handlers)[])("%s", (name) => {
    it("hands the action the organization of the caller's own sign-in, not the one the body names", async () => {
        const { context, runAction } = signedInIn("org-session");

        await handlers[name](context);

        expect(runAction).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: "org-session" }));
    });

    it("names no organization for the personal space", async () => {
        const { context, runAction } = signedInIn(null);

        await handlers[name](context);

        expect(runAction).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ organizationId: expect.anything() }));
    });
});
