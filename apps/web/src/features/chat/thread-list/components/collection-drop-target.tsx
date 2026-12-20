import { useDroppable } from "@dnd-kit/core";
import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

import { collectionDropId } from "../utilities";

/** A collection's section as a drop target: a chat dropped on it is filed there, and its project and order stay as they are. */
const CollectionDropTarget: FC<{ children: ReactNode; collectionId: string }> = ({ children, collectionId }) => {
    const { isOver, setNodeRef } = useDroppable({ data: { collectionId, type: "collection" }, id: collectionDropId(collectionId) });

    return (
        <div className={cn("rounded-md transition-colors", isOver && "bg-accent/30 ring-accent ring-2")} ref={setNodeRef}>
            {children}
        </div>
    );
};

export default CollectionDropTarget;
