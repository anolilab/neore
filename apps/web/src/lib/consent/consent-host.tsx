import type { ComponentType } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { ErrorBoundary } from "@/components/error-boundary";
import { markMeasurementConsentUnread } from "@/lib/analytics/measurement-consent";
import { retryChunk } from "@/lib/native/shell-chunk";

import type { ConsentIslandProps } from "./consent-island";
import { consentDialogRequests, useConsentCodeStatus } from "./consent-requests";

const loadIsland = async (): Promise<ComponentType<ConsentIslandProps>> => {
    const { default: Island } = await import("./consent-island");

    return Island;
};

/** No consent code on this page: who asked for the dialog is told, and PostHog starts as for a refusal. */
const giveUp = (): void => {
    // Not opened later out of nowhere: the person has been told, and asks again.
    consentDialogRequests.store.getState().take();
    useConsentCodeStatus.setState({ status: "failed" });
    markMeasurementConsentUnread();
};

const renderNothing = (): null => null;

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
 * somebody asks for the consent dialog. Code that throws while rendering is dropped and tried again the same way.
 */
const ConsentHost = ({ baseDelay, load = loadIsland, ...islandProps }: ConsentHostProps) => {
    const [Island, setIsland] = useState<ComponentType<ConsentIslandProps> | null>(null);
    const isLoadingRef = useRef(false);

    // Dropped after a render crash: the next press or return online loads it again, and mounts it under a new boundary.
    const handleCrash = useCallback(() => {
        giveUp();
        setIsland(null);
    }, []);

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
                giveUp();
            })
            .finally(() => {
                isLoadingRef.current = false;
            });
    }, [baseDelay, load]);

    // Apart from the listeners below, which come back after a crash: loading again on our own would loop on a library that always throws.
    useEffect(() => {
        start();
    }, [start]);

    useEffect(() => {
        if (Island) {
            return undefined;
        }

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

    // The host also stands on the error pages, where a consent library that throws while rendering would leave nothing on screen.
    return Island ? (
        <ErrorBoundary fallback={renderNothing} onError={handleCrash} showToast={false}>
            <Island {...islandProps} />
        </ErrorBoundary>
    ) : null;
};

export default ConsentHost;
