"use client";

import { useLingui } from "@lingui/react/macro";
import { PRECHECK_MAX_SOURCES } from "@neore/backend/triggers/event-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { PlusIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useId } from "react";

import SettingsRow from "@/components/settings/settings-row";

import type { PrecheckFormSource, PrecheckFormState } from "./precheck-form";
import { EMPTY_SOURCE } from "./precheck-form";
import ThreadSelect from "./thread-select";

export type { PrecheckConfig, PrecheckFormSource, PrecheckFormState } from "./precheck-form";
export { EMPTY_PRECHECK, precheckFormFromRow, precheckFromForm, precheckIsIncomplete } from "./precheck-form";

/** What checks first: a scheduled routine, or a recurring task. The rules are one; the words name the one the person has open. */
type PrecheckSubject = "routine" | "task";

interface SourceRowProps {
    index: number;
    onChange: (source: PrecheckFormSource) => void;
    onRemove: (() => void) | undefined;
    source: PrecheckFormSource;
    subject: PrecheckSubject;
}

const SourceRow: FC<SourceRowProps> = ({ index, onChange, onRemove, source, subject }) => {
    const { t } = useLingui();
    const ids = { kind: useId(), selector: useId(), selectorHint: useId(), thread: useId(), url: useId() };
    const kindItems = [
        { label: t`A page`, value: "page" },
        { label: t`A chat`, value: "thread" },
    ];

    return (
        <div className="border-border/50 space-y-2 rounded-lg border p-3">
            <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1 space-y-1.5">
                    <Label htmlFor={ids.kind}>{t`Source ${index + 1}`}</Label>
                    <Select
                        items={kindItems}
                        onValueChange={(value) => onChange({ ...EMPTY_SOURCE, kind: value === "thread" ? "thread" : "page" })}
                        value={source.kind}
                    >
                        <SelectTrigger id={ids.kind}>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {kindItems.map((item) => (
                                <SelectItem key={item.value} value={item.value}>
                                    {item.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
                {onRemove && (
                    <Button aria-label={t`Remove source ${index + 1}`} onClick={onRemove} size="icon" type="button" variant="ghost">
                        <XIcon aria-hidden="true" className="size-4" />
                    </Button>
                )}
            </div>

            {source.kind === "page" && (
                <>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.url}>{t`Page address`}</Label>
                        <Input
                            id={ids.url}
                            inputMode="url"
                            maxLength={2048}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...source, url: e.target.value })}
                            placeholder="https://example.com/invoices"
                            type="url"
                            value={source.url}
                        />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor={ids.selector}>{t`Only this part (optional)`}</Label>
                        <Input
                            aria-describedby={ids.selectorHint}
                            id={ids.selector}
                            maxLength={200}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...source, selector: e.target.value })}
                            placeholder="#list"
                            value={source.selector}
                        />
                        <p className="text-muted-foreground text-xs" id={ids.selectorHint}>
                            {subject === "task"
                                ? t`A tag, #id, .class, tag.class or tag#id. Leave it empty for the whole page. Only the first 1 MiB of a page is read, and the run is shown only the first 2,000 characters of what is read: for a long page, narrow it with a selector.`
                                : t`A tag, #id, .class, tag.class or tag#id. Leave it empty for the whole page. Only the first 1 MiB of a page is read, and the routine is shown only the first 2,000 characters of what is read: for a long page, narrow it with a selector.`}
                        </p>
                    </div>
                </>
            )}

            {source.kind === "thread" && (
                <div className="space-y-1.5">
                    <Label htmlFor={ids.thread}>{t`Chat`}</Label>
                    <ThreadSelect id={ids.thread} onChange={(threadId) => onChange({ ...source, threadId })} value={source.threadId} />
                </div>
            )}
        </div>
    );
};

interface PrecheckFieldsProps {
    /** What the routine already uses that it cannot also use with check first (see `assertBotRoutineOptions`). */
    conflict?: "computer" | "quiet";
    onChange: (precheck: PrecheckFormState) => void;
    precheck: PrecheckFormState;
    /** Shown once the form was sent: what is missing. */
    problem?: string;
    subject?: PrecheckSubject;
}

/** The "check first" option of a scheduled routine or a recurring task: the sources to look at before each run, and the optional model gate. */
const PrecheckFields: FC<PrecheckFieldsProps> = ({ conflict, onChange, precheck, problem, subject = "routine" }) => {
    const { t } = useLingui();
    const enabledId = useId();
    const modelId = useId();
    const blocked = conflict !== undefined && !precheck.enabled;
    const isTask = subject === "task";
    let description = t`Looks at the sources below before each scheduled run and skips the run when nothing is new. A skipped run creates no chat, sends no notification and costs nothing. A source that cannot be read never counts as nothing new: the routine runs.`;

    if (isTask) {
        description = t`Looks at the sources below each time the task is due and skips the run when nothing is new. A skipped run creates no chat, sends no notification and costs nothing. A source that cannot be read never counts as nothing new: the task runs. While this is on, its runs get no shell, file, code or coding agent tools.`;
    } else if (blocked && conflict === "computer") {
        description = t`Turn off the bot's computer to check first: text from a page or a shared chat must never drive a shell.`;
    } else if (blocked) {
        description = t`Turn off "Only post when there is something to report" to check first: the sources already decide when the routine runs.`;
    }

    const setSource = (index: number, source: PrecheckFormSource) =>
        onChange({ ...precheck, sources: precheck.sources.map((existing, at) => (at === index ? source : existing)) });

    return (
        <>
            <SettingsRow
                control={
                    <Switch
                        checked={precheck.enabled}
                        disabled={blocked}
                        id={enabledId}
                        onCheckedChange={(enabled: boolean) => onChange({ ...precheck, enabled })}
                    />
                }
                description={description}
                htmlFor={enabledId}
                title={t`Check first, run only for what changed`}
            />
            {precheck.enabled && (
                <div className="border-border/50 space-y-3 py-3 not-first:border-t">
                    <p className="text-muted-foreground text-xs">
                        {isTask
                            ? t`What changed is given to the run as data, ahead of the task. Starting the task yourself, or sending a result back, never checks.`
                            : t`What changed is given to the run as data, ahead of its input. To be woken the moment a single page or chat changes, use an event trigger instead: this is for a routine that runs on a schedule and reads these sources as part of its work.`}
                    </p>
                    {precheck.sources.map((source, index) => (
                        <SourceRow
                            index={index}
                            // The rows are positional: a source has no id until it is saved.
                            key={index}
                            onChange={(next) => setSource(index, next)}
                            onRemove={
                                precheck.sources.length > 1
                                    ? () => onChange({ ...precheck, sources: precheck.sources.filter((_, at) => at !== index) })
                                    : undefined
                            }
                            source={source}
                            subject={subject}
                        />
                    ))}
                    {problem !== undefined && (
                        <p className="text-destructive text-xs" role="alert">
                            {problem}
                        </p>
                    )}
                    {precheck.sources.length < PRECHECK_MAX_SOURCES && (
                        <Button
                            onClick={() => onChange({ ...precheck, sources: [...precheck.sources, EMPTY_SOURCE] })}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            <PlusIcon aria-hidden="true" className="mr-1.5 size-4" />
                            {t`Add a source`}
                        </Button>
                    )}
                    <SettingsRow
                        control={<Switch checked={precheck.model} id={modelId} onCheckedChange={(model: boolean) => onChange({ ...precheck, model })} />}
                        description={
                            isTask
                                ? t`When a page changed, one short call to a background model can find that there is nothing for this task to do. It only judges a page it can be shown in full; a long page or a chat always runs the task. It is free and counted in a daily limit; past it, the task simply runs. Your model filter rules apply.`
                                : t`When a page changed, one short call to a background model can find that there is nothing for this routine to do. It only judges a page it can be shown in full; a long page or a chat always runs the routine. It is free and counted in a daily limit; past it, the routine simply runs. Your model filter rules apply.`
                        }
                        htmlFor={modelId}
                        title={t`Let a model decide too`}
                    />
                </div>
            )}
        </>
    );
};

export default PrecheckFields;
