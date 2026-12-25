import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";

import { canCaptureRealtime, getSpeechRecognition } from "./web-speech";

/** Whether the browser refuses the microphone, followed as the person changes it. Unknown (no Permissions API for it) counts as allowed. */
const useMicrophoneDenied = (): boolean => {
    const [denied, setDenied] = useState(false);

    useEffect(() => {
        const controller = new AbortController();

        const follow = async () => {
            // A browser that does not know the name rejects, and one without the API throws: a press then asks, as before.
            const permission = await navigator.permissions.query({ name: "microphone" as PermissionName });

            if (controller.signal.aborted) {
                return;
            }

            const apply = () => setDenied(permission.state === "denied");

            apply();
            permission.addEventListener("change", apply, { signal: controller.signal });
        };

        follow().catch(() => undefined);

        return () => controller.abort();
    }, []);

    return denied;
};

/** Why a voice take cannot start now, for the person to read; `undefined` when it can. */
export const useVoiceInputBlock = (isComposerLocked: boolean | undefined): string | undefined => {
    const { t } = useLingui();
    const denied = useMicrophoneDenied();

    if (!getSpeechRecognition() && !canCaptureRealtime()) {
        return t`This browser does not support voice input.`;
    }

    if (denied) {
        return t`Microphone access is blocked. Allow it in your browser settings to use voice input.`;
    }

    return isComposerLocked ? t`Voice input is off while the message box is locked.` : undefined;
};
