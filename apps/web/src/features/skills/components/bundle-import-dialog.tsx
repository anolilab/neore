"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { StatusMessage } from "@neore/ui/components/status-message";
import { CircleNotchIcon, CopyIcon, FileArrowUpIcon, ShieldWarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { ChangeEvent, FC } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Private } from "@/features/hiding/components/private";
import { useLunoraActionOptions } from "@/lib/lunora/crpc";

import type { BundleReviewEntry } from "../lib/bundle-review";
import { defaultSelection, fitsSkillSlots, selectedCount, toggleSelection, withSelectionSlugs } from "../lib/bundle-review";

/** The server's cap on a bundle file (`BUNDLE_LIMITS.bytes`); a bigger file is refused before it is sent. */
const MAX_BUNDLE_BYTES = 512 * 1024;

interface BundleImportDialogProps {
    /** Tells the dialog that an import is running, so it cannot be dismissed before its result (and a webhook secret) is shown. */
    onBusyChange?: (busy: boolean) => void;
    onClose: () => void;
    onImported: () => void;
    open: boolean;
}

interface Review {
    description: string;
    entries: BundleReviewEntry[];
    existingSlugs: string[];
    name: string;
    skillSlotsLeft: number | null;
}

interface Imported {
    items: { id: string; key: string; kind: "group" | "skill" | "trigger"; title: string; webhookSecret?: string }[];
    warnings: string[];
}

const errorText = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);

const useKindLabel = (): ((kind: "group" | "skill" | "trigger") => string) => {
    const { t } = useLingui();

    return (kind) => {
        if (kind === "group") {
            return t`Group chat`;
        }

        return kind === "skill" ? t`Skill` : t`Schedule or webhook`;
    };
};

const List: FC<{ items: string[]; label: string; tone?: "warning" }> = ({ items, label, tone }) => (
    <p className={tone === "warning" ? "text-warning-foreground text-xs" : "text-muted-foreground text-xs"}>
        <span className="font-medium">{label}</span> {items.join(", ")}
    </p>
);

/** A text longer than this (or with more lines than {@link COLLAPSED_LINES}) gets an expand control. */
const COLLAPSED_CHARS = 200;
const COLLAPSED_LINES = 3;

/**
 * Text the user is asked to approve, shown whole: a few lines at first, and the
 * entire text in a read-only text area once expanded, which the keyboard can
 * focus and scroll natively.
 */
const FullText: FC<{ label: string; text: string }> = ({ label, text }) => {
    const { t } = useLingui();
    const [expanded, setExpanded] = useState(false);
    const textId = useId();
    const long = text.length > COLLAPSED_CHARS || text.split("\n").length > COLLAPSED_LINES;

    return (
        <div className="space-y-1">
            <p className="text-xs font-medium">{label}</p>
            <div id={textId}>
                {expanded ? (
                    <textarea
                        aria-label={label}
                        className="surface-well h-64 w-full resize-y rounded-lg p-2 text-xs whitespace-pre-wrap"
                        readOnly
                        value={text}
                    />
                ) : (
                    <div className="text-muted-foreground line-clamp-3 text-xs whitespace-pre-wrap">{text}</div>
                )}
            </div>
            {long && (
                <Button
                    aria-controls={textId}
                    aria-expanded={expanded}
                    onClick={() => setExpanded((current) => !current)}
                    size="xs"
                    type="button"
                    variant="ghost"
                >
                    {expanded ? t`Show less` : t`Show all`}
                </Button>
            )}
        </div>
    );
};

/** What importing one item will do, in the words of the person reading it. */
const EntryDetails: FC<{ entry: BundleReviewEntry; problemsId: string }> = ({ entry, problemsId }) => {
    const { t } = useLingui();
    const { group, skill, trigger } = entry;

    return (
        <div className="space-y-0.5">
            {skill && (
                <>
                    <FullText label={t`Description`} text={skill.description} />
                    <FullText label={t`Instructions`} text={skill.instructions} />
                    {skill.tools.length > 0 ? (
                        <List items={skill.tools} label={t`Adds these tools:`} />
                    ) : (
                        <p className="text-muted-foreground text-xs">{t`Adds no tools.`}</p>
                    )}
                    {skill.disabledTools.length > 0 && <List items={skill.disabledTools} label={t`Turns these tools off:`} />}
                    {skill.droppedTools.length > 0 && <List items={skill.droppedTools} label={t`Ignored, not available here:`} tone="warning" />}
                    {skill.model && <p className="text-muted-foreground text-xs">{t`Prefers the model ${skill.model}.`}</p>}
                    {skill.searchMode && <p className="text-muted-foreground text-xs">{t`Search mode: ${skill.searchMode}.`}</p>}
                    {skill.reasoningEffort !== undefined && (
                        <p className="text-muted-foreground text-xs">{t`Reasoning effort: ${String(skill.reasoningEffort)} of 4.`}</p>
                    )}
                    <p className="text-muted-foreground text-xs">{t`Imported as /${skill.slug}.`}</p>
                </>
            )}
            {trigger?.type === "schedule" && (
                <>
                    <p className="text-muted-foreground text-xs">
                        {t`Runs on the schedule ${trigger.schedule ?? ""}${trigger.timezone ? ` (${trigger.timezone})` : " (UTC)"}, on ${trigger.model}.`}
                    </p>
                    {trigger.nextRunAt !== undefined && (
                        <p className="text-muted-foreground text-xs">{t`If you turn it on, the next run is ${new Date(trigger.nextRunAt).toLocaleString()}.`}</p>
                    )}
                </>
            )}
            {trigger?.type === "webhook" && (
                <>
                    <p className="text-muted-foreground text-xs">{t`Runs when a webhook is received, on ${trigger.model}. You get a new signing secret and URL for it.`}</p>
                    {trigger.filters.length > 0 && <List items={trigger.filters} label={t`Only when:`} />}
                </>
            )}
            {trigger?.description && <FullText label={t`Description`} text={trigger.description} />}
            {trigger?.task && <FullText label={t`Task`} text={trigger.task} />}
            {trigger?.systemPrompt && <FullText label={t`Instructions`} text={trigger.systemPrompt} />}
            {trigger && <p className="text-muted-foreground text-xs">{t`Created switched off.`}</p>}
            {group && (
                <>
                    <p className="text-muted-foreground text-xs">{t`Mode ${group.mode}, on ${group.model}. Nothing starts when it is created.`}</p>
                    <List items={group.participants} label={t`Participants:`} />
                    {group.synthesizer && <p className="text-muted-foreground text-xs">{t`Summed up by /${group.synthesizer}.`}</p>}
                    {group.debateRounds !== undefined && (
                        <p className="text-muted-foreground text-xs">{t`Debates for ${String(group.debateRounds)} rounds.`}</p>
                    )}
                </>
            )}
            {entry.problems.length > 0 && (
                <div id={problemsId}>
                    {entry.problems.map((problem) => (
                        <p className="text-destructive text-xs" key={problem}>
                            {problem}
                        </p>
                    ))}
                </div>
            )}
            {entry.warnings.map((warning) => (
                <p className="text-warning-foreground text-xs" key={warning}>
                    {warning}
                </p>
            ))}
        </div>
    );
};

const WebhookSecret: FC<{ secret: string; title: string }> = ({ secret, title }) => {
    const { t } = useLingui();

    const handleCopy = async () => {
        try {
            await navigator.clipboard.writeText(secret);
            toast.success(t`Webhook secret copied to clipboard`);
        } catch {
            toast.error(t`Could not copy the secret. Select it and copy it manually.`);
        }
    };

    return (
        <div className="border-warning/40 space-y-1 rounded-lg border p-3">
            <p className="text-sm font-medium">{t`Webhook secret for "${title}"`}</p>
            <p className="text-muted-foreground text-xs">{t`Copy this secret now and store it with your webhook sender. It will not be shown again.`}</p>
            <div className="flex items-center gap-2">
                <code className="surface-well min-w-0 flex-1 truncate rounded px-2 py-1 font-mono text-xs select-all">
                    <Private label={t`Secret`}>{secret}</Private>
                </code>
                <Button
                    onClick={() => {
                        void handleCopy();
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                >
                    <CopyIcon aria-hidden="true" className="mr-1.5 size-3" />
                    {t`Copy`}
                </Button>
            </div>
        </div>
    );
};

const ImportResult: FC<{ done: Imported; onClose: () => void }> = ({ done, onClose }) => {
    const { t } = useLingui();
    const kindLabel = useKindLabel();

    const secrets = done.items.filter((item) => item.webhookSecret !== undefined);

    return (
        <>
            <DialogHeader>
                <DialogTitle>{t`Bundle imported`}</DialogTitle>
                <DialogDescription>{t`${done.items.length} items were created. Skills, schedules and webhooks are switched off; turn each one on when you are ready.`}</DialogDescription>
            </DialogHeader>
            <DialogPanel className="divide-border/50 divide-y *:py-3 *:first:pt-0 *:last:pb-0 *:empty:border-0 *:empty:p-0">
                <ul className="space-y-1 text-sm">
                    {done.items.map((item) => (
                        <li key={item.key}>
                            <span className="text-muted-foreground text-xs">{kindLabel(item.kind)}: </span>
                            {item.title}
                        </li>
                    ))}
                </ul>
                {secrets.map((item) => (
                    <WebhookSecret key={item.key} secret={item.webhookSecret!} title={item.title} />
                ))}
                {done.warnings.length > 0 && (
                    <ul className="text-warning-foreground space-y-0.5 text-xs">
                        {done.warnings.map((warning) => (
                            <li key={warning}>{warning}</li>
                        ))}
                    </ul>
                )}
            </DialogPanel>
            <DialogFooter className="border-border/50 border-t" variant="bare">
                <Button onClick={onClose} type="button">
                    {t`Done`}
                </Button>
            </DialogFooter>
        </>
    );
};

/**
 * Import a bundle someone sent: upload → the server parses and dry-runs it →
 * a REVIEW screen lists every item and what it will do → the user picks what
 * to import → the result, with the signing secret of each new webhook (shown
 * once). The review is the safety boundary: nothing runs until the user turns
 * it on, and the server re-checks all of it on import.
 */
const BundleImportDialogBody: FC<Omit<BundleImportDialogProps, "open">> = ({ onBusyChange, onClose, onImported }) => {
    const { t } = useLingui();
    const kindLabel = useKindLabel();
    const fileInput = useRef<HTMLInputElement>(null);
    const headingId = useId();
    const [markdown, setMarkdown] = useState("");
    const [filename, setFilename] = useState("");
    const [review, setReview] = useState<Review | null>(null);
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
    const [done, setDone] = useState<Imported | null>(null);
    const [error, setError] = useState<string | null>(null);
    const { isPending: isReading, mutateAsync: previewBundle } = useMutation(useLunoraActionOptions(api.skills.bundle.previewBundle));
    const { isPending: isImporting, mutateAsync: importBundle } = useMutation(useLunoraActionOptions(api.skills.bundle.importBundle));
    // One id per dialog: a retry of the same import (after a timeout) is recognised by the server and not imported twice.
    const importId = useRef(crypto.randomUUID());
    // Which file selection is current; a slower, earlier one must not replace it.
    const selection = useRef(0);

    useEffect(() => {
        onBusyChange?.(isImporting);
    }, [isImporting, onBusyChange]);

    if (done) {
        return <ImportResult done={done} onClose={onClose} />;
    }

    const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
        const input = event.target;
        const file = input.files?.[0];

        input.value = "";

        // A new file mid-import would reset the review the running import was made from.
        if (!file || isImporting) {
            return;
        }

        selection.current += 1;

        const { current } = selection;

        setError(null);
        setReview(null);
        setMarkdown("");
        setFilename("");
        setSelected(new Set());

        if (file.size > MAX_BUNDLE_BYTES) {
            setError(t`The file is larger than ${MAX_BUNDLE_BYTES / 1024} KB, which is more than a bundle can be.`);

            return;
        }

        try {
            const text = await file.text();
            const next = await previewBundle({ markdown: text });

            if (current !== selection.current) {
                return;
            }

            setMarkdown(text);
            setFilename(file.name);
            setReview(next);
            setSelected(defaultSelection(next.entries));
        } catch (error_) {
            if (current === selection.current) {
                setError(errorText(error_, t`This file could not be read as a bundle.`));
            }
        }
    };

    const handleImport = async () => {
        try {
            const result = await importBundle({ importId: importId.current, markdown, selected: [...selected] });

            setDone(result);
            onImported();
        } catch (error_) {
            setError(errorText(error_, t`The bundle could not be imported.`));
        }
    };

    const entries = review ? withSelectionSlugs(review.entries, selected, review.existingSlugs) : [];
    const fitsSlots = fitsSkillSlots(selected, entries, review?.skillSlotsLeft ?? null);
    const canImport = !!review && selected.size > 0 && fitsSlots && !isImporting;

    return (
        <>
            <DialogHeader>
                <DialogTitle>{t`Import a bundle`}</DialogTitle>
                <DialogDescription>{t`Upload a bundle file (.md). You will see everything in it and choose what to import; nothing is created until you confirm.`}</DialogDescription>
            </DialogHeader>
            <DialogPanel className="divide-border/50 divide-y *:py-3 *:first:pt-0 *:last:pb-0 *:empty:border-0 *:empty:p-0">
                <div className="flex items-center gap-2">
                    <Button disabled={isReading || isImporting} onClick={() => fileInput.current?.click()} type="button" variant="outline">
                        {isReading ? (
                            <CircleNotchIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
                        ) : (
                            <FileArrowUpIcon aria-hidden="true" className="mr-2 size-4" />
                        )}
                        {t`Choose bundle file`}
                    </Button>
                    {filename && <span className="text-muted-foreground truncate text-xs">{filename}</span>}
                    <input
                        accept=".md,.markdown,text/markdown"
                        aria-hidden="true"
                        className="hidden"
                        onChange={handleFile}
                        ref={fileInput}
                        tabIndex={-1}
                        type="file"
                    />
                </div>
                <div aria-live="polite" role="status">
                    {error && <p className="text-destructive text-sm">{error}</p>}
                </div>
                {review && (
                    <section aria-labelledby={headingId} className="space-y-3">
                        <Alert>
                            <ShieldWarningIcon aria-hidden="true" />
                            <AlertTitle>{t`This bundle came from someone else`}</AlertTitle>
                            <AlertDescription>
                                {t`Read each item below before you import it. Nothing in the bundle runs until you turn it on: schedules and webhooks are created switched off, group chats are created without starting anything, and skills are imported switched off, so they join no chat until you turn them on in your skill list. A skill adds the tools listed for it, and your own tool permissions still apply.`}
                            </AlertDescription>
                        </Alert>
                        <div>
                            <h3 className="text-sm font-medium" id={headingId}>
                                {review.name}
                            </h3>
                            {review.description && <p className="text-muted-foreground text-xs">{review.description}</p>}
                        </div>
                        {entries.length === 0 && <p className="text-muted-foreground text-sm">{t`This bundle has no items.`}</p>}
                        {/* The region sits with the list, not in the section's `space-y-3`, so while it is empty it adds no gap. */}
                        <div>
                            <ul className="border-border/50 divide-border/50 divide-y rounded-lg border">
                                {entries.map((entry) => {
                                    const inputId = `${headingId}-${entry.key}`;
                                    const problemsId = `${inputId}-problems`;
                                    const blocked = entry.problems.length > 0;

                                    return (
                                        <li className="flex items-start gap-2 px-3 py-3" key={entry.key}>
                                            <Checkbox
                                                aria-describedby={blocked ? problemsId : undefined}
                                                checked={selected.has(entry.key)}
                                                className="mt-0.5"
                                                disabled={blocked}
                                                id={inputId}
                                                onCheckedChange={() => setSelected((current) => toggleSelection(current, entry.key, entries))}
                                            />
                                            <div className="min-w-0 flex-1 space-y-0.5">
                                                <Label className="font-medium" htmlFor={inputId}>
                                                    {entry.title}
                                                    <span className="text-muted-foreground ml-2 text-xs font-normal">{kindLabel(entry.kind)}</span>
                                                </Label>
                                                <EntryDetails entry={entry} problemsId={problemsId} />
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                            <StatusMessage className="text-destructive mt-3 text-sm">
                                {!fitsSlots && t`You can add ${review.skillSlotsLeft ?? 0} more skills on this plan. Untick some skills or upgrade.`}
                            </StatusMessage>
                        </div>
                    </section>
                )}
            </DialogPanel>
            <DialogFooter className="border-border/50 border-t" variant="bare">
                <Button disabled={isImporting} onClick={onClose} type="button" variant="outline">
                    {t`Cancel`}
                </Button>
                <DialogAction disabled={!canImport} onClick={handleImport} type="button">
                    {isImporting && <CircleNotchIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />}
                    {t`Import ${selectedCount(selected, entries)} items`}
                </DialogAction>
            </DialogFooter>
        </>
    );
};

const BundleImportDialog: FC<BundleImportDialogProps> = ({ open, ...props }) => {
    const [busy, setBusy] = useState(false);

    return (
        <Dialog onOpenChange={(next) => !next && !busy && props.onClose()} open={open}>
            <DialogContent className="sm:max-w-2xl">{open && <BundleImportDialogBody {...props} onBusyChange={setBusy} />}</DialogContent>
        </Dialog>
    );
};

export default BundleImportDialog;
