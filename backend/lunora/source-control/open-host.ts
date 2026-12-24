/**
 * How an action reaches a Git host for a user: the driver that speaks to the host, and the user's own token for it. The two
 * come from one answer and are used together, so a token is never sent through another host's driver. A caller asks `driver`
 * what the host can do and never which host it is.
 *
 * The token is read only when asked for (`readToken`), so a caller refuses on the driver's capabilities or on its input
 * before any token is decrypted.
 */
import type { ActionCtx } from "../_generated/server";
import type { HostTokenOutcome } from "./host-token";
import { resolveGithubToken } from "../connectors/lib/github-token";
import { DEVELOP_DRIVER } from "./develop-driver";
import type { HostDriver } from "./driver";

export interface OpenHost {
    driver: HostDriver;
    /** The user's token for this driver's host, or why there is none. Each call reads it again. */
    readToken: () => Promise<HostTokenOutcome>;
}

/** One host for now. A promise already, since telling which host is meant will take a read. */
export const openHost = async (ctx: Pick<ActionCtx, "runMutation" | "runQuery">, userId: string): Promise<OpenHost> => {
    return { driver: DEVELOP_DRIVER, readToken: async () => await resolveGithubToken(ctx, userId) };
};
