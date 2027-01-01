import { useLingui } from "@lingui/react/macro";
import type { DiffFile, PatchFile, SearchedFile } from "@neore/client-runtime";
import { classifyPatch, isGitLine, parsePatchFiles, splitPatchFiles } from "@neore/client-runtime";
import type { DialogProps } from "@neore/ui/components/dialog";
import type { FC } from "react";
import { useMemo, useRef, useState } from "react";

import DiffSearch from "@/components/diff/diff-search";
import { revealHidden } from "@/lib/reveal-hidden";

import DiffViewToggles from "./diff-view-toggles";

/** The line a search went to. Each visit is an object of its own, so that going to the same line again opens its reply again. */
export interface FoundLine {
    /** The line's position in its file. */
    at: number | null;
    /** The file, as `diffFileKey` names it. */
    key: string;
}

/** Names a file of a patch by its place, since a patch can hold the same path twice. `diffKey` names the patch among those searched. */
export const diffFileKey = (diffKey: string, index: number): string => `${diffKey}:${String(index)}`;

/** The line a search went to, when it is in this diff. */
export const foundInDiff = (found: FoundLine | undefined, diffKey: string): FoundLine | undefined => (found?.key.startsWith(`${diffKey}:`) ? found : undefined);

/** The files of a patch as they are drawn: for comments, or to be read only. A patch that names no file can only be read. */
const drawnFilesOf = (patch: string, isCommentable: boolean): ReadonlyArray<DiffFile | PatchFile> => {
    const commentable = isCommentable ? parsePatchFiles(patch) : [];

    return commentable.length > 0 ? commentable : splitPatchFiles(classifyPatch(patch));
};

interface SearchedDiff {
    diffKey: string;
    patch: string;
    /** Which reply it is, where the diffs of several are searched. */
    reply?: number;
}

/** The files of the diffs, each with its own part of the patch: a position in it is a position in the file's lines. */
export const searchedFilesOf = (
    diffs: ReadonlyArray<SearchedDiff>,
    isCommentable: boolean,
    unnamed: string,
): (SearchedFile & { path: string; reply?: number })[] =>
    diffs.flatMap(({ diffKey, patch, reply }) =>
        drawnFilesOf(patch, isCommentable).map(({ lines, path }, index) => {
            return {
                key: diffFileKey(diffKey, index),
                // An agent's patch can have an empty line where a blank one of the file belongs; left empty, it would not be counted.
                patch: lines.map(({ text }) => (text === "" ? " " : text)).join("\n"),
                path: path === undefined ? unnamed : revealHidden(path).text,
                reply,
            };
        }),
    );

/** The files a patch names without a line of them: an empty file that was made or deleted, and in git's own patches a binary or a renamed one. */
const countWithoutDiff = (patch: string): number =>
    parsePatchFiles(patch).filter(({ lines }) => lines.length === 0).length +
    splitPatchFiles(classifyPatch(patch)).filter(
        ({ lines }) => lines.some(({ text }) => isGitLine(text)) && lines.every(({ kind }) => kind !== "hunk" && kind !== "header"),
    ).length;

export interface DialogSearch {
    found: FoundLine | undefined;
    isSearching: boolean;
    setFound: (found: FoundLine) => void;
    setIsSearching: (isSearching: boolean) => void;
}

/** The search of a dialog of diffs, and the dialog's own `onOpenChange`: Escape closes the search first, wherever the focus is, and only then the dialog. */
export const useDialogSearch = (
    setOpen: (open: boolean) => void,
): { closeDialog: () => void; onOpenChange: DialogProps["onOpenChangeWithDetails"]; search: DialogSearch } => {
    const [isSearching, setIsSearching] = useState(false);
    const [found, setFound] = useState<FoundLine | undefined>();

    const change = (open: boolean): void => {
        setIsSearching(false);
        setFound(undefined);
        setOpen(open);
    };

    return {
        closeDialog: () => change(false),
        onOpenChange: (open, details) => {
            if (!open && isSearching && details.reason === "escape-key") {
                details.cancel();
                setIsSearching(false);

                return;
            }

            change(open);
        },
        search: { found, isSearching, setFound, setIsSearching },
    };
};

interface AgentDiffSearchProps {
    /** The element the diffs are drawn in. */
    container: HTMLElement | null;
    diffs: ReadonlyArray<SearchedDiff>;
    isCommentable: boolean;
    /** Replies of which no diff was kept. */
    missingReplies?: number;
    search: DialogSearch;
}

const OpenSearch: FC<AgentDiffSearchProps & { onClose: (hasFocus: boolean) => void }> = ({
    container,
    diffs,
    isCommentable,
    missingReplies = 0,
    onClose,
    search,
}) => {
    const { t } = useLingui();
    const unnamed = t`File without a name`;
    const files = useMemo(() => searchedFilesOf(diffs, isCommentable, unnamed), [diffs, isCommentable, unnamed]);
    const missing = useMemo(() => diffs.reduce((sum, { patch }) => sum + countWithoutDiff(patch), 0), [diffs]);

    return (
        <DiffSearch
            container={container}
            files={files}
            hint={diffs.length > 1 ? t`Searches the lines of the diffs, in closed replies too.` : t`Searches the lines of the diffs.`}
            limits={{ missing, replies: missingReplies }}
            onClose={onClose}
            onVisit={({ at, key }) => search.setFound({ at, key })}
        />
    );
};

/** What stands over an agent's diffs: how they are shown, and the search in them. The patches are taken apart only once a search is open. */
const AgentDiffSearch: FC<AgentDiffSearchProps> = (props) => {
    const { search } = props;
    const button = useRef<HTMLButtonElement>(null);

    return (
        <>
            <DiffViewToggles isSearching={search.isSearching} onSearch={() => search.setIsSearching(!search.isSearching)} searchButton={button} />
            {search.isSearching && (
                <OpenSearch
                    {...props}
                    onClose={(hasFocus) => {
                        search.setIsSearching(false);

                        if (!hasFocus) {
                            button.current?.focus();
                        }
                    }}
                />
            )}
        </>
    );
};

export default AgentDiffSearch;
