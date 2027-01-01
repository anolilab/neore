/**
 * The person's sensitive terms (`lib/sensitive-terms.ts`), stored as ONE ciphertext of a JSON list in
 * `aiUserPreferences.sensitiveTermsEncrypted`. A chat run reads them back where it builds the model's input
 * (`chat/execute.ts`). Server-only: `redactPreferences` keeps the column out of every client view and the audit
 * history leaves it out.
 */
import { carriesOwnerOnlyPart, withholdOwnerOnlyParts } from "./lib/private-tool-results";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc } from "../_generated/dataModel";
import { readRunPolicy, runSetting } from "../auth/lib/run-settings";
import { standingOfSignIn } from "../auth/lib/caller-session";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { authLogger } from "../lib/logger";
import { internalQuery, type QueryCtx } from "../_generated/server";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { callOnShard } from "../lib/cross-shard";
import { decryptKey, encryptKey } from "../lib/encryption";
import { servesUser } from "../lib/shard-context";
import { threadSharedWithOthers } from "../agent/live-grant";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import {
    assignPlaceholderIds,
    createSensitiveTermMask,
    maskStoredRow,
    type SensitiveTermEntry,
    MAX_SENSITIVE_TERMS,
    normalizeSensitiveTerms,
    viewMessageRow,
    viewText,
} from "./lib/sensitive-terms";

const PROBLEM_MESSAGE = {
    "marker-character": "A sensitive term cannot contain the characters ⟦ or ⟧",
    "too-long": "A sensitive term is too long",
    "too-many": "Too many sensitive terms",
    "too-short": "A sensitive term must be at least two characters",
} as const;

/**
 * Replaces the person's whole list. An empty list is stored too (an encrypted empty list), so clearing the list needs no
 * field removal. An admin acting as the owner may not change it: the list decides what a model is kept from.
 */
export const setSensitiveTerms = authMutation
    .use(rateLimit("chat/update"))
    .input({
        /** The list the edit was made from. A save from a window that still holds an older list is refused, not applied over the newer one. */
        expected: v.optional(v.array(v.string().max(MAX_LENGTH.short)).max(MAX_SENSITIVE_TERMS)),
        terms: v.array(v.string().max(MAX_LENGTH.short)).max(MAX_SENSITIVE_TERMS),
    })
    .output(v.null())
    .mutation(async ({ args: { expected, terms }, ctx: context }) => {
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Sensitive terms cannot be changed while impersonating");
        }

        const normalized = normalizeSensitiveTerms(terms);

        if (!normalized.ok) {
            throw new LunoraError("BAD_REQUEST", PROBLEM_MESSAGE[normalized.problem]);
        }

        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", context.user.userId))
            .first();

        const current = prefs?.sensitiveTermsEncrypted ? await readStoredEntries(prefs.sensitiveTermsEncrypted) : [];

        if (expected !== undefined) {
            // The list the editor started from is compared in the form it is stored in: a spelling is normalized the same way the save does it.
            const base = normalizeSensitiveTerms(expected);

            if (!base.ok || JSON.stringify(current.map((entry) => entry.term)) !== JSON.stringify(base.terms)) {
                throw new LunoraError("CONFLICT", "Your sensitive terms changed in another window. Discard your edits to see the current list.");
            }
        }

        const entries = assignPlaceholderIds(current, normalized.terms);

        await saveAiUserPreferences(
            context.db,
            prefs,
            context.user.userId,
            { sensitiveTermsEncrypted: await encryptKey(JSON.stringify(entries), "sensitive-terms") },
            context.user.activeOrganization?.id ?? null,
        );

        // The count only: the terms themselves never reach the log.
        context.log.event("chat.set_sensitive_terms", { count: normalized.terms.length });

        return null;
    });

/**
 * Turns the masking of image and video prompts on or off. Off is the default; an organization's policy can lock it on
 * (`MANAGED_SETTINGS`), and the run reads the lock through `getSensitiveTermsInMediaQuery`, not here.
 */
export const setSensitiveTermsInMedia = authMutation
    .use(rateLimit("chat/update"))
    .input({ enabled: v.boolean() })
    .output(v.null())
    .mutation(async ({ args: { enabled }, ctx: context }) => {
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Sensitive terms cannot be changed while impersonating");
        }

        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", context.user.userId))
            .first();

        await saveAiUserPreferences(context.db, prefs, context.user.userId, { sensitiveTermsInMedia: enabled }, context.user.activeOrganization?.id ?? null);

        context.log.event("chat.set_sensitive_terms_in_media", { enabled });

        return null;
    });

/**
 * Whether the person's terms also mask image, video and speech prompts: the person's own stored value, as the policy of the
 * run's space says (a lock overrides it). `policyUserId` is the thread owner, whose membership decides the space's policy, so
 * a collaborator's run is held to the owner's lock. Read by `mediaMaskFor` (`chat/lib/sensitive-terms-read.ts`).
 */
export const getSensitiveTermsInMediaQuery = internalQuery
    .input({ organizationId: v.optional(v.union(v.string(), v.null())), policyUserId: v.string(), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args: { organizationId, policyUserId, userId }, ctx: context }) => {
        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();
        const policy = await readRunPolicy(context, policyUserId, organizationId);

        return runSetting("sensitiveTermsInMedia", prefs?.sensitiveTermsInMedia, policy) === true;
    });

const isStoredEntry = (value: unknown): value is SensitiveTermEntry =>
    typeof value === "object" && value !== null && "id" in value && "term" in value && typeof value.id === "string" && typeof value.term === "string";

/**
 * The entries in one stored ciphertext, with their placeholder ids. Fails closed: a value that will not decrypt, or holds
 * something other than a valid list, throws, so no caller falls back to the text unmasked.
 */
const readStoredEntries = async (encrypted: string): Promise<SensitiveTermEntry[]> => {
    const stored: unknown = JSON.parse(await decryptKey(encrypted, "sensitive-terms"));

    if (!Array.isArray(stored) || !stored.every(isStoredEntry)) {
        throw new Error("The sensitive terms column does not hold a list of terms with their placeholder ids");
    }

    const normalized = normalizeSensitiveTerms(stored.map((entry) => entry.term));

    if (!normalized.ok) {
        throw new Error(`The stored sensitive terms are invalid: ${normalized.problem}`);
    }

    return stored;
};

/** The terms in one stored ciphertext. Fails closed, as `readStoredEntries` does. */
export const readStoredTerms = async (encrypted: string): Promise<string[]> => {
    const entries = await readStoredEntries(encrypted);

    return entries.map((entry) => entry.term);
};

/**
 * The viewer's own entries, read on THIS shard: `null` when the viewer has no terms row here. A person's terms live on their own
 * shard, so a collaborator reading a thread owned elsewhere has no row on this shard and gets `null`, not an empty list.
 */
const readViewerEntries = async (context: Pick<QueryCtx, "db">, userId: string): Promise<SensitiveTermEntry[] | null> => {
    const prefs = await context.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    return prefs?.sensitiveTermsEncrypted ? await readStoredEntries(prefs.sensitiveTermsEncrypted) : null;
};

/**
 * Stored message rows as `viewer` reads them (`viewMessageRow`). A row with no `maskOwner` is returned unchanged and reads nothing.
 * A row the viewer wrote whose terms are not on this shard is returned as stored: its placeholders reveal nothing, and the viewer's
 * own terms are put back by `restoreOwnText` (an action that reads their shard). Every other masked row gets the label, unless the
 * viewer is its owner and holds the terms here. `viewer` is `null` for a reader with no person, or an impersonating session.
 */
export const viewRowsFor = async <ROW extends { maskOwner?: string; message?: unknown; reasoning?: string; text?: string; threadId?: string }>(
    context: Pick<QueryCtx, "db">,
    viewer: string | null,
    rows: ROW[],
): Promise<ROW[]> => {
    // A proposed agent's text is cut for everyone but the thread's owner, masked or not.
    const readable = await withholdOwnerOnlyParts(context, viewer, rows);

    if (readable.every((row) => row.maskOwner === undefined)) {
        return readable;
    }

    const own = viewer !== null && rows.some((row) => row.maskOwner === viewer) ? await readViewerEntries(context, viewer) : null;

    return readable.flatMap((row) => {
        if (row.maskOwner !== undefined && row.maskOwner === viewer && own === null) {
            return [row];
        }

        return [viewMessageRow(row, viewer ?? "", own ?? [])];
    });
};

type CallerContext = Pick<QueryCtx, "auth" | "db" | "now">;

/** The answer for one request: a procedure that reads several pages asks once. */
const signInAnswers = new WeakMap<CallerContext, Promise<boolean>>();

/**
 * Whether the request's sign-in is the person's own, read only when a row would be shown to them in full. An admin acting as the
 * person (`session.impersonatedBy`) is not. A web session that cannot be read as theirs (gone, expired, another user's, or the read
 * failed) is not either: an unclear state keeps the terms masked. A sign-in that names no web session is an app's grant or an API
 * key, which are never an admin's (no grant or key is made while impersonating); `authQuery` reads them as the person's own too.
 */
export const signInIsTheirs = (context: CallerContext, userId: string): Promise<boolean> => {
    let answer = signInAnswers.get(context);

    if (!answer) {
        answer = (async () => {
            const identity = await context.auth.getIdentity();

            if (typeof identity?.sessionId !== "string") {
                return true;
            }

            try {
                const standing = await standingOfSignIn(context, { signIn: identity.sessionId, userId, viaGrant: false });

                return standing !== null && standing !== "impersonated";
            } catch (error) {
                authLogger.warn("[auth] could not read the caller's session for masked terms", { error });

                return false;
            }
        })();
        signInAnswers.set(context, answer);
    }

    return answer;
};

/**
 * Stored rows as the caller of a `liteAuthQuery` reads them, as `viewRowsFor` does. That caller's user cannot say whether an admin is
 * acting as them, so the session is read only when a row would be shown to them in full: one of their own masked rows, or a call only
 * the owner may read, in a thread they own. A page with none reads no session; the rest read it once per request. An impersonating or
 * unclear sign-in reads as a reader with no person.
 */
export const viewRowsForCaller = async <ROW extends { maskOwner?: string; message?: unknown; reasoning?: string; text?: string; threadId?: string }>(
    context: CallerContext,
    thread: Pick<Doc<"threads">, "userId">,
    userId: string,
    rows: ROW[],
): Promise<ROW[]> => {
    const ownsThread = thread.userId === userId;
    const restores = rows.some((row) => row.maskOwner === userId || (ownsThread && carriesOwnerOnlyPart(row)));

    return await viewRowsFor(context, restores && !(await signInIsTheirs(context, userId)) ? null : userId, rows);
};

/**
 * Stored rows as the MODEL of `runUser`'s run reads them: another person's masked row shows the label, never an opaque placeholder
 * the model cannot read and could echo back. The run user's own rows, and rows of a private thread (no `maskOwner`), stay exactly as
 * stored: the run's own mask carries its own placeholders (`createModelInputFilter`) and a private thread must not change. No terms
 * are read, so it needs nothing from this shard.
 */
export const labelOthersRows = <ROW extends { maskOwner?: string; message?: unknown; reasoning?: string; text?: string }>(
    rows: ROW[],
    runUser: string,
): ROW[] => rows.map((row) => (row.maskOwner !== undefined && row.maskOwner !== runUser ? viewMessageRow(row, runUser, []) : row));

/**
 * `texts` as `viewer` reads their OWN saved words (the prompt search, which lists only their own chats): a placeholder of a term they
 * hold on this shard reads as the term, any other as the label. `viewer` is `null` for an impersonating session, which reads no
 * person's terms (as `viewRowsFor`): every placeholder reads as the label. Text with no placeholder is returned as it is, and so is
 * text of a row that holds none (`masked` false): a marker typed into a private prompt is the person's own words.
 */
export const restoreOwnTexts = async (context: Pick<QueryCtx, "db">, viewer: string | null, texts: { masked: boolean; text: string }[]): Promise<string[]> => {
    if (texts.every(({ masked, text }) => !masked || !text.includes("\u{27E6}"))) {
        return texts.map(({ text }) => text);
    }

    const entries = viewer === null ? [] : await readViewerEntries(context, viewer);

    return entries === null ? texts.map(({ text }) => text) : texts.map(({ masked, text }) => (masked ? viewText(text, entries) : text));
};

/**
 * Whether `text` spells one of `userId`'s sensitive terms, for a write on their own shard. For text everyone sees whom the chat may be
 * shared with one day, such as its title, so it asks whether the chat is shared now or not. Terms that are not on this shard count as held.
 */
export const spellsOwnTerm = async (context: Pick<QueryCtx, "db">, userId: string, text: string): Promise<boolean> => {
    if (!servesUser(userId)) {
        return true;
    }

    const entries = await readViewerEntries({ db: systemDb(context) }, userId);

    return entries !== null && maskStoredRow({ text }, createSensitiveTermMask(entries)).text !== text;
};

/**
 * Rows a MUTATION saves into `thread` on behalf of `authorId`, masked as an action's writers mask theirs (`shared-thread-mask.ts`):
 * what a stream's deltas hold is the author's text with the terms restored. A private thread, or an author known to hold no terms,
 * keeps the rows as they are. `null` means the rows cannot be kept: the thread is shared and the author's terms live on another
 * shard, which a mutation cannot read, so the caller drops the text rather than store it unmasked. The grants and the preferences
 * are read as the system, since row-level security hides another person's row and a hidden row must not read as "no terms".
 */
export const maskRowsOnThisShard = async <ROW extends { message?: unknown; reasoning?: string; text?: string; typedText?: string }>(
    context: Pick<QueryCtx, "db">,
    thread: Pick<Doc<"threads">, "_id" | "isPublic" | "orgSharedWith" | "userId">,
    authorId: string,
    rows: ROW[],
): Promise<{ maskOwner?: string; rows: ROW[] } | null> => {
    const db = systemDb(context);

    if (thread.isPublic !== true && !(await threadSharedWithOthers({ db }, thread, thread.userId ?? "", Date.now()))) {
        return { rows };
    }

    if (!servesUser(authorId)) {
        return null;
    }

    const prefs = await db.aiUserPreferences.findFirst({ where: { userId: authorId } });

    if (!prefs?.sensitiveTermsEncrypted) {
        return { rows };
    }

    const mask = createSensitiveTermMask(await readStoredEntries(prefs.sensitiveTermsEncrypted));

    return { maskOwner: authorId, rows: rows.map((row) => maskStoredRow(row, mask)) };
};

/**
 * The person's terms with their placeholder ids, decrypted, for a chat run. Fails closed (`readStoredEntries`), so the run
 * stops rather than sending the model the text unmasked.
 */
export const getSensitiveTermsQuery = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.object({ id: v.string(), term: v.string() })))
    .query(async ({ args: { userId }, ctx: context }) => {
        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        return prefs?.sensitiveTermsEncrypted ? await readStoredEntries(prefs.sensitiveTermsEncrypted) : [];
    });

/**
 * The caller's own terms, for the settings page to show and edit. Owner-only: `ctx.user` is the only person it reads, and
 * the list never leaves that person's account.
 */
export const getSensitiveTerms = authQuery
    .input({})
    .output(v.object({ terms: v.array(v.string()) }))
    .query(async ({ ctx: context }) => {
        // An admin acting as the owner does not read the owner's private list, as the mutations refuse to change it.
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Sensitive terms cannot be read while impersonating");
        }

        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", context.user.userId))
            .unique();

        const terms = prefs?.sensitiveTermsEncrypted ? await readStoredTerms(prefs.sensitiveTermsEncrypted) : [];

        return { terms };
    });

/** The most texts one restore call takes. A thread page carries at most its own page size of rows, each with three strings. */
const MAX_RESTORE_TEXTS = 300;

/**
 * The caller's OWN terms put back into message text the caller already holds: a row a collaborator wrote in a shared thread is
 * stored masked with that collaborator's placeholders, which the owner's query cannot read (the terms are on the collaborator's
 * shard). The caller sends the strings of their own rows; only the caller's placeholders are restored, and any other one reads as
 * the label. So the action reveals nothing the caller does not already hold. An impersonating session reads no person's terms.
 */
export const restoreOwnText = authAction
    .input({ texts: v.array(v.string().max(MAX_LENGTH.text)).max(MAX_RESTORE_TEXTS) })
    .output(v.array(v.string()))
    .action(async ({ args: { texts }, ctx: context }) => {
        if (context.user.impersonatedBy) {
            return texts.map((text) => viewText(text));
        }

        const { userId } = context.user;
        const entries = servesUser(userId)
            ? await context.runQuery(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId })
            : await callOnShard(internal.chat.sensitive_terms_store.getSensitiveTermsQuery, { userId }, { shardKey: userId });

        return texts.map((text) => viewText(text, entries));
    });
