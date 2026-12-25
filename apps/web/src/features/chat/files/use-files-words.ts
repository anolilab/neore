import { useLingui } from "@lingui/react/macro";
import { formatFileSize } from "@neore/ui/components/file-renderers/file-type-utilities";

import type { FilesBlock, ViewReason } from "./files-model";

/** Why there is nothing to show: a heading line and one sentence of what to do. */
export interface FilesWords {
    detail: string;
    title: string;
}

/** Why the computer answers no request for the folder. */
export const useFilesBlockWords = (): Record<FilesBlock, FilesWords> => {
    const { t } = useLingui();

    return {
        declined: {
            detail: t`You said no when Neore asked. Restart the Neore app to be asked again.`,
            title: t`Showing files was declined`,
        },
        ended: {
            detail: t`Send a message to start the agent again, then reload.`,
            title: t`This session has ended`,
        },
        not_desktop: {
            detail: t`The files stay on your computer, so only the Neore desktop app can show them.`,
            title: t`Open this chat in the desktop app`,
        },
        off: {
            detail: t`Turn on the files view for this folder in the Neore app's computer window, under Folder features.`,
            title: t`The files view is off for this folder`,
        },
        offline: {
            detail: t`The files show again once the computer is back online.`,
            title: t`This computer is offline`,
        },
        outdated: {
            detail: t`Update the Neore desktop app on this computer to see its files here.`,
            title: t`The desktop app is too old`,
        },
        rate_limited: {
            detail: t`Wait a moment, then try again.`,
            title: t`Too many requests`,
        },
        refused: {
            detail: t`The files of this folder cannot be shown right now.`,
            title: t`The computer did not show the files`,
        },
        starting: {
            detail: t`Reload in a moment.`,
            title: t`The agent is starting`,
        },
    };
};

/** Why one file was not handed over. `size` is what the computer reported, 0 when it did not say. */
export const useFileRefusedWords = (size: number): Record<ViewReason, FilesWords> => {
    const { t } = useLingui();

    return {
        hard_linked: {
            detail: t`It has another name elsewhere on the computer, so it is not opened here.`,
            title: t`This file is not shown`,
        },
        not_found: {
            detail: t`It may have been moved or removed. Reload the folder.`,
            title: t`This file is gone`,
        },
        path: {
            detail: t`Its path is not one the files view can read.`,
            title: t`This file is not shown`,
        },
        secret: {
            detail: t`Files that often hold keys or passwords are listed but never opened.`,
            title: t`This file is kept private`,
        },
        too_large: {
            detail: size > 0 ? t`It is ${formatFileSize(size)}, more than the files view opens.` : t`It is more than the files view opens.`,
            title: t`This file is too large`,
        },
        unreadable: {
            detail: t`It is a link, a device or a file the computer could not read.`,
            title: t`This file is not shown`,
        },
    };
};
