"use client";

import { useLingui } from "@lingui/react/macro";
import { travelAction, withDismissedZone } from "@neore/client-runtime";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";

import { readTravelMemory, writeTravelMemory } from "../lib/travel-memory";
import { browserTimeZone } from "../lib/zones";

const TOAST_ID = "travel-zone";

/** The device's zone, read again whenever the person comes back to the app: a laptop changes it while the tab stays open. */
const useDeviceZone = (): string => {
    const [zone, setZone] = useState(() => browserTimeZone());

    useEffect(() => {
        const refresh = () => setZone(browserTimeZone());

        document.addEventListener("visibilitychange", refresh);
        globalThis.addEventListener("focus", refresh);

        return () => {
            document.removeEventListener("visibilitychange", refresh);
            globalThis.removeEventListener("focus", refresh);
        };
    }, []);

    return zone;
};

const TravelZoneWatch = ({ userId }: { userId: string }) => {
    const { t } = useLingui();
    const deviceZone = useDeviceZone();
    const { data: settings } = useUserSettings();
    const { mutate } = useUpdateUserSettings();
    const savedZone = settings?.timezone;
    const automatic = settings?.autoUpdateTimezone === true;
    const isLoaded = settings !== undefined;

    useEffect(() => {
        if (!isLoaded) {
            return undefined;
        }

        const memory = readTravelMemory(userId);
        const action = travelAction({ automatic, deviceZone, memory, now: Date.now(), savedZone });

        // The move is dealt with once: an automatic update that fails puts the old zone back, and the person is then asked.
        writeTravelMemory(userId, { ...memory, lastZone: deviceZone });

        if (action === "none") {
            toast.dismiss(TOAST_ID);

            return undefined;
        }

        const switchZone = () => {
            mutate(
                { timezone: deviceZone },
                {
                    onError: () => toast.error(t`Your time zone could not be changed.`),
                    onSuccess: () => toast.success(t`Your time zone is now ${deviceZone}.`),
                },
            );
        };

        if (action === "update") {
            switchZone();

            return undefined;
        }

        // The toast reports every way it closes, ours included (the zone changed elsewhere, a sign-out): only the person's counts as "keep".
        const offer = { isOpen: true };
        const keep = () => {
            if (offer.isOpen) {
                writeTravelMemory(userId, withDismissedZone(readTravelMemory(userId), deviceZone));
            }
        };

        toast.info(t`This device is in the time zone ${deviceZone}.`, {
            action: { label: t`Switch`, onClick: switchZone },
            cancel: { label: t`Keep ${savedZone}`, onClick: keep },
            description: t`Your account uses ${savedZone}. Schedules that follow your time zone move when you switch.`,
            duration: Infinity,
            id: TOAST_ID,
            onDismiss: keep,
        });

        return () => {
            offer.isOpen = false;
        };
    }, [automatic, deviceZone, isLoaded, mutate, savedZone, t, userId]);

    // The offer names one account's zone, so it goes when that account does.
    useEffect(
        () => () => {
            toast.dismiss(TOAST_ID);
        },
        [],
    );

    return null;
};

/** Notices that the device is in another time zone than the account's, and offers to switch. Never switches unasked, unless the person turned that on. */
const TravelZonePrompt = () => {
    const isReady = useAfterFirstPaint();
    const { data: session } = useAuthSession();
    const userId = session?.user.id;

    return isReady && userId !== undefined ? <TravelZoneWatch key={userId} userId={userId} /> : null;
};

export default TravelZonePrompt;
