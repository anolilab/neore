import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { FolderLock } from "lucide-react";
import type { FC } from "react";

import type { FilesBlock, ViewReason } from "./files-model";

const unitOf = (bytes: number): { divisor: number; unit: "byte" | "kilobyte" | "megabyte" } => {
    if (bytes >= 1024 * 1024) {
        return { divisor: 1024 * 1024, unit: "megabyte" };
    }

    return bytes >= 1024 ? { divisor: 1024, unit: "kilobyte" } : { divisor: 1, unit: "byte" };
};

/** A byte count in the reader's units and language ("1.5 MB"). */
export const useByteFormatter = (): ((bytes: number) => string) => {
    const { i18n } = useLingui();

    return (bytes) => {
        const { divisor, unit } = unitOf(bytes);

        return new Intl.NumberFormat(i18n.locale, { maximumFractionDigits: 1, style: "unit", unit }).format(bytes / divisor);
    };
};

interface NoticeProps {
    className?: string;
    /** The words, as a heading line and one sentence of what to do. */
    detail: string;
    title: string;
}

/** A card that says why there is nothing to show. Plain text: no live region, so an assistive reader is not told on every redraw. */
export const FilesCard: FC<NoticeProps> = ({ className, detail, title }) => (
    <div
        className={cn("surface-well text-muted-foreground flex flex-col items-start gap-1 rounded-[10px] p-3 text-xs/relaxed", className)}
        data-slot="files-card"
    >
        <FolderLock aria-hidden="true" className="size-4 shrink-0" />
        <p className="text-foreground text-sm font-medium">{title}</p>
        <p>{detail}</p>
    </div>
);

/** The state of the whole tab: why the folder cannot be listed. */
export const FilesBlockedCard: FC<{ block: FilesBlock; className?: string }> = ({ block, className }) => {
    const { t } = useLingui();
    const words: Record<FilesBlock, { detail: string; title: string }> = {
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

    return <FilesCard className={className} {...words[block]} />;
};

/** The state of one file that was asked for and not shown. `size` is what the computer reported. */
export const FileRefusedCard: FC<{ className?: string; reason: ViewReason; size: number }> = ({ className, reason, size }) => {
    const { t } = useLingui();
    const formatBytes = useByteFormatter();
    const words: Record<ViewReason, { detail: string; title: string }> = {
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
            detail: size > 0 ? t`It is ${formatBytes(size)}, more than the files view opens.` : t`It is more than the files view opens.`,
            title: t`This file is too large`,
        },
        unreadable: {
            detail: t`It is a link, a device or a file the computer could not read.`,
            title: t`This file is not shown`,
        },
    };

    return <FilesCard className={className} {...words[reason]} />;
};
