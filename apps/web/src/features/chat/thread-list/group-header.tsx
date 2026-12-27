import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import {
    CaretDownIcon,
    CaretRightIcon,
    CircleNotchIcon,
    DotsSixVerticalIcon,
    DotsThreeVerticalIcon,
    FolderIcon,
    HammerIcon,
    PushPinIcon,
    WarningCircleIcon,
    WarningIcon,
} from "@phosphor-icons/react";
import type { FC } from "react";

import CollectionHeaderMenu from "@/features/chat/collections/collection-header-menu";
import CollectionIcon from "@/features/chat/collections/collection-icon";

import ProjectIcon from "./project-icon";
import type { ThreadGroup } from "./types";
import { getGroupType, isGroupFullySelected } from "./utilities";

interface GroupHeaderProperties {
    dragListeners?: any;
    group: ThreadGroup;
    groupThreadIds: string[];
    isCollapsed: boolean;
    isReordering?: boolean;
    isSelectionMode: boolean;
    onDeleteProject?: (projectId: string) => void;
    onEditProject?: (projectId: string) => void;
    onPinProject?: (projectId: string, isPinned: boolean) => void;
    onToggleCollapse: () => void;
    onToggleSelection: (e: React.MouseEvent) => void;
    projectPinnedAt?: number | null;
    selectedThreadIds: Set<string>;
}

const GroupHeader: FC<GroupHeaderProperties> = ({
    dragListeners,
    group,
    groupThreadIds,
    isCollapsed,
    isReordering,
    isSelectionMode,
    onDeleteProject,
    onEditProject,
    onPinProject,
    onToggleCollapse,
    onToggleSelection,
    projectPinnedAt,
    selectedThreadIds,
}) => {
    const { t } = useLingui();
    const groupType = getGroupType(group);
    const isAllSelected = isGroupFullySelected(groupThreadIds, selectedThreadIds);
    const isProjectGroup = groupType === "project" && group.projectId;
    const isPinned = !!projectPinnedAt;

    const needsAttention = groupType === "needsYou";
    const { collection } = group;

    // A collection's most urgent state, shown collapsed or not: a person reads it without opening the section.
    const renderStatusMark = (waiting: number) => {
        switch (collection?.status) {
            case "failed": {
                return (
                    <span className="text-destructive shrink-0">
                        <WarningIcon aria-hidden className="size-3.5" />
                        <span className="sr-only">{t`Failed`}</span>
                    </span>
                );
            }
            case "needsYou": {
                return (
                    <span className="text-attention flex shrink-0 items-center gap-1 tabular-nums">
                        <WarningCircleIcon aria-hidden className="size-3.5" />
                        <span aria-hidden="true">{waiting}</span>
                        <span className="sr-only">{t`Needs you, ${waiting} waiting`}</span>
                    </span>
                );
            }
            case "unread": {
                return (
                    <span className="shrink-0">
                        <span aria-hidden="true" className="bg-primary block size-2 rounded-full" />
                        <span className="sr-only">{t`Unread`}</span>
                    </span>
                );
            }
            case "working": {
                return (
                    <span className="shrink-0">
                        <HammerIcon aria-hidden className="size-3.5" />
                        <span className="sr-only">{t`Working`}</span>
                    </span>
                );
            }
            default: {
                return null;
            }
        }
    };

    const statusMark = renderStatusMark(collection?.waiting ?? 0);

    const renderLeading = () => {
        if (collection) {
            return <CollectionIcon color={collection.color} icon={collection.icon} />;
        }

        if (group.projectId) {
            // An 18 px tile holds the project's icon, in the project's colour.
            return (
                <span aria-hidden="true" className="bg-surface-well flex size-[18px] shrink-0 items-center justify-center rounded-[5px]">
                    {group.projectIcon ? <ProjectIcon color={group.projectColor || "#6b7280"} name={group.projectIcon} /> : <FolderIcon className="size-3" />}
                </span>
            );
        }

        // A derived or dated section is its name alone: its rows show the state.
        return null;
    };

    return (
        <div
            // The label starts where the row titles below it do.
            className="group/action-item text-muted-foreground hover:text-foreground flex items-center gap-2 px-3 pt-4 pb-1 text-xs font-medium"
        >
            {isSelectionMode && (
                <Checkbox
                    aria-label={t`Select all in ${group.title}`}
                    checked={isAllSelected}
                    className="border-foreground/40 data-checked:border-foreground data-checked:bg-foreground"
                    onClick={onToggleSelection}
                />
            )}
            {/* Drag handle for project groups - always visible for easier dragging */}
            {isProjectGroup && dragListeners && !isSelectionMode && !isReordering && (
                <div
                    className="drag-handle flex items-center"
                    {...dragListeners}
                    onClick={(e) => {
                        // Prevent click from bubbling to parent (collapse toggle)
                        e.stopPropagation();
                    }}
                    // Pointer-only affordance: it is not focusable, so it carries no
                    // keyboard path and should not appear in the accessibility tree.
                    role="presentation"
                    style={{ cursor: "grab", touchAction: "none" }}
                >
                    <DotsSixVerticalIcon className="text-muted-foreground h-3 w-3 cursor-grab active:cursor-grabbing" />
                </div>
            )}
            {/* Loading indicator for reordering */}
            {isReordering && <CircleNotchIcon className="text-muted-foreground h-3 w-3 animate-spin" />}
            <button
                aria-expanded={!isCollapsed}
                className="focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm text-left focus-visible:ring-2 focus-visible:outline-none"
                onClick={onToggleCollapse}
                type="button"
            >
                {renderLeading()}
                <span className="truncate">{group.title}</span>
                {isPinned && isProjectGroup && (
                    <TooltipProvider>
                        <Tooltip>
                            <TooltipTrigger render={<PushPinIcon className="size-3 shrink-0" weight="fill" />} />
                            <TooltipContent>{t`Pinned project`}</TooltipContent>
                        </Tooltip>
                    </TooltipProvider>
                )}
                {collection?.pinnedAt !== undefined && <PushPinIcon aria-hidden className="size-3 shrink-0" weight="fill" />}
                {statusMark !== null && (
                    <>
                        {/* The hidden comma and the space keep the spoken name "Release, Needs you, 1 waiting, 3". On screen the mark sits at
                            the row's end, so its number is never read together with the chat count. */}
                        <span className="sr-only">,</span> <span className="order-last ml-auto flex shrink-0">{statusMark}</span>
                    </>
                )}
                {!group.isEmptiedBySections && (
                    <>
                        {/* The hidden comma and the space (a flex row draws no gap for it) keep the name "Pinned, 1", not "Pinned1". */}
                        <span className="sr-only">,</span>{" "}
                        <span className={cn("tabular-nums", needsAttention && "text-attention")}>{group.threads.length}</span>
                    </>
                )}
                {collection && group.threads.length === 0 && collection.archivedCount > 0 && (
                    <span className="shrink-0">
                        <span aria-hidden="true">·</span> {t`all archived`}
                    </span>
                )}
                {isCollapsed ? <CaretRightIcon aria-hidden className="size-3 shrink-0" /> : <CaretDownIcon aria-hidden className="size-3 shrink-0" />}
            </button>
            {collection && (
                <CollectionHeaderMenu
                    collection={collection}
                    hasSnoozed={group.threads.some((thread) => thread.snoozedUntil !== undefined)}
                    shown={group.threads.length}
                    title={group.title}
                />
            )}
            {isProjectGroup && group.projectId && (
                <div className="ml-auto">
                    <DropdownMenu>
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger
                                    render={
                                        <DropdownMenuTrigger
                                            render={
                                                <Button
                                                    aria-label={t`Actions for project ${group.title}`}
                                                    className="text-muted-foreground hover:text-foreground h-6 w-6 shrink-0 p-0"
                                                    variant="ghost"
                                                >
                                                    <DotsThreeVerticalIcon aria-hidden="true" className="size-3" />
                                                </Button>
                                            }
                                        />
                                    }
                                />
                                <TooltipContent>{t`Project actions`}</TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                        <DropdownMenuContent align="end">
                            {onPinProject && (
                                <DropdownMenuItem onClick={() => group.projectId && onPinProject(group.projectId, isPinned)}>
                                    {isPinned ? t`Unpin` : t`Pin`}
                                </DropdownMenuItem>
                            )}
                            {onEditProject && <DropdownMenuItem onClick={() => group.projectId && onEditProject(group.projectId)}>{t`Edit`}</DropdownMenuItem>}
                            {onDeleteProject && (
                                <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem className="text-destructive" onClick={() => group.projectId && onDeleteProject(group.projectId)}>
                                        {t`Delete`}
                                    </DropdownMenuItem>
                                </>
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            )}
        </div>
    );
};

export default GroupHeader;
