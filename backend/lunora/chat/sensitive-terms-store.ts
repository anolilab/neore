/**
 * The person's sensitive terms (`lib/sensitive-terms.ts`), stored as ONE ciphertext of a JSON list in
 * `aiUserPreferences.sensitiveTermsEncrypted`. A chat run reads them back where it builds the model's input
 * (`chat/execute.ts`). Server-only: `redactPreferences` keeps the column out of every client view and the audit
 * history leaves it out.
 */
import { LunoraError, v } from "lunorash/server";

import { readRunPolicy, runSetting } from "../auth/lib/run-settings";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { internalQuery } from "../_generated/server";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { decryptKey, encryptKey } from "../lib/encryption";
import { MAX_LENGTH } from "../lib/validators";
import { type SensitiveTermEntry, MAX_SENSITIVE_TERMS, newPlaceholderId, normalizeSensitiveTerms } from "./lib/sensitive-terms";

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

        // A term that stays keeps its placeholder id, also when only its case changed (the list is deduplicated the same way);
        // a new term gets a fresh random one.
        const kept = new Map(current.map((entry) => [entry.term.toLowerCase(), entry.id]));
        const taken = new Set(kept.values());
        const entries: SensitiveTermEntry[] = normalized.terms.map((term) => {
            const id = kept.get(term.toLowerCase()) ?? newPlaceholderId(taken);

            taken.add(id);

            return { id, term };
        });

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
