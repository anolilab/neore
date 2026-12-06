"use client";

import { useLingui } from "@lingui/react/macro";
import { PRECHECK_MAX_SOURCES } from "@neore/backend/triggers/event-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { Plus, X } from "lucide-react";
import type { FC } from "react";
import { useId } from "react";

import SettingsRow from "@/components/settings/settings-row";

import ThreadSelect from "./thread-select";

/** What a scheduled routine checks first, as the server stores it (`vPrecheck`). */
export interface PrecheckConfig {
    model?: boolean;
    sources: ({ kind: "page"; selector?: string; url: string } | { kind: "thread"; threadId: string })[];
}

type PrecheckKind = PrecheckConfig["sources"][number]["kind"];

/** One source row of the form; the fields of the other kind stay empty. */
export interface PrecheckFormSource {
    kind: PrecheckKind;
    selector: string;
    threadId: string;
    url: string;
}

export interface PrecheckFormState {
    enabled: boolean;
    model: boolean;
    sources: PrecheckFormSource[];
}

const EMPTY_SOURCE: PrecheckFormSource = { kind: "page", selector: "", threadId: "", url: "" };

export const EMPTY_PRECHECK: PrecheckFormState = { enabled: false, model: false, sources: [EMPTY_SOURCE] };

/** The form for a stored option; a routine without one starts switched off. */
export const precheckFormFromRow = (precheck: PrecheckConfig | null): PrecheckFormState => {
    if (!precheck) {
        return EMPTY_PRECHECK;
    }

    return {
        enabled: true,
        model: precheck.model === true,
        sources: precheck.sources.map((source) =>
            source.kind === "page"
                ? { ...EMPTY_SOURCE, selector: source.selector ?? "", url: source.url }
                : { ...EMPTY_SOURCE, kind: "thread", threadId: source.threadId },
        ),
    };
};

const sourceFromForm = (source: PrecheckFormSource): PrecheckConfig["sources"][number] | undefined => {
    if (source.kind === "thread") {
        return source.threadId === "" ? undefined : { kind: "thread", threadId: source.threadId };
    }

    const url = source.url.trim();
    const selector = source.selector.trim();

    return url === "" ? undefined : { kind: "page", ...(selector !== "" && { selector }), url };
};

/** The option to send, or `undefined` while it is off or not a complete one. The server checks the rest. */
export const precheckFromForm = (form: PrecheckFormState): PrecheckConfig | undefined => {
    if (!form.enabled) {
        return undefined;
    }

    const sources = form.sources.flatMap((source) => sourceFromForm(source) ?? []);

    return sources.length === form.sources.length && sources.length > 0 ? { ...(form.model && { model: true }), sources } : undefined;
};

/** Whether the option is switched on but missing what it needs. */
export const precheckIsIncomplete = (form: PrecheckFormState): boolean => form.enabled && precheckFromForm(form) === undefined;

interface SourceRowProps {
    index: number;
    onChange: (source: PrecheckFormSource) => void;
    onRemove: (() => void) | undefined;
    source: PrecheckFormSource;
}

const SourceRow: FC<SourceRowProps> = ({ index, onChange, onRemove, source }) => {
    const { t } = useLingui();
    const ids = { kind: useId(), selector: useId(), selectorHint: useId(), thread: useId(), url: useId() };
    const kindItems = [
        { label: t`A page`, value: "page" },
        { label: t`A thread`, value: "thread" },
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
                        <X aria-hidden="true" className="size-4" />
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
                            {t`A tag, #id, .class, tag.class or tag#id. Leave it empty for the whole page. Only the first 1 MiB of a page is read, and the routine is shown only the first 2,000 characters of what is read: for a long page, narrow it with a selector.`}
                        </p>
                    </div>
                </>
            )}

            {source.kind === "thread" && (
                <div className="space-y-1.5">
                    <Label htmlFor={ids.thread}>{t`Thread`}</Label>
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
}

/** The "check first" option of a scheduled routine: the sources to look at before each run, and the optional model gate. */
const PrecheckFields: FC<PrecheckFieldsProps> = ({ conflict, onChange, precheck }) => {
    const { t } = useLingui();
    const enabledId = useId();
    const modelId = useId();
    const blocked = conflict !== undefined && !precheck.enabled;
    let description = t`Looks at the sources below before each scheduled run and skips the run when nothing is new. A skipped run creates no chat, sends no notification and costs nothing. A source that cannot be read never counts as nothing new: the routine runs.`;

    if (blocked && conflict === "computer") {
        description = t`Turn off the bot's computer to check first: text from a page or a shared thread must never drive a shell.`;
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
                    <p className="text-muted-foreground text-xs">{t`What changed is given to the run as data, ahead of its input. To be woken the moment a single page or thread changes, use an event trigger instead: this is for a routine that runs on a schedule and reads these sources as part of its work.`}</p>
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
                        />
                    ))}
                    {precheck.sources.length < PRECHECK_MAX_SOURCES && (
                        <Button
                            onClick={() => onChange({ ...precheck, sources: [...precheck.sources, EMPTY_SOURCE] })}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            <Plus aria-hidden="true" className="mr-1.5 size-4" />
                            {t`Add a source`}
                        </Button>
                    )}
                    <SettingsRow
                        control={<Switch checked={precheck.model} id={modelId} onCheckedChange={(model: boolean) => onChange({ ...precheck, model })} />}
                        description={t`When a page changed, one short call to a background model can find that there is nothing for this routine to do. It only judges a page it can be shown in full; a long page or a thread always runs the routine. It is free and counted in a daily limit; past it, the routine simply runs. Your model filter rules apply.`}
                        htmlFor={modelId}
                        title={t`Let a model decide too`}
                    />
                </div>
            )}
        </>
    );
};

export default PrecheckFields;
