"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ButtonGroup } from "@neore/ui/components/button-group";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@neore/ui/components/dropdown-menu";
import { ArrowsInLineVerticalIcon, ArrowUDownLeftIcon, MagnifyingGlassIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import type { RefObject } from "react";

import { useDiffViewStore } from "../lib/diff-view-store";

/** How the diffs below are shown: one group with the choices made often, and a menu with all of them by name. */
const DiffToolbar = ({
    canHideViewed,
    isSearching,
    isSideBySide,
    onCollapseAll,
    onSearch,
    searchButton,
}: {
    canHideViewed: boolean;
    isSearching: boolean;
    /** The diffs are side by side now, where long lines always wrap. */
    isSideBySide: boolean;
    onCollapseAll: () => void;
    /** Opens the search in the diffs, or closes it; `undefined` where there are none. */
    onSearch: (() => void) | undefined;
    searchButton: RefObject<HTMLButtonElement | null>;
}) => {
    const { t } = useLingui();
    const { groupByKind, hideViewed, hideWhitespace, setGroupByKind, setHideViewed, setHideWhitespace, setSideBySide, setWrapLines, sideBySide, wrapLines } =
        useDiffViewStore();

    return (
        <ButtonGroup aria-label={t`Diff view`}>
            {onSearch !== undefined && (
                <Button
                    aria-expanded={isSearching}
                    aria-label={t`Search in the diffs`}
                    className="aria-expanded:bg-muted"
                    onClick={onSearch}
                    ref={searchButton}
                    size="icon"
                    title={t`Search in the diffs`}
                    variant="outline"
                >
                    <MagnifyingGlassIcon aria-hidden />
                </Button>
            )}
            <Button
                aria-label={t`Wrap long lines`}
                aria-pressed={wrapLines || isSideBySide}
                className="aria-pressed:bg-muted"
                disabled={isSideBySide}
                onClick={() => setWrapLines(!wrapLines)}
                size="icon"
                title={t`Wrap long lines`}
                variant="outline"
            >
                <ArrowUDownLeftIcon aria-hidden />
            </Button>
            <Button aria-label={t`Collapse all files`} onClick={onCollapseAll} size="icon" title={t`Collapse all files`} variant="outline">
                <ArrowsInLineVerticalIcon aria-hidden />
            </Button>
            <DropdownMenu>
                <DropdownMenuTrigger render={<Button aria-label={t`View options`} size="icon" title={t`View options`} variant="outline" />}>
                    <SlidersHorizontalIcon aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuCheckboxItem checked={sideBySide} onCheckedChange={setSideBySide}>
                        {t`Side by side, where there is room`}
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem checked={wrapLines || isSideBySide} disabled={isSideBySide} onCheckedChange={setWrapLines}>
                        {t`Wrap long lines`}
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem checked={hideWhitespace} onCheckedChange={setHideWhitespace}>
                        {t`Hide whitespace changes`}
                    </DropdownMenuCheckboxItem>
                    <DropdownMenuCheckboxItem checked={groupByKind} onCheckedChange={setGroupByKind}>
                        {t`Group files by kind`}
                    </DropdownMenuCheckboxItem>
                    {canHideViewed && (
                        <DropdownMenuCheckboxItem checked={hideViewed} onCheckedChange={setHideViewed}>
                            {t`Hide viewed files`}
                        </DropdownMenuCheckboxItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={onCollapseAll}>{t`Collapse all files`}</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
        </ButtonGroup>
    );
};

export default DiffToolbar;
