import cn from "@neore/ui/utils/cn";
import { FolderLockIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import type { FilesBlock, ViewReason } from "./files-model";
import type { FilesWords } from "./use-files-words";
import { useFileRefusedWords, useFilesBlockWords } from "./use-files-words";

interface NoticeProps extends FilesWords {
    className?: string;
}

/** A card that says why there is nothing to show. Plain text: no live region, so an assistive reader is not told on every redraw. */
export const FilesCard: FC<NoticeProps> = ({ className, detail, title }) => (
    <div
        className={cn("surface-well text-muted-foreground flex flex-col items-start gap-1 rounded-[10px] p-3 text-xs/relaxed", className)}
        data-slot="files-card"
    >
        <FolderLockIcon aria-hidden="true" className="size-4 shrink-0" />
        <p className="text-foreground text-sm font-medium">{title}</p>
        <p>{detail}</p>
    </div>
);

/** The state of the whole tab: why the folder cannot be listed. */
export const FilesBlockedCard: FC<{ block: FilesBlock; className?: string }> = ({ block, className }) => {
    const words = useFilesBlockWords();

    return <FilesCard className={className} {...words[block]} />;
};

/** The state of one file that was asked for and not shown. `size` is what the computer reported. */
export const FileRefusedCard: FC<{ className?: string; reason: ViewReason; size: number }> = ({ className, reason, size }) => {
    const words = useFileRefusedWords(size);

    return <FilesCard className={className} {...words[reason]} />;
};
