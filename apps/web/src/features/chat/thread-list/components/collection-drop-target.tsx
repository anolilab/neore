import { useDroppable } from "@dnd-kit/core";
import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

import { THREAD_TAG_TINT_CLASSES } from "@/features/chat/tags/thread-tag-colors";
import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";

import { collectionDropId } from "../utilities";

/** A collection's section as a drop target: a chat dropped on it is filed there, and its project and order stay as they are. */
const CollectionDropTarget: FC<{ children: ReactNode; collectionId: string; tint?: ThreadTagColor }> = ({ children, collectionId, tint }) => {
    const { isOver, setNodeRef } = useDroppable({ data: { collectionId, type: "collection" }, id: collectionDropId(collectionId) });

    return (
        <div
            className={cn("rounded-md transition-colors", tint && THREAD_TAG_TINT_CLASSES[tint], isOver && "bg-accent/30 ring-accent ring-2")}
            ref={setNodeRef}
        >
            {children}
        </div>
    );
};

export default CollectionDropTarget;
