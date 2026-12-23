/**
 * The two places a requested secret (`chat/lib/secret-requests.ts`) can go,
 * each the write a manual save in Settings would make:
 *
 * - {@link consumeAsProviderKey}: the user's BYOK key for a provider
 *   (`aiUserPreferences.providerApiKeys`, encrypted by `auth/lib/byok-keys.ts`
 *   exactly as the settings page's save is);
 * - {@link consumeAsMcpHeader}: a header on one of the user's own MCP servers,
 *   kept ENCRYPTED beside the server list (`aiUserPreferences.mcpSecretHeaders`,
 *   `chat/lib/mcp-secret-headers.ts`) — not in `mcpServers[].headers`, the plaintext
 *   the Settings page shows and the audit history snapshots.
 *
 * Both take the reference through {@link takeRequestedSecret} and write in the
 * same mutation, so a failed write puts the value back and a successful one
 * leaves nothing to take twice. The destination was fixed on the card the user
 * approved; the caller names only the reference.
 */
import type { MutationCtx } from "../../_generated/server";
import { mergeKeyEntries } from "../../auth/lib/byok-keys";
import type { KeyEntryInput, StoredKeyEntry } from "../../auth/lib/byok-keys";
import type { McpSecretHeader } from "../../auth/lib/mcp-secret-headers";
import { sameHeaderName } from "../../auth/lib/mcp-secret-headers";
import type { AiUserPreferencesPatch } from "../../auth/lib/preference-writes";
import { saveAiUserPreferences } from "../../auth/lib/preference-writes";
import { encryptKey } from "../../lib/encryption";
import type { SecretFailure, SecretUse } from "../tools/request-secret-constants";
import { SECRET_FAILURE_MESSAGES } from "../tools/request-secret-constants";
import { takeRequestedSecret } from "./secret-requests";

interface ConsumeArgs {
    now: number;
    ref: string;
    /** Who started the spending turn: a continuation runs as the owner, so `userId` alone does not say. */
    startedBy: string;
    threadId: string;
    userId: string;
}

export type ConsumeResult =
    | { header: string; server: string; status: "saved" }
    | { message: string; status: SecretFailure }
    | { provider: string; status: "saved" };

const failure = (status: SecretFailure): ConsumeResult => {
    return { message: SECRET_FAILURE_MESSAGES[status], status };
};

export const preferencesOf = async (ctx: Pick<MutationCtx, "db">, userId: string) =>
    await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

/**
 * What each destination stores, shared by the consumers below and by a save the person makes themselves from the composer
 * (`chat/composer-secret.ts`): the same entry shape, purpose label and header handling as a manual save in Settings. They only build
 * the patch; each caller saves it (`saveAiUserPreferences`) with its own organization, since the agent's turn names none and a person
 * names their active one.
 */
export const providerKeyPatch = async (
    existing: Awaited<ReturnType<typeof preferencesOf>>,
    args: { now: number; provider: string; value: string },
): Promise<Pick<AiUserPreferencesPatch, "providerApiKeys">> => {
    const stored = (existing?.providerApiKeys ?? undefined) as Record<string, StoredKeyEntry> | undefined;
    // The merge REPLACES the entry set, so every stored provider goes back in (key omitted = keep its ciphertext).
    const input: Record<string, KeyEntryInput | undefined> = Object.fromEntries(
        Object.entries(stored ?? {}).map(([name, entry]) => [name, { ...entry, enabled: entry.enabled }]),
    );

    input[args.provider] = { enabled: true, key: args.value };

    return {
        providerApiKeys: await mergeKeyEntries(input, stored, async (plaintext) => await encryptKey(plaintext, "provider-keys"), {
            now: args.now,
            stampMetadata: true,
        }),
    };
};

/** The audit line of a provider key save, by who made it (`requestSecret`, `composer`). */
export const logProviderKeySave = (args: { now: number; source: string; userId: string }): void => {
    console.info(`[BYOK Audit] userId=${args.userId} action=save purposes=[provider-keys] source=${args.source} timestamp=${new Date(args.now).toISOString()}`);
};

export const mcpHeaderPatch = async (
    existing: NonNullable<Awaited<ReturnType<typeof preferencesOf>>>,
    args: { header: string; server: string; url: string; value: string },
): Promise<Pick<AiUserPreferencesPatch, "mcpSecretHeaders" | "mcpServers">> => {
    const { header, server, url } = args;
    const others = ((existing.mcpSecretHeaders ?? []) as McpSecretHeader[]).filter(
        (secret) => !(secret.server === server && secret.url === url && sameHeaderName(secret.header, header)),
    );
    const mcpSecretHeaders = [...others, { encryptedValue: await encryptKey(args.value, "mcp-headers"), header, server, url }];

    // The secret takes effect over a header of the same name typed by hand, so that one goes (Settings does not list the secret).
    const mcpServers = (existing.mcpServers ?? []).map((candidate) =>
        candidate.name === server && candidate.url === url
            ? { ...candidate, headers: (candidate.headers ?? []).filter((typed) => !sameHeaderName(typed.key, header)) }
            : candidate,
    );

    return { mcpSecretHeaders, mcpServers };
};

export const consumeAsProviderKey = async (ctx: Pick<MutationCtx, "db">, args: ConsumeArgs): Promise<ConsumeResult> => {
    const taken = await takeRequestedSecret(ctx, { ...args, kind: "provider_key" });

    if (!taken.ok) {
        return failure(taken.status);
    }

    const { use, value } = taken;

    if (use.kind !== "provider_key") {
        return failure("wrong_use");
    }

    const existing = await preferencesOf(ctx, args.userId);

    await saveAiUserPreferences(ctx.db, existing, args.userId, await providerKeyPatch(existing, { now: args.now, provider: use.provider, value }), null);
    logProviderKeySave({ now: args.now, source: "requestSecret", userId: args.userId });

    return { provider: use.provider, status: "saved" };
};

export const consumeAsMcpHeader = async (ctx: Pick<MutationCtx, "db">, args: ConsumeArgs): Promise<ConsumeResult> => {
    const existing = await preferencesOf(ctx, args.userId);
    const servers = existing?.mcpServers ?? [];
    // Exactly one server that is still the one the user approved: same name AND the address recorded when they answered.
    const destination = (use: SecretUse) =>
        use.kind === "mcp_header" && use.url !== undefined && servers.filter((server) => server.name === use.server && server.url === use.url).length === 1;
    const taken = await takeRequestedSecret(ctx, { ...args, kind: "mcp_header" }, destination);

    if (!taken.ok) {
        return failure(taken.status);
    }

    const { use, value } = taken;

    if (use.kind !== "mcp_header" || use.url === undefined || !existing) {
        return failure("wrong_use");
    }

    await saveAiUserPreferences(
        ctx.db,
        existing,
        args.userId,
        await mcpHeaderPatch(existing, { header: use.header, server: use.server, url: use.url, value }),
        null,
    );

    return { header: use.header, server: use.server, status: "saved" };
};
