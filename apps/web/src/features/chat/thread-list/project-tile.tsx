import cn from "@neore/ui/utils/cn";
import { FolderIcon } from "@phosphor-icons/react";

import ProjectIcon from "./project-icon";

/** A project's icon, in the project's colour, on a small tile. */
const ProjectTile = ({ className, color, icon }: { className?: string; color?: string; icon?: string }) => (
    <span aria-hidden="true" className={cn("bg-surface-well flex size-[18px] shrink-0 items-center justify-center rounded-[5px]", className)}>
        {icon ? <ProjectIcon color={color || "#6b7280"} name={icon} /> : <FolderIcon className="size-3" />}
    </span>
);

export default ProjectTile;
