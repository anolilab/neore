import { useActiveUI, usePromptRequirement, useSetActiveUI } from "@c15t/react";
import type { ComponentType } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { retryChunk } from "@/lib/native/shell-chunk";

import { consentDialogRequests } from "./consent-requests";

const loadDialog = async (): Promise<ComponentType> => {
    const { ConsentDialog: Dialog } = await import("@c15t/react/components/consent-dialog");

    return Dialog;
};

interface ConsentDialogProps {
    /** The first wait between two tries of a failed load, in milliseconds. */
    baseDelay?: number;
    load?: () => Promise<ComponentType>;
}

/**
 * The consent dialog, loaded after the page: it is opened only from the consent banner or the privacy settings. Not the package's own
 * deferred `ConsentDialog`: that one throws into the root error boundary when its chunk does not load.
 *
 * Asking for the dialog closes the banner. While the dialog cannot be shown, the banner is put back at once, so a person who still
 * owes an answer can always refuse. The dialog opens when it arrives, unless they moved on meanwhile; if it does not arrive, asking
 * again or coming back online loads it anew.
 */
const ConsentDialog = ({ baseDelay, load = loadDialog }: ConsentDialogProps) => {
    const activeUI = useActiveUI();
    const setActiveUI = useSetActiveUI();
    const isAnswerOwed = usePromptRequirement().kind !== "none";
    const [Dialog, setDialog] = useState<ComponentType | null>(null);
    const isLoadingRef = useRef(false);
    // What was put back in place of the dialog that was asked for, while it is still wanted.
    const insteadRef = useRef<"banner" | "none" | null>(null);

    const start = useCallback(() => {
        if (isLoadingRef.current) {
            return;
        }

        isLoadingRef.current = true;
        void retryChunk(load, undefined, baseDelay)
            .then((loaded) => setDialog(() => loaded))
            .catch(() => {
                insteadRef.current = null;
            })
            .finally(() => {
                isLoadingRef.current = false;
            });
    }, [baseDelay, load]);

    // The privacy settings ask from outside this code (`consentDialogRequests`).
    useEffect(() => consentDialogRequests.consume(() => setActiveUI("dialog")), [setActiveUI]);

    useEffect(() => {
        if (Dialog) {
            return undefined;
        }

        start();
        globalThis.addEventListener("online", start);

        return () => globalThis.removeEventListener("online", start);
    }, [Dialog, start]);

    // Before the browser paints, so the banner does not blink.
    useLayoutEffect(() => {
        if (activeUI !== "dialog" || Dialog) {
            return;
        }

        insteadRef.current = isAnswerOwed ? "banner" : "none";
        setActiveUI(insteadRef.current);
        start();
    }, [activeUI, Dialog, isAnswerOwed, setActiveUI, start]);

    useEffect(() => {
        if (!Dialog || insteadRef.current === null) {
            return;
        }

        if (insteadRef.current === (activeUI ?? "none")) {
            setActiveUI("dialog");
        }

        insteadRef.current = null;
    }, [activeUI, Dialog, setActiveUI]);

    return Dialog ? <Dialog /> : null;
};

export default ConsentDialog;
