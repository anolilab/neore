import { v } from "lunorash/server";

import { authAction, rateLimit } from "../lib/crpc";
import type { RelayFlags } from "./lib/relay-flags";
import { readRelayFlags } from "./lib/relay-flags";

/**
 * Whether the two relay rollouts are on for the caller (`agent-sign-in-relay`, `connector-sign-in-card`): one answer for the web, the desktop app and the
 * phone, evaluated here through `ctx.flags` for the caller's own id (`lunora/flags.ts`), so the clients cannot disagree. An action: the read goes out to
 * PostHog. Takes no arguments, so a client cannot ask after another flag, and answers `false` for anything it cannot tell, so a failed read never turns a
 * rollout on; the computer's own switch and the owner-only rules stay with `devices_auth`.
 */
export const getRelayFlags = authAction
    .use(rateLimit("devices/flag"))
    .input({})
    .output(v.object({ agentSignInRelay: v.boolean(), connectorSignInCard: v.boolean() }))
    .action(async ({ ctx }): Promise<RelayFlags> => await readRelayFlags(ctx.flags, ctx.user.userId));
