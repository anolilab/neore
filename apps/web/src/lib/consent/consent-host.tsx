import type { ComponentType } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { markMeasurementConsentUnread } from "@/lib/analytics/posthog-client";
import { retryChunk } from "@/lib/native/shell-chunk";

import type { ConsentIslandProps } from "./consent-island";
import { consentDialogRequests, useConsentCodeStatus } from "./consent-requests";

const loadIsland = async (): Promise<ComponentType<ConsentIslandProps>> => {
    const { default: Island } = await import("./consent-island");

    return Island;
};

interface ConsentHostProps extends ConsentIslandProps {
    /** The first wait between two tries of a failed load, in milliseconds. */
    baseDelay?: number;
    load?: () => Promise<ComponentType<ConsentIslandProps>>;
}

/**
 * Loads the consent code right after the page has appeared and mounts it beside the app, not around it, so nothing of the page remounts
 * when it arrives. It renders nothing on the server and on the first client render.
 *
 * Until it has arrived the choice is not known, and PostHog does not start (`whenMeasurementConsentSettled`). When the load fails after
 * its retries, PostHog starts as for a visitor who has not agreed, and the code is loaded again once the window is back online or
 * somebody asks for the consent dialog.
 */
const ConsentHost = ({ baseDelay, load = loadIsland, ...islandProps }: ConsentHostProps) => {
    const [Island, setIsland] = useState<ComponentType<ConsentIslandProps> | null>(null);
    const isLoadingRef = useRef(false);

    const start = useCallback(() => {
        if (isLoadingRef.current) {
            return;
        }

        isLoadingRef.current = true;
        useConsentCodeStatus.setState({ status: "loading" });
        void retryChunk(load, undefined, baseDelay)
            .then((loaded) => {
                setIsland(() => loaded);
                useConsentCodeStatus.setState({ status: "ready" });

                return undefined;
            })
            .catch((error: unknown) => {
                // eslint-disable-next-line no-console -- the only trace of why there is no consent banner on this page
                console.warn("[Consent] The consent code did not load:", error);
                // Not opened later out of nowhere: the person has been told, and asks again.
                consentDialogRequests.store.getState().take();
                useConsentCodeStatus.setState({ status: "failed" });
                markMeasurementConsentUnread();
            })
            .finally(() => {
                isLoadingRef.current = false;
            });
    }, [baseDelay, load]);

    useEffect(() => {
        if (Island) {
            return undefined;
        }

        start();
        globalThis.addEventListener("online", start);

        const stopListening = consentDialogRequests.store.subscribe(({ pending }) => {
            if (pending) {
                start();
            }
        });

        return () => {
            globalThis.removeEventListener("online", start);
            stopListening();
        };
    }, [Island, start]);

    return Island ? <Island {...islandProps} /> : null;
};

export default ConsentHost;
