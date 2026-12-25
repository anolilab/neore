import type { FC } from "react";
import { useHotkeys } from "react-hotkeys-hook";

import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";

import { convertRecordedShortcutToHotkeysHook } from "../lib/recorded-shortcut-converter";
import { isTextEntryKeystroke } from "../lib/text-entry";

interface RecordedShortcutProps {
    command: keyof KeyboardShortcuts;
    description: string;
    onShortcut?: (action: keyof KeyboardShortcuts, event: KeyboardEvent) => void;
    shortcut: string | undefined;
}

/**
 * Registers one command that has no default chord and runs only on what the person recorded. A chord with a modifier works from the
 * composer too; a bare key stays with the field it is typed in.
 */
const RecordedShortcut: FC<RecordedShortcutProps> = ({ command, description, onShortcut, shortcut }) => {
    useHotkeys(
        convertRecordedShortcutToHotkeysHook(shortcut),
        (event) => {
            if (!isTextEntryKeystroke(event)) {
                onShortcut?.(command, event);
            }
        },
        {
            description,
            enabled: Boolean(shortcut),
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [command, onShortcut, shortcut],
    );

    return null;
};

export default RecordedShortcut;
