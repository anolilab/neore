/**
 * Saving a secret the person typed or pasted in the composer where the agent uses it, without the value entering the chat.
 *
 * The write is the one a manual save in Settings makes (`writeProviderKey`, `writeMcpHeader`, shared with the consumers of a
 * requested secret in `lib/secret-consumers.ts`), made by the person for themselves: no `requestedSecrets` row, no reference and
 * no agent in between, so nothing is left to expire or to be spent twice. The destinations are the two a requested secret has, and
 * they are refused the same way (`invalidSecretUse`, the header-value rule, a server that moved since the dialog opened).
 *
 * The value is an argument of this procedure and of `answerSecretRequest` only; it is never passed to a log call, an event or a job.
 * The procedure takes no thread: it writes the caller's own settings row, so it is never routed to another person's shard.
 */
import { LunoraError, v } from "lunorash/server";

import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { authMutation, rateLimit } from "../lib/crpc";
import { rateLimitGuard } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { assertStrongHeaderSecret, withServerUrl } from "./lib/request-secret-claim";
import { logProviderKeySave, mcpHeaderPatch, preferencesOf, providerKeyPatch } from "./lib/secret-consumers";
import { invalidSecretUse, secretValueMax } from "./lib/secret-requests";
import { asTypedSecret, SECRET_HEADER_VALUE_FORBIDDEN_RE, SECRET_HEADER_VALUE_MAX } from "./tools/request-secret-constants";

export const saveComposerSecret = authMutation
    .use(rateLimit("chat/stream"))
    .input({
        /** The saved server's address as the dialog showed it; the save is refused when the server now lives elsewhere. */
        expectedUrl: v.optional(v.string().max(MAX_LENGTH.url)),
        use: v.union(
            v.object({ kind: v.literal("provider_key"), provider: v.string().max(MAX_LENGTH.short) }),
            v.object({ header: v.string().max(MAX_LENGTH.short), kind: v.literal("mcp_header"), server: v.string().max(MAX_LENGTH.short) }),
        ),
        /** Sensitive: the runtime keeps it out of request logs and redacts it from validation errors. */
        value: v.sensitive(v.string().check((value) => value.length <= SECRET_HEADER_VALUE_MAX * 2, { message: "Value too long" })),
    })
    .output(
        v.union(
            v.object({ kind: v.literal("provider_key"), provider: v.string() }),
            v.object({ header: v.string(), kind: v.literal("mcp_header"), server: v.string() }),
        ),
    )
    .mutation(async ({ args: { expectedUrl, use: requested, value: raw }, ctx }) => {
        // As strictly as `answerSecretRequest` reads who answers: only the owner's own live sign-in (or their desktop or phone app's) may
        // store a credential; an admin acting as them, an ended impersonation's token and a browser extension's grant may not.
        if (await callerSessionNotOwn(ctx)) {
            throw new LunoraError("FORBIDDEN", "A secret can only be saved from your own sign-in, not while impersonating or from an extension");
        }

        const problem = invalidSecretUse(requested);

        if (problem !== undefined) {
            throw new LunoraError("BAD_REQUEST", problem);
        }

        const value = asTypedSecret(raw);

        if (value.length === 0 || value.length > secretValueMax(requested)) {
            throw new LunoraError("BAD_REQUEST", "Provide a value that fits where it is going");
        }

        const { userId } = ctx.user;

        if (requested.kind === "provider_key") {
            // The same budget as saving a key in Settings; a refusal rolls the whole call back.
            await rateLimitGuard({ ...ctx, rateLimitKey: "byok/save", user: ctx.user });

            const existing = await preferencesOf(ctx, userId);
            const patch = await providerKeyPatch(existing, { now: ctx.now, provider: requested.provider, value });

            await saveAiUserPreferences(ctx.db, existing, userId, patch, ctx.user.activeOrganization?.id ?? null);
            logProviderKeySave({ now: ctx.now, source: "composer", userId });
            ctx.log.event("chat.save_composer_secret", { kind: "provider_key" });

            return { kind: "provider_key" as const, provider: requested.provider };
        }

        if (SECRET_HEADER_VALUE_FORBIDDEN_RE.test(value)) {
            throw new LunoraError("BAD_REQUEST", "A header value cannot contain a line break, a control character or a character above U+00FF");
        }

        assertStrongHeaderSecret(value);

        const use = await withServerUrl(ctx, userId, requested, expectedUrl);
        const existing = await preferencesOf(ctx, userId);

        if (!existing || use.kind !== "mcp_header" || use.url === undefined) {
            throw new LunoraError("BAD_REQUEST", `There is no saved MCP server named "${requested.server}"; add it in Settings first`);
        }

        const patch = await mcpHeaderPatch(existing, { header: use.header, server: use.server, url: use.url, value });

        await saveAiUserPreferences(ctx.db, existing, userId, patch, ctx.user.activeOrganization?.id ?? null);
        ctx.log.event("chat.save_composer_secret", { kind: "mcp_header" });

        return { header: use.header, kind: "mcp_header" as const, server: use.server };
    });
