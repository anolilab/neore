/**
 * The language of the app and of the mails the person gets without having asked for one: `userSettings.appLanguage`.
 *
 * It is not `userSettings.language`, which is the language of the AI's replies. The web app writes it when a signed-in person picks a
 * language, and once per sign-in when it is missing or differs (`features/layout/components/app-language-sync.tsx`). Rows written
 * before it existed have none, and are mailed in English.
 */
import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { saveUserSettings } from "../auth/lib/preference-writes";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { authMutation, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { emailLocaleOf } from "./locale";

/** Spelled out: codegen reads an argument's type from its literal. The same nine as `EMAIL_LOCALES`, which a test pins. */
const vAppLanguage = v.union(
    v.literal("de"),
    v.literal("en"),
    v.literal("es"),
    v.literal("fr"),
    v.literal("it"),
    v.literal("ja"),
    v.literal("pl"),
    v.literal("pt"),
    v.literal("zh"),
);

/** Stores the language the signed-in person uses the app in. A write that changes nothing, and one made while an admin acts as the person, is skipped. */
export const setAppLanguage = authMutation
    .use(rateLimit("settings/update"))
    .input({ language: vAppLanguage })
    .output(v.null())
    .mutation(async ({ args: { language }, ctx }) => {
        const { userId } = ctx.user;

        // An admin's own browser language must not become the person's.
        if (ctx.user.impersonatedBy || (await isAccountDeletionUnderway(ctx, userId))) {
            return null;
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        if (settings?.appLanguage === language) {
            return null;
        }

        await saveUserSettings(ctx.db, settings, userId, { appLanguage: language }, ctx.user.activeOrganization?.id ?? null);

        return null;
    });

/** The stored language of one person, from their own shard (`callOnShard` with `shardKey: userId`). `null` when none is stored or the value is not one of the nine. */
export const appLanguageOf = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vAppLanguage, v.null()))
    .query(async ({ args: { userId }, ctx }) => {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        return emailLocaleOf(settings?.appLanguage) ?? null;
    });

/** The id of the account that has this address, if any (a global table, so any shard answers). */
export const userIdOfEmail = internalQuery
    .input({ email: v.string().max(MAX_LENGTH.short) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { email }, ctx }) => {
        const user = await ctx.db.user.findFirst({ where: { email: email.trim().toLowerCase() } });

        return user ? String(user._id) : null;
    });
