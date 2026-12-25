import { useExplicitChoice } from "@c15t/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";

/** The last choice this browser sent, `<user id>:<when it was made>`, so a page load does not send it again. */
const SENT_CHOICE_KEY = "neore:measurement-choice-sent";

const readSent = (): string | null => {
    try {
        return globalThis.localStorage.getItem(SENT_CHOICE_KEY);
    } catch {
        return null;
    }
};

const writeSent = (choice: string): void => {
    try {
        globalThis.localStorage.setItem(SENT_CHOICE_KEY, choice);
    } catch {
        // Storage blocked: the next page sends it again, which changes nothing on the server.
    }
};

/**
 * Tells the server the analytics choice a signed-in person makes in the consent dialog, which runs without a browser follow
 * (`backend/lunora/gdpr/consent.ts`). A yes found in the browser at sign-in may be someone else's, so it never opts the account in. A no
 * always counts, so one given while signed out still stops what the account had allowed; the server keeps whichever choice is newer.
 */
const MeasurementConsentRecord: FC = () => {
    const crpc = useCRPC();
    const { data: session } = useAuthSession();
    const decision = useExplicitChoice()?.categories.measurement;
    const { mutate } = useMutation(crpc.gdpr.consent.setMeasurementConsent.mutationOptions());

    const userId = session?.user && !session.user.isAnonymous ? session.user.id : undefined;
    const signedInAt = session?.session?.createdAt === undefined ? undefined : new Date(session.session.createdAt).getTime();
    const decidedAt = decision?.confirmedAt;
    const granted = decision?.value;

    useEffect(() => {
        if (userId === undefined || signedInAt === undefined || decidedAt === undefined || granted === undefined || (granted && decidedAt < signedInAt)) {
            return;
        }

        const choice = `${userId}:${String(decidedAt)}`;

        if (readSent() === choice) {
            return;
        }

        mutate(
            { decidedAt, granted },
            {
                onSuccess: () => {
                    writeSent(choice);
                },
            },
        );
    }, [decidedAt, granted, mutate, signedInAt, userId]);

    return null;
};

export default MeasurementConsentRecord;
