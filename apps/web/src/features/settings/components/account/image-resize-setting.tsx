"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { resizesImageAttachments, useUIStateStore, withImageResizing } from "@/features/layout/stores/ui-state-store";
import { captureException } from "@/lib/analytics/posthog-client";
import { ORIGINAL_IMAGE_MAX_BYTES, ORIGINAL_IMAGE_MAX_EDGE, originalImageMegabytes } from "@/lib/upload/original-image-limits";

/**
 * Whether a large photo is shrunk and saved as a JPEG before it is attached to a chat. On by default; off sends the file as it
 * is, with what is embedded in it (a photo's location included), and refuses an image over what a model provider takes.
 * Saved in this browser only, for the signed-in account: the resizing happens here, on this device, and another account on
 * the same browser keeps resizing on until it switches it off itself.
 */
const ImageResizeSetting: FC = () => {
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const userId = session?.user?.id;
    const enabled = useUIStateStore((state) => resizesImageAttachments(state.preferences, userId));
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);
    const maxMegabytes = originalImageMegabytes(ORIGINAL_IMAGE_MAX_BYTES);
    const maxEdge = ORIGINAL_IMAGE_MAX_EDGE;

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby="image-resize-description"
                    checked={enabled}
                    disabled={userId === undefined}
                    id="image-resize"
                    onCheckedChange={(checked) => {
                        try {
                            if (userId !== undefined) {
                                setUserPreferences({ resizeOffUsers: withImageResizing(useUIStateStore.getState().preferences, userId, checked) });
                            }
                        } catch (error) {
                            // The store applies the value before it writes, so the switch already shows it; only the error is reported.
                            captureException(error, { context: "image_resize_setting" });
                        }
                    }}
                />
            }
            description={t`Large photos are shrunk and saved as JPEG before they are attached, which also removes the location and other data embedded in the file. Turn this off to send images exactly as they are. An image over ${maxMegabytes} MB or ${maxEdge} pixels on its longest side is then refused, because model providers reject it. Saved in this browser only.`}
            descriptionId="image-resize-description"
            htmlFor="image-resize"
            title={t`Resize attached images`}
        />
    );
};

export default ImageResizeSetting;
