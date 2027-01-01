/**
 * The write half of importing MCP servers from another agent's config file: the servers a person ticked in the review on their
 * own computer arrive here as a name, a protocol and an address, and are saved as switched-off drafts.
 *
 * A draft carries no header, no icon and no trust: sign-in goes through the server's own OAuth or a header the person adds by
 * hand. The request has no field a secret could ride in, and an address that could carry one (userinfo, query, fragment, a
 * key-like path segment or host label) is refused, as is one only the person's own computer could reach. The page is not
 * trusted: every check the computer made is made again here.
 *
 * Only the `mcpServers` column is written, through `saveAiUserPreferences` (the organization lock and the table's owner rules
 * apply); `mcpSecretHeaders` and `lowRiskTrustedServers` are never in the patch. Nothing in a log or an answer names a server.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { validateDomain } from "../chat/tools/utilities";
import { authMutation, rateLimit } from "../lib/crpc";
import { hasAccountMove, isErasing } from "../lib/account-moves";
import { onOwnShard } from "../lib/own-shard";
import { MAX_LENGTH } from "../lib/validators";
import { callerSessionNotOwn } from "./lib/caller-session";
import { classifyImportUrl, cleanImportName, comparableUrl, importNameKey, isReservedImportName } from "./lib/mcp-import-address";
import { saveAiUserPreferences } from "./lib/preference-writes";

/** The most servers one import writes. */
export const MAX_IMPORT_SERVERS = 25;

/** The most servers an account holds once an import has added to its list: the settings page saves the whole list in one request. */
export const MAX_SAVED_SERVERS = 100;

const statusValidator = v.union(v.literal("written"), v.literal("already_added"), v.literal("refused"));
const codeValidator = v.union(
    v.literal("invalid_name"),
    v.literal("reserved_name"),
    v.literal("name_taken"),
    v.literal("bad_address"),
    v.literal("may_carry_key"),
    v.literal("needs_computer"),
    v.literal("list_full"),
);

type Result = { code?: Infer<typeof codeValidator>; status: Infer<typeof statusValidator> };

type Draft = { enabled: false; name: string; protocol: "http" | "sse"; url: string };

/** What is saved already (and, as the loop goes, what this request has added), spelt for comparison. */
type Taken = { addresses: Set<string>; names: Set<string>; room: number };

/** One entry: the draft to save, or why not. The sets in `taken` gain the entry when it is written. */
const judgeServer = (server: { name: string; protocol: "http" | "sse"; url: string }, taken: Taken): { draft?: Draft; result: Result } => {
    const name = cleanImportName(server.name);
    const key = importNameKey(name);

    if (name === "") {
        return { result: { code: "invalid_name", status: "refused" } };
    }

    if (isReservedImportName(name)) {
        return { result: { code: "reserved_name", status: "refused" } };
    }

    const address = classifyImportUrl(server.url);

    if (!address.ok) {
        return { result: { code: address.code, status: "refused" } };
    }

    // The runtime's own guard (private and reserved ranges, metadata hosts), on the normalised address.
    if (validateDomain(address.url) !== null) {
        return { result: { code: "needs_computer", status: "refused" } };
    }

    const comparable = comparableUrl(address.url);

    if (taken.addresses.has(comparable)) {
        return { result: { status: "already_added" } };
    }

    if (taken.names.has(key)) {
        return { result: { code: "name_taken", status: "refused" } };
    }

    if (taken.room <= 0) {
        return { result: { code: "list_full", status: "refused" } };
    }

    taken.room -= 1;
    taken.names.add(key);
    taken.addresses.add(comparable);

    return { draft: { enabled: false, name, protocol: server.protocol, url: address.url }, result: { status: "written" } };
};

export const importMcpServers = authMutation
    .input({
        servers: v
            .array(
                v.object({
                    name: v.string().max(MAX_LENGTH.short),
                    protocol: v.union(v.literal("sse"), v.literal("http")),
                    url: v.string().max(MAX_LENGTH.url),
                }),
            )
            .max(MAX_IMPORT_SERVERS),
    })
    .use(rateLimit("mcpImport/write"))
    .output(v.object({ results: v.array(v.object({ code: v.optional(codeValidator), status: statusValidator })) }))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        // Only the owner's own sign-in: an admin acting as them or an extension's grant must not add a server their chats would then be offered.
        if (await callerSessionNotOwn(ctx)) {
            throw new LunoraError("FORBIDDEN", "MCP servers cannot be imported while impersonating or from a browser extension");
        }

        if (!onOwnShard(userId)) {
            throw new LunoraError("FORBIDDEN", "MCP servers are saved on your own account only.");
        }

        if (await isErasing(ctx, userId)) {
            throw new LunoraError("FORBIDDEN", "This account is being deleted, so no server can be added.", { data: { code: "ACCOUNT_DELETING" } });
        }

        // A merge copies the settings row once; a server added meanwhile would not last.
        if (await hasAccountMove(ctx, userId, "merging")) {
            throw new LunoraError("FORBIDDEN", "This account is being merged, so no server can be added.", { data: { code: "ACCOUNT_MERGING" } });
        }

        const existing = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();
        const saved = existing?.mcpServers ?? [];
        const names = new Set(saved.map((server) => importNameKey(server.name)));
        const addresses = new Set(saved.map((server) => comparableUrl(server.url)));
        const taken = { addresses, names, room: MAX_SAVED_SERVERS - saved.length };
        const drafts: Draft[] = [];
        const results: Result[] = [];

        for (const server of args.servers) {
            const judged = judgeServer(server, taken);

            results.push(judged.result);

            if (judged.draft) {
                drafts.push(judged.draft);
            }
        }

        if (drafts.length > 0) {
            // Existing entries go back as they were read; the patch names this one column and no other.
            await saveAiUserPreferences(ctx.db, existing, userId, { mcpServers: [...saved, ...drafts] }, ctx.user.activeOrganization?.id ?? null);
        }

        ctx.log.event("auth.import_mcp_servers", { skipped: results.length - drafts.length, written: drafts.length });

        return { results };
    });
