/**
 * The person's choice on usage measurement, kept on the server so that a run with no browser open can respect it. The browser asks
 * (the consent dialog) and sends each choice made while signed in, and any refusal it holds
 * (`apps/web/src/providers/measurement-consent-record.tsx`); no row, a withdrawn one or one too old is no consent.
 */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { authMutation, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";

const MEASUREMENT_PURPOSE = "measurement";

const consentRow = async (context: Pick<QueryCtx, "db">, userId: string) =>
    await context.db
        .query("gdprConsent")
        .withIndex("by_user_and_purpose", (q) => q.eq("userId", userId).eq("purpose", MEASUREMENT_PURPOSE))
        .first();

/** How long a choice holds in the browser (the consent dialog's default), after which it asks again. */
const CONSENT_VALID_MS = 365 * 24 * 60 * 60 * 1000;

export const hasMeasurementConsent = async (context: Pick<QueryCtx, "db" | "now">, userId: string): Promise<boolean> => {
    const row = await consentRow(context, userId);

    return row?.granted === true && row.revokedAt === undefined && row.grantedAt > context.now - CONSENT_VALID_MS;
};

/** One row per person: its audit history holds the earlier choices. The newest choice wins, whichever device's arrives last. */
const storeChoice = async (context: MutationCtx, userId: string, granted: boolean, decidedAt: number): Promise<void> => {
    const row = await consentRow(context, userId);

    if (!row) {
        // A refusal is stored too, so that an older grant from another device cannot follow it.
        await context.db.insert("gdprConsent", {
            granted,
            grantedAt: decidedAt,
            purpose: MEASUREMENT_PURPOSE,
            userId,
            ...(!granted && { revokedAt: decidedAt }),
        });

        return;
    }

    if (decidedAt <= Math.max(row.grantedAt, row.revokedAt ?? 0)) {
        return;
    }

    await patchRow(context.db, "gdprConsent", row, granted ? { granted, grantedAt: decidedAt, revokedAt: undefined } : { granted, revokedAt: decidedAt });
};

export const setMeasurementConsent = authMutation
    .use(rateLimit("settings/update"))
    /** `decidedAt`: when the person chose, in the browser that asked. */
    .input({ decidedAt: v.number(), granted: v.boolean() })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        // An admin acting as the account cannot consent for its owner.
        if (context.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Only the account's owner can give or withdraw consent");
        }

        // A clock that runs ahead must not hold off every later choice.
        await storeChoice(context, context.user.userId, args.granted, Math.min(args.decidedAt, context.now));

        return null;
    });
