import { useSnapshot } from "@c15t/react";
import type { FC } from "react";
import { useEffect, useState } from "react";

import { getPostHog, setMeasurementConsent } from "@/lib/analytics/posthog-client";
import isPolicySettled from "@/lib/consent/policy-settled";

import { applyMeasurementConsent } from "./analytics-provider";

/** How long a visitor with no stored choice waits for a consent backend that does not answer, before PostHog starts as for a refusal. */
export const SETTLE_WAIT_MS = 5000;

interface PostHogConsentSyncProps {
    /** The policy comes from a consent backend, so it can take a request to arrive. */
    isHosted: boolean;
}

/**
 * Apply the consent permissions to PostHog, and with the first of them let it start (`whenMeasurementConsentSettled`).
 *
 * Mounted inside the live `<ConsentProvider>` of `lib/consent/consent-island.tsx`. c15t 3's callbacks no longer fire at
 * startup, so this follows the snapshot instead: the first state it forwards, and every change after it.
 *
 * c15t answers "not granted" for everyone until it has read the stored choice and resolved the policy, which is not an answer:
 * forwarded, it would drop what was queued and opt out a visitor who accepted. So nothing is forwarded until the policy is there
 * (or failed to load, which c15t treats as a refusal). With a consent backend that takes a request, a stored choice speaks for
 * itself meanwhile, so PostHog waits for the backend only for a visitor who has not chosen, and at most `SETTLE_WAIT_MS`.
 */
const PostHogConsentSync: FC<PostHogConsentSyncProps> = ({ isHosted }) => {
    const snapshot = useSnapshot();
    const { effectivePermissions, explicitChoice, privacySignals } = snapshot;
    const [isWaitOver, setIsWaitOver] = useState(false);

    useEffect(() => {
        const timer = setTimeout(setIsWaitOver, SETTLE_WAIT_MS, true);

        return () => clearTimeout(timer);
    }, []);

    const isSettled = isPolicySettled(snapshot);
    const stored = explicitChoice?.categories.measurement?.value;
    let measurement: boolean | undefined;

    if (isSettled) {
        measurement = effectivePermissions.measurement;
    } else if (isHosted && stored !== undefined) {
        // A live Global Privacy Control signal restricts a stored yes.
        measurement = stored && !(privacySignals.gpc.override ?? privacySignals.gpc.detected);
    } else if (isWaitOver) {
        measurement = effectivePermissions.measurement;
    }

    useEffect(() => {
        if (measurement === undefined) {
            return;
        }

        // Before `posthog.init` on a page load; the `loaded` callback applies what arrived before then.
        setMeasurementConsent(measurement);

        const posthog = getPostHog();

        if (posthog?.__loaded) {
            applyMeasurementConsent(posthog, measurement);
        }
    }, [measurement]);

    return null;
};

export default PostHogConsentSync;
