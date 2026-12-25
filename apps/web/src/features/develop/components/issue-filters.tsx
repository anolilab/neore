"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { IssueStateFilter } from "@neore/backend/source-control/issue-types";
import { isIssuePerson, ISSUE_LABEL_MAX_CHARS, ISSUE_ME, ISSUE_NOBODY, ISSUE_STATES, ISSUE_TEXT_MAX_CHARS } from "@neore/backend/source-control/issue-types";
import { Button } from "@neore/ui/components/button";
import {
    Combobox,
    ComboboxChip,
    ComboboxChips,
    ComboboxEmpty,
    ComboboxInput,
    ComboboxItem,
    ComboboxList,
    ComboboxPopup,
    ComboboxValue,
} from "@neore/ui/components/combobox";
import { Input } from "@neore/ui/components/input";
import cn from "@neore/ui/utils/cn";
import { BookMarked, ListFilter } from "lucide-react";
import type { KeyboardEvent } from "react";
import { useEffect, useId, useState } from "react";

import useDebouncedValue from "@/hooks/use-debounced-value";

import type { IssuesSearch } from "../lib/issues-search";
import { activeFilters } from "../lib/issues-search";
import { repoOf } from "../lib/search";
import { useIssueFilterOptions, useIssueRepositories } from "../lib/use-issues";
import FilterCombobox, { stopsEscape, withTyped } from "./filter-combobox";
import { LabelDot } from "./issue-parts";

/** A pause this long in typing sends the search: each one is a request the host counts. */
const TYPING_PAUSE_MS = 350;

const isCleared = (text: string): boolean => text.trim() === "";
const isLabel = (value: string): boolean => value.length <= ISSUE_LABEL_MAX_CHARS;

/** The search box. What is typed stays in the box while the address, and the request it makes, wait for a pause. */
const TextFilter = ({ onArrowDown, onChange, value }: { onArrowDown: () => void; onChange: (text: string) => void; value: string }) => {
    const { t } = useLingui();
    const [draft, setDraft] = useState(value);
    const [sent, setSent] = useState(value);
    const [seen, setSeen] = useState(value);
    const [isComposing, setIsComposing] = useState(false);
    const settled = useDebouncedValue(draft, TYPING_PAUSE_MS, isCleared);

    // The address changed by itself (Back, "Clear filters"), not through what was sent from here: the box follows it.
    if (value !== seen) {
        setSeen(value);

        if (value !== sent) {
            setSent(value);
            setDraft(value);
        }
    }

    useEffect(() => {
        const text = settled.trim();

        // Text an input method is still composing is not what the person means to search for yet.
        if (!isComposing && settled === draft && text !== sent) {
            setSent(text);
            onChange(text);
        }
    }, [draft, isComposing, onChange, sent, settled]);

    return (
        <Input
            aria-keyshortcuts="/"
            aria-label={t`Search issues`}
            className="min-w-48 flex-1"
            data-issue-search
            maxLength={ISSUE_TEXT_MAX_CHARS}
            onChange={(event) => setDraft(event.target.value)}
            onCompositionEnd={() => setIsComposing(false)}
            onCompositionStart={() => setIsComposing(true)}
            onKeyDown={(event: KeyboardEvent) => {
                if (event.key !== "ArrowDown" || event.nativeEvent.isComposing) {
                    return;
                }

                event.preventDefault();
                onArrowDown();
            }}
            placeholder={t`Search issues`}
            type="search"
            value={draft}
        />
    );
};

const LabelsFilter = ({
    colors,
    onChange,
    onOpen,
    options,
    value,
}: {
    colors: ReadonlyMap<string, string | null>;
    onChange: (labels: string[]) => void;
    onOpen: () => void;
    options: ReadonlyArray<string>;
    value: string[];
}) => {
    const { t } = useLingui();
    const [typed, setTyped] = useState("");
    const known = [...value.filter((name) => !options.includes(name)), ...options];

    return (
        <Combobox
            autoHighlight
            items={withTyped(known, typed, isLabel)}
            multiple
            onInputValueChange={(next: string, details) => {
                if (!stopsEscape(details)) {
                    setTyped(next);
                }
            }}
            onOpenChange={(open: boolean) => {
                if (open) {
                    onOpen();
                }
            }}
            onValueChange={(next: string[], details) => {
                if (!stopsEscape(details)) {
                    onChange(next);
                }
            }}
            value={value}
        >
            <ComboboxChips className="w-full sm:w-auto sm:min-w-44">
                <ComboboxValue>
                    {(labels: string[]) => (
                        <>
                            {labels.map((label) => (
                                <ComboboxChip aria-label={label} key={label}>
                                    {label}
                                </ComboboxChip>
                            ))}
                            <ComboboxInput aria-label={t`Labels`} placeholder={labels.length === 0 ? t`Labels` : undefined} />
                        </>
                    )}
                </ComboboxValue>
            </ComboboxChips>
            <ComboboxPopup aria-label={t`Labels`}>
                <ComboboxEmpty>{t`Type a label's exact name.`}</ComboboxEmpty>
                <ComboboxList>
                    {(item: string) => (
                        <ComboboxItem key={item} value={item}>
                            <span className="flex min-w-0 items-center gap-2">
                                <LabelDot color={colors.get(item) ?? null} />
                                <span className="truncate">{item}</span>
                            </span>
                        </ComboboxItem>
                    )}
                </ComboboxList>
            </ComboboxPopup>
        </Combobox>
    );
};

/** The filters over one repository's issues. Each change goes to the address, which is what the list reads. */
const IssueFilters = ({
    address,
    onArrowDown,
    onSearchChange,
    search,
}: {
    /** The server whose repositories are offered, `null` for the connector's host. */
    address: string | null;
    onArrowDown: () => void;
    onSearchChange: (next: IssuesSearch, options?: { replace?: boolean }) => void;
    search: IssuesSearch;
}) => {
    const { t } = useLingui();
    const moreId = useId();
    const [optionsWanted, setOptionsWanted] = useState(false);
    const [repositoriesWanted, setRepositoriesWanted] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const { repository } = search;
    const place = address === null ? {} : { host: address };
    const example = address === null ? t`owner/name` : t`${address}/group/name`;
    const optionsQuery = useIssueFilterOptions(repository, optionsWanted);
    const repositoriesQuery = useIssueRepositories(repositoriesWanted || repository === undefined, address);
    // A list that could not be read leaves the filter usable: a value can still be typed.
    const options = optionsQuery.data;
    const repositories = repositoriesQuery.data?.repositories ?? [];
    const people = options?.people ?? [];
    const labels = options?.labels ?? [];
    const narrowing = activeFilters({ ...search, q: undefined });
    const states: Record<IssueStateFilter, string> = { all: t`All`, closed: t`Closed`, open: t`Open` };
    const state = search.state ?? "open";
    const wantOptions = () => setOptionsWanted(true);
    const describePerson = (value: string): string => {
        if (value === ISSUE_ME) {
            return t`Me`;
        }

        return value === ISSUE_NOBODY ? t`Nobody` : value;
    };
    const personText = optionsQuery.isFetching ? t`Loading…` : t`Type an exact username.`;

    return (
        <search aria-label={t`Filter issues`} className="flex flex-wrap items-start gap-2">
            <FilterCombobox
                accepts={(value) => repoOf(value) !== undefined}
                className="w-full sm:w-64"
                emptyText={repositoriesQuery.isFetching ? t`Loading…` : t`Type a repository as ${example}.`}
                keepsValueWhenEmptied
                label={t`Repository`}
                onChange={(next) => {
                    if (next === undefined) {
                        onSearchChange(place);

                        return;
                    }

                    // The people and labels of one repository mean nothing in another; "me", the words and the state do.
                    onSearchChange({
                        ...place,
                        ...((search.assignee === ISSUE_ME || search.assignee === ISSUE_NOBODY) && { assignee: search.assignee }),
                        ...(search.author === ISSUE_ME && { author: search.author }),
                        q: search.q,
                        repository: next,
                        state: search.state,
                    });
                }}
                onOpen={() => setRepositoriesWanted(true)}
                options={repositories}
                placeholder={example}
                startAddon={<BookMarked />}
                value={repository}
            />
            {repository !== undefined && (
                <>
                    <div className="flex w-full gap-2 sm:w-auto sm:min-w-56 sm:flex-1">
                        <TextFilter
                            onArrowDown={onArrowDown}
                            onChange={(text) => onSearchChange({ ...search, q: text === "" ? undefined : text }, { replace: true })}
                            value={search.q ?? ""}
                        />
                        <Button
                            aria-controls={moreId}
                            aria-expanded={moreOpen}
                            aria-label={narrowing > 0 ? t`Filters, ${plural(narrowing, { one: "# active", other: "# active" })}` : t`Filters`}
                            className="h-9 min-w-9 sm:hidden"
                            onClick={() => setMoreOpen(!moreOpen)}
                            variant="outline"
                        >
                            <ListFilter aria-hidden />
                            {narrowing > 0 && narrowing}
                        </Button>
                    </div>
                    <div aria-label={t`State`} className="surface-well flex h-9 items-center gap-0.5 rounded-lg p-0.5 sm:h-8" role="group">
                        {ISSUE_STATES.map((candidate) => (
                            <Button
                                aria-pressed={candidate === state}
                                className={cn(candidate === state && "bg-surface-row-active hover:bg-surface-row-active")}
                                key={candidate}
                                onClick={() => onSearchChange({ ...search, state: candidate === "open" ? undefined : candidate })}
                                size="sm"
                                variant="ghost"
                            >
                                {states[candidate]}
                            </Button>
                        ))}
                    </div>
                    <div className={cn("w-full flex-wrap items-start gap-2 sm:flex sm:w-auto", moreOpen ? "flex" : "hidden")} id={moreId}>
                        <FilterCombobox
                            accepts={isIssuePerson}
                            className="w-full sm:w-36"
                            describe={describePerson}
                            emptyText={personText}
                            label={t`Author`}
                            onChange={(author) => onSearchChange({ ...search, author })}
                            onOpen={wantOptions}
                            options={[ISSUE_ME, ...people]}
                            value={search.author}
                        />
                        <FilterCombobox
                            accepts={isIssuePerson}
                            className="w-full sm:w-36"
                            describe={describePerson}
                            emptyText={personText}
                            label={t`Assignee`}
                            onChange={(assignee) => onSearchChange({ ...search, assignee })}
                            onOpen={wantOptions}
                            options={[ISSUE_ME, ISSUE_NOBODY, ...people]}
                            value={search.assignee}
                        />
                        <LabelsFilter
                            colors={new Map(labels.map((label) => [label.name, label.color]))}
                            onChange={(next) => onSearchChange({ ...search, labels: next.length === 0 ? undefined : next })}
                            onOpen={wantOptions}
                            options={labels.map((label) => label.name)}
                            value={search.labels ?? []}
                        />
                    </div>
                </>
            )}
        </search>
    );
};

export default IssueFilters;
