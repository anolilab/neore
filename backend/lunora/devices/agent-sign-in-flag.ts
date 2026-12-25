import { v } from "lunorash/server";

import { authAction, rateLimit } from "../lib/crpc";
import { readAgentSignInRelay } from "./lib/agent-sign-in-relay";

/**
 * Whether the sign-in rows are on for the caller: the same flag the web reads, evaluated here through `ctx.flags` for the caller's own id (`lunora/flags.ts`),
 * because the phone's analytics client reads no remote flags. An action: the read goes out to PostHog. Answers only `{ isOn }`, and `false` for anything it
 * cannot tell, so a failed read never turns the rollout on; the computer's own switch and the owner-only rules stay with `devices_auth`.
 */
export const getAgentSignInRelay = authAction
    .use(rateLimit("devices/flag"))
    .input({})
    .output(v.object({ isOn: v.boolean() }))
    .action(async ({ ctx }): Promise<{ isOn: boolean }> => await readAgentSignInRelay(ctx.flags, ctx.user.userId));
