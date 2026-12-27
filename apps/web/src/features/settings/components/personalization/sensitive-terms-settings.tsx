"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { XIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import { useCRPC } from "@/lib/lunora/crpc";
import { TOUCH_TARGET } from "@/lib/touch-target";

/** Most terms one person can keep. Must match `MAX_SENSITIVE_TERMS` in `chat/lib/sensitive-terms.ts`. */
const MAX_TERMS = 50;
/** The longest term. Must match `MAX_SENSITIVE_TERM_LENGTH` in `chat/lib/sensitive-terms.ts`. */
const MAX_TERM_LENGTH = 100;

/** The person's sensitive terms: the words the AI models see as placeholders. Saved as one list, replaced whole. */
const SensitiveTermsSettings: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const inputId = useId();
    const termsOptions = crpc.chat.sensitive_terms_store.getSensitiveTerms.queryOptions({});
    const { data, isError, refetch } = useQuery(termsOptions);
    const { isPending: isSaving, mutate: saveTerms } = useMutation(crpc.chat.sensitive_terms_store.setSensitiveTerms.mutationOptions());
    const [entry, setEntry] = useState("");
    // A draft (`null` = no change yet) shadows the saved list, so the page shows what was saved until the person edits it.
    const [draft, setDraft] = useState<string[] | null>(null);
    // The saved list the draft was started from. A save sends it, so a list changed in another window is not written over.
    const [draftBase, setDraftBase] = useState<string[] | null>(null);
    // The list the person saved, kept as the baseline until the live query reports the data it was saved against has changed.
    const [acknowledged, setAcknowledged] = useState<{ basis: unknown; terms: string[] } | null>(null);

    const confirmed = acknowledged !== null && acknowledged.basis === data ? acknowledged.terms : undefined;
    const saved = confirmed ?? data?.terms ?? [];
    const shown = draft ?? saved;
    const isChanged = draft !== null;
    const isFull = shown.length >= MAX_TERMS;
    // Until the saved list has loaded, a save would replace it with what was never read: nothing is edited before then.
    const isLoaded = data !== undefined;

    if (!isLoaded) {
        return (
            <SettingsCard
                description={t`The AI models see a placeholder in place of each term, and replies show the term to you again. Only you can read the list.`}
                title={t`Sensitive terms`}
            >
                {isError ? (
                    <div className="flex items-center justify-between gap-2 py-3">
                        <p className="text-muted-foreground text-xs">{t`Your sensitive terms could not be loaded, so they cannot be changed yet.`}</p>
                        <Button onClick={() => refetch()} type="button" variant="outline">
                            {t`Try again`}
                        </Button>
                    </div>
                ) : (
                    <p className="text-muted-foreground py-3 text-xs" role="status">
                        {t`Loading your sensitive terms…`}
                    </p>
                )}
            </SettingsCard>
        );
    }

    const startDraft = (next: string[]) => {
        if (draft === null) {
            setDraftBase(saved);
        }

        setDraft(next);
    };

    const addTerm = () => {
        const term = entry.trim();

        if (term === "" || isFull) {
            return;
        }

        if (shown.every((existing) => existing.toLocaleLowerCase() !== term.toLocaleLowerCase())) {
            startDraft([...shown, term]);
        }

        setEntry("");
    };

    const save = () => {
        saveTerms(
            { expected: draftBase ?? saved, terms: shown },
            {
                onError: (error) => {
                    toast.error(error instanceof Error ? error.message : t`Could not save your sensitive terms`);
                },
                onSuccess: () => {
                    setAcknowledged({ basis: data, terms: shown });
                    setDraft(null);
                    setDraftBase(null);
                },
                onSettled: () => {
                    void queryClient.invalidateQueries({ queryKey: termsOptions.queryKey });
                },
            },
        );
    };

    return (
        <SettingsCard
            description={t`The AI models see a placeholder in place of each term, and replies show the term to you again. Only you can read the list.`}
            title={t`Sensitive terms`}
        >
            <form
                className="flex items-end gap-2 py-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    addTerm();
                }}
            >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <label className="text-muted-foreground text-xs" htmlFor={inputId}>
                        {t`Add a word or name to keep from the models`}
                    </label>
                    <Input
                        disabled={isFull || isSaving}
                        id={inputId}
                        maxLength={MAX_TERM_LENGTH}
                        onChange={(event) => {
                            setEntry(event.target.value);
                        }}
                        value={entry}
                    />
                </div>
                <Button disabled={isFull || isSaving || entry.trim() === ""} type="submit" variant="outline">
                    {t`Add`}
                </Button>
            </form>

            {shown.length === 0 ? (
                <p className="text-muted-foreground pb-3 text-xs">{t`No sensitive terms yet.`}</p>
            ) : (
                <ul aria-label={t`Your sensitive terms`} className="flex flex-wrap gap-2 pb-3">
                    {shown.map((term) => (
                        <li className="bg-muted flex items-center gap-1 rounded-md py-0.5 pr-0.5 pl-2 text-sm" key={term}>
                            <span>{term}</span>
                            <Button
                                aria-label={t`Remove ${term}`}
                                className={TOUCH_TARGET}
                                disabled={isSaving}
                                onClick={() => {
                                    startDraft(shown.filter((existing) => existing !== term));
                                }}
                                size="icon-sm"
                                type="button"
                                variant="ghost"
                            >
                                <XIcon aria-hidden="true" />
                            </Button>
                        </li>
                    ))}
                </ul>
            )}

            <div className="flex items-center justify-between gap-2 pb-3">
                <p className="text-muted-foreground text-xs">{t`${shown.length} of ${MAX_TERMS} terms`}</p>
                {isChanged ? (
                    <div className="flex gap-2">
                        <Button
                            disabled={isSaving}
                            onClick={() => {
                                setDraft(null);
                                setDraftBase(null);
                            }}
                            type="button"
                            variant="ghost"
                        >
                            {t`Discard`}
                        </Button>
                        <Button disabled={isSaving} onClick={save} type="button">
                            {t`Save`}
                        </Button>
                    </div>
                ) : null}
            </div>
        </SettingsCard>
    );
};

export default SensitiveTermsSettings;
