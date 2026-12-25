/**
 * How an action reaches a Git host for a user: the driver that speaks to the host, and the user's own token for it. The two
 * come from one answer and are used together, so a token is never sent through another host's driver. A caller asks `driver`
 * what the host can do and never which host it is.
 *
 * The host is the one the repository's address names (`repo-address.ts`), so the same pull request is read, reviewed and merged
 * through one host whoever asks. The token is read only when asked for (`readToken`), so a caller refuses on the driver's
 * capabilities or on its input before any token is decrypted.
 */
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import type { HostTokenOutcome } from "./host-token";
import { resolveGithubToken } from "../connectors/lib/github-token";
import { decryptKey } from "../lib/encryption";
import { DEVELOP_DRIVER } from "./develop-driver";
import type { HostDriver } from "./driver";
import { driverForAddress, driverOf } from "./host-drivers";
import { serverHostOf } from "./repo-address";

export interface OpenHost {
    driver: HostDriver;
    /** The user's token for this driver's host, or why there is none. Each call reads it again. */
    readToken: () => Promise<HostTokenOutcome>;
}

type Ctx = Pick<ActionCtx, "runMutation" | "runQuery">;

/** `address`: the repository the call is about, or a server's own address where there is none; left out, the connector's host. */
export const openHost = async (ctx: Ctx, userId: string, address?: string): Promise<OpenHost> => {
    if (address === undefined || serverHostOf(address) === null) {
        return { driver: DEVELOP_DRIVER, readToken: async () => await resolveGithubToken(ctx, userId) };
    }

    const readConnection = async () => await ctx.runQuery(internal.source_control.host_connections_internal.findHostConnection, { address, userId });
    const connection = await readConnection();

    if (connection === null) {
        return {
            driver: driverForAddress([], address),
            readToken: async () => {
                return { problem: "not_connected" };
            },
        };
    }

    return {
        driver: driverOf(connection),
        readToken: async () => {
            // Read again: the person can have replaced or removed the token since the driver was picked.
            const current = await readConnection();

            if (current === null) {
                return { problem: "not_connected" };
            }

            // The driver was made for one server: a token of another one never goes through it.
            if (current.origin !== connection.origin || current.basePath !== connection.basePath || current.kind !== connection.kind) {
                return { problem: "unavailable" };
            }

            return {
                accessToken: await decryptKey(current.encryptedToken, "source-control-tokens"),
                // An access token cannot be renewed: one the host refuses has ended, and the person connects the server again.
                renew: async () => {
                    return { problem: "expired" };
                },
            };
        },
    };
};
