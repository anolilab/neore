/**
 * POST /internal/content-safety — the gateway's prompt check, for text that no model call carries.
 *
 * A chat's text reaches the check on `/internal/model/proxy`, because every model call returns to the gateway. An image, video or
 * speech prompt does not: the backend gives it to the provider's own client. So the backend asks here first (`chat/lib/media-prompt-safety.ts`),
 * with the prompt, and the negative prompt, as user messages. The answer is the middleware's: 400 `BANNED_CONTENT` for a flagged prompt
 * (never naming the word), and 204 with no body for a clean one. Nothing is stored and no model runs.
 *
 * Binding-only like the rest of `/internal/*` (`internalAuth`, and the check runs only after it, so an internet caller cannot use it as a
 * banned-word oracle). The route holds the middleware chain itself, so a test of the router is a test of the real chain.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import type { HonoEnv } from "../../env.js";
import { internalAuth } from "../../middleware/auth.js";
import { contentSafetyMiddleware } from "../../middleware/content-safety.js";
import { inputValidationMiddleware } from "../../middleware/input-validation.js";

/** A prompt, a negative prompt and a little room. Longer than that is not a media prompt. */
const MAX_MESSAGES = 4;

const requestSchema = z.object({
    messages: z
        .array(z.object({ content: z.string().min(1), role: z.string() }))
        .min(1)
        .max(MAX_MESSAGES)
        .refine((messages) => messages.some((message) => message.role === "user"), "No user text to check"),
});

const contentSafetyRouter = new OpenAPIHono<HonoEnv>();

contentSafetyRouter.use("/internal/content-safety", internalAuth, inputValidationMiddleware, contentSafetyMiddleware);

contentSafetyRouter.post("/internal/content-safety", async (c) => {
    // The middleware lets a body it cannot read through, so an answer of 204 is earned here: a body with no user text is not "clean".
    if (!requestSchema.safeParse(await c.req.json().catch(() => null)).success) {
        return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid content-safety request" } }, 400);
    }

    return c.body(null, 204);
});

export { contentSafetyRouter };
