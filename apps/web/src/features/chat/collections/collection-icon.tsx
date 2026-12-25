import LucideIconByName from "@neore/ui/components/lucide-icon-by-name";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import { THREAD_TAG_DOT_CLASSES, THREAD_TAG_ICON_CLASSES } from "@/features/chat/tags/thread-tag-colors";
import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";

/** A collection's mark: its icon in its colour, or the colour dot. The dot also stands in while the icons load, and for a name lucide no longer has. */
const CollectionIcon: FC<{ color: ThreadTagColor; icon?: string }> = ({ color, icon }) => {
    const dot = <span className={cn("size-2.5 shrink-0 rounded-full", THREAD_TAG_DOT_CLASSES[color])} />;

    return (
        <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
            {icon === undefined ? (
                dot
            ) : (
                <LucideIconByName className={cn("size-3.5", THREAD_TAG_ICON_CLASSES[color])} fallback={dot} name={icon} notFound={dot} />
            )}
        </span>
    );
};

export default CollectionIcon;
