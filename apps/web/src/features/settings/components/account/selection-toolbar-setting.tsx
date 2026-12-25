"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { showsSelectionToolbar, useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { captureException } from "@/lib/analytics/posthog-client";

/** Whether selecting text in a message opens the Pin, Quote and Copy toolbar. On by default; saved in this browser only. */
const SelectionToolbarSetting: FC = () => {
    const { t } = useLingui();
    const enabled = useUIStateStore((state) => showsSelectionToolbar(state.preferences));
    const setUserPreferences = useUIStateStore((state) => state.setUserPreferences);

    return (
        <SettingsRow
            control={
                <Switch
                    aria-describedby="selection-toolbar-description"
                    checked={enabled}
                    id="selection-toolbar"
                    onCheckedChange={(checked) => {
                        try {
                            setUserPreferences({ selectionToolbar: checked });
                        } catch (error) {
                            // The store applies the value before it writes, so the switch already shows it; only the error is reported.
                            captureException(error, { context: "selection_toolbar_setting" });
                        }
                    }}
                />
            }
            description={t`Selecting text in a message shows a small toolbar to pin, quote or copy it. Turn this off to select text without it. Saved in this browser only.`}
            descriptionId="selection-toolbar-description"
            htmlFor="selection-toolbar"
            title={t`Show actions for selected text`}
        />
    );
};

export default SelectionToolbarSetting;
