/**
 * The person's sensitive terms (`lib/sensitive-terms.ts`), stored as ONE ciphertext of a JSON list in
 * `aiUserPreferences.sensitiveTermsEncrypted`. A chat run reads them back where it builds the model's input
 * (`chat/execute.ts`). Server-only: `redactPreferences` keeps the column out of every client view and the audit
 * history leaves it out.
 */
import { LunoraError, v } from "lunorash/server";

import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { internalQuery } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { decryptKey, encryptKey } from "../lib/encryption";
import { MAX_LENGTH } from "../lib/validators";
import { MAX_SENSITIVE_TERMS, normalizeSensitiveTerms } from "./lib/sensitive-terms";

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
    .input({ terms: v.array(v.string().max(MAX_LENGTH.short)).max(MAX_SENSITIVE_TERMS) })
    .output(v.null())
    .mutation(async ({ args: { terms }, ctx: context }) => {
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

        await saveAiUserPreferences(
            context.db,
            prefs,
            context.user.userId,
            { sensitiveTermsEncrypted: await encryptKey(JSON.stringify(normalized.terms), "sensitive-terms") },
            context.user.activeOrganization?.id ?? null,
        );

        // The count only: the terms themselves never reach the log.
        context.log.event("chat.set_sensitive_terms", { count: normalized.terms.length });

        return null;
    });

/**
 * The person's terms, decrypted, for a chat run. Fails closed: a column that will not decrypt, or holds something other than
 * a valid list, throws, so the run stops rather than sending the model the text unmasked.
 */
export const getSensitiveTermsQuery = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.string()))
    .query(async ({ args: { userId }, ctx: context }) => {
        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        if (!prefs?.sensitiveTermsEncrypted) {
            return [];
        }

        const stored: unknown = JSON.parse(await decryptKey(prefs.sensitiveTermsEncrypted, "sensitive-terms"));

        if (!Array.isArray(stored) || stored.some((term) => typeof term !== "string")) {
            throw new Error("The sensitive terms column does not hold a list of strings");
        }

        const normalized = normalizeSensitiveTerms(stored);

        if (!normalized.ok) {
            throw new Error(`The stored sensitive terms are invalid: ${normalized.problem}`);
        }

        return normalized.terms;
    });
