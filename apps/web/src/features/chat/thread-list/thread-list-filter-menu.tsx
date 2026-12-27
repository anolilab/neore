import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { FunnelSimpleIcon, KeyboardIcon, ListChecksIcon, SlidersHorizontalIcon, TagIcon, UsersIcon, XIcon } from "@phosphor-icons/react";
import type { FC, RefObject } from "react";
import { useShallow } from "zustand/react/shallow";

import { useSharedView } from "@/features/chat/shared/use-shared-threads";
import { THREAD_CATEGORY_LABELS } from "@/features/chat/tags/thread-categories";
import { THREAD_TAG_DOT_CLASSES } from "@/features/chat/tags/thread-tag-colors";
import { pruneSelectedTagIds, toggleSelectedTagId } from "@/features/chat/tags/thread-tag-logic";
import { useThreadTags } from "@/features/chat/tags/use-thread-tags";

import RunnerFilterItems from "./runner-filter-items";
import { useThreadListUIStore } from "./stores/thread-list-ui-store";

const ALL_CATEGORIES = "all";
const CATEGORY_IDS = Object.keys(THREAD_CATEGORY_LABELS);

interface ThreadListFilterMenuProperties {
    /** Classes for the menu's button: its size, where it sits. */
    buttonClassName?: string;
    /** The menu's button, so the caller can send focus back to it when a dialog the menu opened closes. */
    buttonReference?: RefObject<HTMLButtonElement | null>;
    /** Opens the "New group chat" dialog. The dialog lives outside this menu, which unmounts its content on close. */
    onNewGroupChat: () => void;
    /** Which side of the button the menu opens on. */
    side?: "bottom" | "top";
}

/** The dock's filter menu: the category, computer and tag filters, and the list-wide actions. What to search in is the top bar's switch. */
const ThreadListFilterMenu: FC<ThreadListFilterMenuProperties> = ({ buttonClassName, buttonReference, onNewGroupChat, side = "top" }) => {
    const { i18n, t } = useLingui();
    const tags = useThreadTags() ?? [];
    // The Shared view is not the thread tree: nothing in it can be selected for a bulk action.
    const { isShared: isSharedView } = useSharedView();
    const {
        enterSelectionMode,
        selectedCategory,
        selectedRunner,
        selectedTagIds: rawSelectedTagIds,
        setSelectedCategory,
        setSelectedRunner,
        setSelectedTagIds,
        setShowManageTagsDialog,
        toggleShowKeyboardHelp,
    } = useThreadListUIStore(
        useShallow((state) => {
            return {
                enterSelectionMode: state.enterSelectionMode,
                selectedCategory: state.selectedCategory,
                selectedRunner: state.selectedRunner,
                selectedTagIds: state.selectedTagIds,
                setSelectedCategory: state.setSelectedCategory,
                setSelectedRunner: state.setSelectedRunner,
                setSelectedTagIds: state.setSelectedTagIds,
                setShowManageTagsDialog: state.setShowManageTagsDialog,
                toggleShowKeyboardHelp: state.toggleShowKeyboardHelp,
            };
        }),
    );
    const activeTagIds = pruneSelectedTagIds(rawSelectedTagIds, tags);
    // The Shared view has no category, computer or tag filters to show or clear; Mine's choices are kept for when the person returns.
    const isFiltered = !isSharedView && (selectedCategory !== undefined || selectedRunner !== undefined || activeTagIds.length > 0);

    return (
        <DropdownMenu>
            <Tooltip>
                <TooltipTrigger
                    render={
                        <DropdownMenuTrigger
                            render={
                                <Button
                                    aria-label={t`Search filters`}
                                    className={cn("text-muted-foreground hover:text-foreground relative size-[30px] p-0", buttonClassName)}
                                    data-filtered={isFiltered ? "" : undefined}
                                    ref={buttonReference}
                                    size="sm"
                                    variant="ghost"
                                >
                                    <FunnelSimpleIcon aria-hidden="true" className="size-4" />
                                    {isFiltered && <span aria-hidden="true" className="bg-primary absolute top-1 right-1 size-1.5 rounded-full" />}
                                </Button>
                            }
                        />
                    }
                />
                <TooltipContent>{t`Search filters`}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-64" side={side} sideOffset={8}>
                {/* The Mine list's filters: the Shared view has nothing they would act on. */}
                {!isSharedView && (
                    <>
                        <DropdownMenuSub>
                            <DropdownMenuSubTrigger>{t`Category`}</DropdownMenuSubTrigger>
                            <DropdownMenuSubContent className="w-48">
                                <DropdownMenuRadioGroup
                                    onValueChange={(value) => {
                                        setSelectedCategory(value === ALL_CATEGORIES ? undefined : value);
                                    }}
                                    value={selectedCategory ?? ALL_CATEGORIES}
                                >
                                    <DropdownMenuRadioItem value={ALL_CATEGORIES}>{t`All`}</DropdownMenuRadioItem>
                                    {CATEGORY_IDS.map((id) => {
                                        const label = THREAD_CATEGORY_LABELS[id];

                                        return (
                                            <DropdownMenuRadioItem key={id} value={id}>
                                                {label ? i18n._(label) : id}
                                            </DropdownMenuRadioItem>
                                        );
                                    })}
                                </DropdownMenuRadioGroup>
                            </DropdownMenuSubContent>
                        </DropdownMenuSub>
                        <DropdownMenuSub>
                            <DropdownMenuSubTrigger>{t`Runs on`}</DropdownMenuSubTrigger>
                            <DropdownMenuSubContent className="w-52">
                                <RunnerFilterItems onSelect={setSelectedRunner} selected={selectedRunner} />
                            </DropdownMenuSubContent>
                        </DropdownMenuSub>
                        <DropdownMenuSub>
                            {/* Named by its visible text (WCAG 2.5.3); the count of chosen tags follows it. */}
                            <DropdownMenuSubTrigger>
                                <TagIcon aria-hidden="true" />
                                {t`Tags`}
                                {activeTagIds.length > 0 && <span className="text-muted-foreground ms-auto tabular-nums">{activeTagIds.length}</span>}
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent className="w-52">
                                {tags.length === 0 ? (
                                    <DropdownMenuGroup>
                                        <DropdownMenuLabel className="font-normal">{t`No tags yet`}</DropdownMenuLabel>
                                    </DropdownMenuGroup>
                                ) : (
                                    tags.map((tag) => (
                                        <DropdownMenuCheckboxItem
                                            checked={activeTagIds.includes(tag._id)}
                                            key={tag._id}
                                            onClick={() => {
                                                setSelectedTagIds(toggleSelectedTagId(activeTagIds, tag._id));
                                            }}
                                        >
                                            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", THREAD_TAG_DOT_CLASSES[tag.color])} />
                                            <span className="truncate">{tag.name}</span>
                                        </DropdownMenuCheckboxItem>
                                    ))
                                )}
                                <DropdownMenuSeparator />
                                {activeTagIds.length > 0 && (
                                    <DropdownMenuItem
                                        onClick={() => {
                                            setSelectedTagIds([]);
                                        }}
                                    >
                                        <XIcon aria-hidden="true" />
                                        {t`Clear tag filter`}
                                    </DropdownMenuItem>
                                )}
                                <DropdownMenuItem
                                    onClick={() => {
                                        setShowManageTagsDialog(true);
                                    }}
                                >
                                    <SlidersHorizontalIcon aria-hidden="true" />
                                    {t`Manage tags…`}
                                </DropdownMenuItem>
                            </DropdownMenuSubContent>
                        </DropdownMenuSub>
                    </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onNewGroupChat}>
                    <UsersIcon aria-hidden="true" />
                    {t`New group chat`}
                </DropdownMenuItem>
                {!isSharedView && (
                    <DropdownMenuItem onClick={enterSelectionMode}>
                        <ListChecksIcon aria-hidden="true" />
                        {t`Select multiple chats`}
                    </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={toggleShowKeyboardHelp}>
                    <KeyboardIcon aria-hidden="true" />
                    {t`Keyboard shortcuts`}
                    <DropdownMenuShortcut>?</DropdownMenuShortcut>
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default ThreadListFilterMenu;
