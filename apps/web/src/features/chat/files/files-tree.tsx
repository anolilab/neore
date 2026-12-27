import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { Icon } from "@phosphor-icons/react";
import { CaretRightIcon, FileIcon, FolderIcon, FolderOpenIcon, LinkSimpleIcon } from "@phosphor-icons/react";
import type { FC, KeyboardEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { FilesClient } from "./files-client";
import { attempt } from "./files-client";
import type { FilesBlock, FolderEntry } from "./files-model";
import { joinRel } from "./files-model";

/** One folder's listing as the tree holds it: what has been read so far, and whether more is coming or could not be read. */
interface Directory {
    entries: FolderEntry[];
    failed: boolean;
    loading: boolean;
    /** The cursor of the next page, when the folder has more than one listing holds. */
    next?: string;
}

type Row =
    | { depth: number; entry: FolderEntry; kind: "entry"; parent: string; rel: string }
    | { depth: number; key: string; kind: "more"; parent: string }
    | { depth: number; key: string; kind: "note"; note: "empty" | "failed" | "loading" };

/** Folders first, then by name in the reader's order: the order a person scans a tree in, whatever order the computer listed them in. */
const sorted = (entries: ReadonlyArray<FolderEntry>): FolderEntry[] =>
    entries.toSorted((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));

/** The rows on screen, in order: each open folder followed by what it holds. */
const visibleRows = (directories: Readonly<Record<string, Directory>>, expanded: ReadonlySet<string>, directory = "", depth = 0): Row[] => {
    const listing = directories[directory];

    if (listing === undefined || (listing.loading && listing.entries.length === 0)) {
        return [{ depth, key: `note:${directory}:loading`, kind: "note", note: "loading" }];
    }

    const rows: Row[] = [];

    for (const entry of sorted(listing.entries)) {
        const rel = joinRel(directory, entry.name);

        rows.push({ depth, entry, kind: "entry", parent: directory, rel });

        if (entry.kind === "dir" && expanded.has(rel)) {
            rows.push(...visibleRows(directories, expanded, rel, depth + 1));
        }
    }

    if (listing.failed) {
        rows.push({ depth, key: `note:${directory}:failed`, kind: "note", note: "failed" });
    } else if (listing.entries.length === 0) {
        rows.push({ depth, key: `note:${directory}:empty`, kind: "note", note: "empty" });
    }

    if (listing.next !== undefined) {
        rows.push({ depth, key: `more:${directory}`, kind: "more", parent: directory });
    }

    return rows;
};

const iconOf = (kind: FolderEntry["kind"], isOpen: boolean): Icon => {
    if (kind === "dir") {
        return isOpen ? FolderOpenIcon : FolderIcon;
    }

    return kind === "link" ? LinkSimpleIcon : FileIcon;
};

const rowKey = (row: Row): string => (row.kind === "entry" ? row.rel : row.key);

interface FilesTreeProps {
    client: FilesClient;
    /** Raised when the folder may have changed: every open folder is read again, one after the other. */
    epoch: number;
    /** Called with the state a request ended in, and with `undefined` when one was answered. */
    onBlock: (block: FilesBlock | undefined) => void;
    onOpen: (rel: string, opener: HTMLElement) => void;
    /** The file shown in the panel now, marked as selected. */
    openRel: string | undefined;
}

/** How long typed letters keep adding up to one name to jump to. */
const TYPE_AHEAD_MS = 600;

const FilesTree: FC<FilesTreeProps> = ({ client, epoch, onBlock, onOpen, openRel }) => {
    const { t } = useLingui();
    const [directories, setDirectories] = useState<Readonly<Record<string, Directory>>>({});
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const [focused, setFocused] = useState<string | undefined>(undefined);
    const expandedReference = useRef(expanded);
    const rowReferences = useRef(new Map<string, HTMLElement>());
    const typed = useRef({ at: 0, text: "" });

    useEffect(() => {
        expandedReference.current = expanded;
    }, [expanded]);

    const load = useCallback(
        async (directory: string, after?: string) => {
            setDirectories((previous) => {
                return {
                    ...previous,
                    [directory]: { entries: previous[directory]?.entries ?? [], failed: false, loading: true, next: previous[directory]?.next },
                };
            });

            const result = await attempt(async () => await client.list(directory, after));

            if (result.block !== undefined) {
                onBlock(result.block);
                setDirectories((previous) => {
                    return {
                        ...previous,
                        [directory]: { entries: previous[directory]?.entries ?? [], failed: true, loading: false, next: previous[directory]?.next },
                    };
                });

                return;
            }

            // A folder that answered is no longer waiting on a rate limit.
            onBlock(undefined);

            const { page } = result.value;

            setDirectories((previous) => {
                return {
                    ...previous,
                    [directory]:
                        page === undefined
                            ? { entries: [], failed: true, loading: false }
                            : {
                                  entries: after === undefined ? page.entries : [...(previous[directory]?.entries ?? []), ...page.entries],
                                  failed: false,
                                  loading: false,
                                  ...(page.next !== undefined && { next: page.next }),
                              },
                };
            });
        },
        [client, onBlock],
    );

    // The top on the first look, and the top and every open folder again each time the folder may have changed.
    useEffect(() => {
        let cancelled = false;

        const run = async () => {
            for (const directory of ["", ...expandedReference.current]) {
                if (cancelled) {
                    return;
                }

                await load(directory);
            }
        };

        void run();

        return () => {
            cancelled = true;
        };
    }, [epoch, load]);

    const rows = visibleRows(directories, expanded);
    const stop = rows.find((row) => rowKey(row) === focused) ?? rows[0];

    const focusRow = (row: Row | undefined) => {
        if (row === undefined) {
            return;
        }

        setFocused(rowKey(row));
        rowReferences.current.get(rowKey(row))?.focus();
    };

    const toggle = (rel: string, open: boolean) => {
        setExpanded((previous) => {
            const next = new Set(previous);

            if (open) {
                next.add(rel);
            } else {
                next.delete(rel);
            }

            return next;
        });

        if (open && directories[rel] === undefined) {
            void load(rel);
        }
    };

    const activate = (row: Row, element: HTMLElement) => {
        if (row.kind === "more") {
            if (directories[row.parent]?.loading !== true) {
                void load(row.parent, directories[row.parent]?.next);
            }
        } else if (row.kind === "entry" && row.entry.kind === "dir") {
            toggle(row.rel, !expanded.has(row.rel));
        } else if (row.kind === "entry" && row.entry.kind === "file" && !row.entry.hidden) {
            onOpen(row.rel, element);
        }
    };

    const typeAhead = (key: string, from: number, now: number) => {
        const text = now - typed.current.at > TYPE_AHEAD_MS ? key : typed.current.text + key;

        typed.current = { at: now, text };

        const names = rows.map((row) => (row.kind === "entry" ? row.entry.name.toLowerCase() : undefined));
        // One letter repeated steps on to the next name with that letter; a longer word looks from the row it is on.
        const start = text.length === 1 ? from + 1 : from;
        const index = [...names.slice(start), ...names.slice(0, start)].findIndex((name) => name?.startsWith(text.toLowerCase()));

        if (index !== -1) {
            focusRow(rows[(start + index) % rows.length]);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLElement>, row: Row, index: number) => {
        const open = row.kind === "entry" && row.entry.kind === "dir" && expanded.has(row.rel);
        const isDirectory = row.kind === "entry" && row.entry.kind === "dir";

        switch (event.key) {
            case " ":
            case "Enter": {
                activate(row, event.currentTarget);

                break;
            }
            case "ArrowDown": {
                focusRow(rows[Math.min(index + 1, rows.length - 1)]);

                break;
            }
            case "ArrowLeft": {
                if (isDirectory && open && row.kind === "entry") {
                    toggle(row.rel, false);
                } else {
                    // The folder this row is in.
                    focusRow(rows.find((candidate) => candidate.kind === "entry" && candidate.rel === (row.kind === "note" ? undefined : row.parent)));
                }

                break;
            }
            case "ArrowRight": {
                if (isDirectory && row.kind === "entry") {
                    if (open) {
                        focusRow(rows[index + 1]);
                    } else {
                        toggle(row.rel, true);
                    }
                }

                break;
            }
            case "ArrowUp": {
                focusRow(rows[Math.max(index - 1, 0)]);

                break;
            }
            case "End": {
                focusRow(rows.at(-1));

                break;
            }
            case "Home": {
                focusRow(rows[0]);

                break;
            }
            default: {
                if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                    typeAhead(event.key, index, event.timeStamp);

                    break;
                }

                return;
            }
        }

        event.preventDefault();
    };

    return (
        <div aria-busy={directories[""]?.loading === true} aria-label={t`Files`} role="tree">
            {rows.map((row, index) => {
                const key = rowKey(row);
                const isEntry = row.kind === "entry";
                const isDirectory = isEntry && row.entry.kind === "dir";
                const isOpen = isEntry && isDirectory && expanded.has(row.rel);
                // A name on the list of credential files, a link or a device: listed, never opened.
                const isDisabled = row.kind === "note" || (isEntry && (row.entry.hidden || (row.entry.kind !== "dir" && row.entry.kind !== "file")));
                const Icon = isEntry ? iconOf(row.entry.kind, isOpen) : undefined;

                return (
                    <div
                        aria-disabled={isDisabled || undefined}
                        aria-expanded={isDirectory ? isOpen : undefined}
                        aria-level={row.depth + 1}
                        aria-selected={isEntry && row.rel === openRel}
                        className={cn(
                            "hover:bg-accent focus-visible:ring-ring flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md py-1 pr-2 text-xs outline-none focus-visible:ring-2 pointer-coarse:min-h-11",
                            isDisabled && "text-muted-foreground cursor-default",
                            isEntry && row.rel === openRel && "bg-accent",
                        )}
                        key={key}
                        onClick={(event) => {
                            setFocused(key);
                            activate(row, event.currentTarget);
                        }}
                        onFocus={() => setFocused(key)}
                        onKeyDown={(event) => onKeyDown(event, row, index)}
                        ref={(node) => {
                            if (node === null) {
                                rowReferences.current.delete(key);
                            } else {
                                rowReferences.current.set(key, node);
                            }
                        }}
                        role="treeitem"
                        style={{ paddingInlineStart: `${row.depth * 12 + 8}px` }}
                        tabIndex={stop !== undefined && rowKey(stop) === key ? 0 : -1}
                    >
                        {isDirectory ? (
                            <CaretRightIcon
                                aria-hidden="true"
                                className={cn("size-3 shrink-0 transition-transform motion-reduce:transition-none", isOpen && "rotate-90")}
                            />
                        ) : (
                            <span aria-hidden="true" className="size-3 shrink-0" />
                        )}
                        {Icon !== undefined && <Icon aria-hidden="true" className="size-3.5 shrink-0" />}
                        {isEntry && (
                            <>
                                <span className="min-w-0 flex-1 truncate">{row.entry.name}</span>
                                {row.entry.hidden && <span className="sr-only">{t`Kept private, not opened`}</span>}
                                {!row.entry.hidden && row.entry.kind === "link" && <span className="sr-only">{t`Link, not opened`}</span>}
                            </>
                        )}
                        {row.kind === "more" && <span className="text-primary-text">{t`Show more`}</span>}
                        {row.kind === "note" && row.note === "loading" && <span>{t`Loading…`}</span>}
                        {row.kind === "note" && row.note === "failed" && <span>{t`This folder could not be read`}</span>}
                        {row.kind === "note" && row.note === "empty" && <span>{t`Empty folder`}</span>}
                    </div>
                );
            })}
        </div>
    );
};

export default FilesTree;
