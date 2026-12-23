/**
 * The settings switches for which events push (`push-events.ts`): a run finishing, a run failing, a run waiting for the
 * person. They apply to the whole account — every browser, phone and desktop shell it has — and gate the push only: the
 * notification record in the bell and the in-app toasts (`chat-toast-settings.ts`) are written regardless.
 * Absent means on, so an existing account keeps the pushes it had.
 */
import { v } from "lunorash/server";

import type { UserSettingsPatch } from "../auth/lib/preference-writes";
import { saveUserSettings } from "../auth/lib/preference-writes";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { authMutation, rateLimit } from "../lib/crpc";
import type { PushEvent } from "./push-events";

const pushEvent = v.union(v.literal("failed"), v.literal("finished"), v.literal("input"));

const patchFor = (event: PushEvent, enabled: boolean): UserSettingsPatch => {
    switch (event) {
        case "failed": {
            return { pushFailedEnabled: enabled };
        }
        case "finished": {
            return { pushFinishedEnabled: enabled };
        }
        default: {
            return { pushInputEnabled: enabled };
        }
    }
};

/** The settings switch for one push event. */
export const setPushEventEnabled = authMutation
    .use(rateLimit("notifications/update"))
    .input({ enabled: v.boolean(), event: pushEvent })
    .output(v.null())
    .mutation(async ({ args: { enabled, event }, ctx }) => {
        const { userId } = ctx.user;

        if (await isAccountDeletionUnderway(ctx, userId)) {
            return null;
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        await saveUserSettings(ctx.db, settings, userId, patchFor(event, enabled), ctx.user.activeOrganization?.id ?? null);

        ctx.log.event("notifications.set_push_event_enabled", { enabled, event });

        return null;
    });
