import { v } from "lunorash/server";

import { authAction, rateLimit } from "../lib/crpc";
import { readDirectCommitFlag } from "./lib/commit-flag";

/**
 * Whether the direct "commit and open a pull request" rollout (`direct-commit-pr`) is on for the caller. The web reads the same flag through its own PostHog
 * client; the phone's client cannot read remote flags, so it asks here, and both are evaluated for the caller's own id, the one the web identifies PostHog
 * with. An action (the read goes out to PostHog), taking no arguments, so a client cannot ask after another flag, and `false` for anything it cannot tell.
 * It only decides whether a client shows the control: `commitAndPush` does not read the flag, and the computer judges the commit itself.
 */
export const getDirectCommitFlag = authAction
    .use(rateLimit("devices/flag"))
    .input({})
    .output(v.object({ enabled: v.boolean() }))
    .action(async ({ ctx }): Promise<{ enabled: boolean }> => {
        return { enabled: await readDirectCommitFlag(ctx.flags, ctx.user.userId) };
    });
