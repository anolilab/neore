/**
 * Git servers a person connects with an access token: GitLab, on gitlab.com or on a server of their own, and an Azure DevOps
 * organization.
 *
 * A token is bound to the address it was saved for. There is no way to change the address of a saved token, only to connect
 * again with one, so nobody holding a session can point a stored token at a server of theirs. It is tried on the host
 * before it is stored, encrypted, and never returned.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { encryptKey } from "../lib/encryption";
import { MAX_LENGTH } from "../lib/validators";
import { checkAzureToken } from "./drivers/azure-token";
import { checkGitlabToken } from "./drivers/gitlab-token";
import { parseHostAddress } from "./host-address";
import { MAX_HOST_CONNECTIONS, serversOf } from "./host-drivers";
import type { HostTokenCheck, HostTokenCheckInput } from "./token-check";
import { vConnectedHostKind } from "./validators";

const TOKEN_CHECKS: Record<Doc<"sourceControlConnections">["kind"], (input: HostTokenCheckInput) => Promise<HostTokenCheck>> = {
    azure: checkAzureToken,
    gitlab: checkGitlabToken,
};

/** What may travel in a header: anything else is no token, and `fetch` would report it as an unreachable host. */
const TOKEN = /^(?:(?![\s\p{Cc}])\p{ASCII})+$/u;

/** A token is the person's own sign-in on another service: an admin acting as them neither sets nor removes it. */
const refuseImpersonation = (impersonatedBy: string | null | undefined): void => {
    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "Git servers cannot be changed while impersonating");
    }
};

export const listHostConnections = authQuery
    .input({})
    .output(
        v.object({
            connections: v.array(
                v.object({
                    basePath: v.string(),
                    expiresAt: v.union(v.number(), v.null()),
                    id: v.string(),
                    kind: vConnectedHostKind,
                    login: v.string(),
                    origin: v.string(),
                    updatedAt: v.number(),
                }),
            ),
            limit: v.number(),
        }),
    )
    .query(async ({ ctx }) => {
        const rows = await serversOf(ctx, ctx.user.userId);

        return {
            connections: rows.map((row) => {
                return {
                    basePath: row.basePath,
                    expiresAt: row.expiresAt,
                    id: row._id,
                    kind: row.kind,
                    login: row.login,
                    origin: row.origin,
                    updatedAt: row.updatedAt,
                };
            }),
            limit: MAX_HOST_CONNECTIONS,
        };
    });

/** Tries the token on the server and stores it only when the server takes it. Connecting the same server again replaces its token. */
export const connectHost = authAction
    .use(rateLimit("byok/save"))
    .input({
        address: v.string().max(MAX_LENGTH.url),
        kind: vConnectedHostKind,
        token: v.sensitive(v.string().max(MAX_LENGTH.url)),
    })
    .output(
        v.union(
            v.object({ login: v.string(), status: v.literal("ok") }),
            v.object({ missingScopes: v.array(v.string()), status: v.literal("missing_scope") }),
            v.object({
                status: v.union(
                    v.literal("forbidden"),
                    v.literal("host_error"),
                    v.literal("invalid_address"),
                    v.literal("limit"),
                    v.literal("not_https"),
                    v.literal("not_this_host"),
                    v.literal("private_address"),
                    v.literal("rate_limited"),
                    v.literal("token_expired"),
                    v.literal("token_refused"),
                    v.literal("unreachable"),
                ),
            }),
        ),
    )
    .action(async ({ args, ctx }) => {
        refuseImpersonation(ctx.user.impersonatedBy);

        const address = parseHostAddress(args.address);

        if ("problem" in address) {
            return { status: address.problem };
        }

        const token = args.token.trim();

        if (!TOKEN.test(token)) {
            return { status: "token_refused" as const };
        }

        const checked = await TOKEN_CHECKS[args.kind]({ ...address, token });

        // The address is the person's own server: only how it went is logged.
        ctx.log.event("source_control.connect_host", { kind: args.kind, status: checked.status });

        if (checked.status !== "ok") {
            return checked;
        }

        const { saved } = await ctx.runMutation(internal.source_control.host_connections_internal.saveHostConnection, {
            ...address,
            encryptedToken: await encryptKey(token, "source-control-tokens"),
            expiresAt: checked.expiresAt,
            kind: args.kind,
            login: checked.login,
            userId: ctx.user.userId,
        });

        return saved ? { login: checked.login, status: "ok" as const } : { status: "limit" as const };
    });

/**
 * Forgets the token. It stays valid on the host until the person revokes it there. `ownerId` is the account the removal was
 * authenticated under, whose Develop reads a page then drops (`use-remove-host-connection.ts` in the web app), as for
 * `disconnectConnector`.
 */
export const removeHostConnection = authMutation
    .use(rateLimit("byok/save"))
    .input({ id: v.id("sourceControlConnections") })
    .output(v.object({ ownerId: v.string(), removed: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        refuseImpersonation(ctx.user.impersonatedBy);

        const ownerId = ctx.user.userId;
        const row = await ctx.db.get("sourceControlConnections", args.id);

        if (row?.userId !== ownerId) {
            return { ownerId, removed: false };
        }

        await ctx.db.delete("sourceControlConnections", row._id);
        ctx.log.event("source_control.remove_host_connection", { kind: row.kind });

        return { ownerId, removed: true };
    });
