/**
 * The internal action behind `chat/lib/media-prompt-safety.ts`: an HTTP action has no `ctx.services`, so the media send's prompt check
 * reaches the gateway's `/internal/content-safety` through this one. It answers with a verdict and never throws, so the caller decides
 * (fail closed) in one place.
 */
import { v } from "lunorash/server";

import { internalAction } from "../_generated/server";
import { gatewayFetch } from "../lib/services";
import { askGatewayAboutPrompt } from "./lib/media-prompt-safety";

export const screenMediaPrompt = internalAction
    .input({ texts: v.array(v.string()) })
    .output(
        v.union(
            v.object({ verdict: v.literal("clean") }),
            v.object({ message: v.optional(v.string()), verdict: v.literal("flagged") }),
            v.object({ verdict: v.literal("unavailable") }),
        ),
    )
    .action(async ({ args: { texts }, ctx }) => await askGatewayAboutPrompt(gatewayFetch(ctx), texts));
