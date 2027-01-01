"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { findNextCronTime, isValidCronExpression } from "@neore/backend/triggers/cron";
import type { WebhookSignatureScheme } from "@neore/backend/triggers/presets";
import { MAX_PAYLOAD_LENGTH, MAX_RENDERED_PROMPT_LENGTH, MAX_RENDERED_VALUE_LENGTH } from "@neore/backend/triggers/webhook-template";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { CardHeading } from "@neore/ui/components/card";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Heading } from "@neore/ui/components/heading";
import { Input } from "@neore/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { Textarea } from "@neore/ui/components/textarea";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import {
    ArrowSquareOutIcon,
    CalendarBlankIcon,
    CaretDownIcon,
    CaretRightIcon,
    CheckCircleIcon,
    CircleNotchIcon,
    ClockIcon,
    CopyIcon,
    FlagCheckeredIcon,
    FunnelIcon,
    GlobeIcon,
    KeyIcon,
    LaptopIcon,
    LightningIcon,
    PencilSimpleIcon,
    PlayIcon,
    PlusIcon,
    StopCircleIcon,
    TrashIcon,
    WarningIcon,
    XCircleIcon,
    XIcon,
} from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { ComponentProps, FC } from "react";
import { useCallback, useId, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import ComputerObstacleNote from "@/features/devices/components/computer-obstacle-note";
import { useComputerPlaces } from "@/features/devices/hooks/use-computer-places";
import type { ComputerChoice, SavedComputer } from "@/features/devices/lib/computer-places";
import { computerChoiceOf } from "@/features/devices/lib/computer-places";
import { Private } from "@/features/hiding/components/private";
import { useShownWebhookSecrets } from "@/features/settings/hooks/use-shown-webhook-secrets";
import type { FilterOp } from "@/features/settings/lib/trigger-filters";
import ScheduleFields from "@/features/tasks/components/schedule-fields";
import ScheduleZoneField from "@/features/time-zone/components/schedule-zone-field";
import { usePersonZone } from "@/features/time-zone/hooks/use-person-zone";
import type { TimeZoneMode } from "@/features/time-zone/lib/zones";
import { browserTimeZone, isKnownTimeZone } from "@/features/time-zone/lib/zones";
import env from "@/lib/env";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

import DeliverToSelect from "./deliver-to-select";
import type { EventFormState, EventSource } from "./event-trigger-fields";
import EventTriggerFields, { EMPTY_EVENT, eventFormFromSource, eventIsIncomplete, eventSourceFromForm, useDescribeEventSource } from "./event-trigger-fields";
import type { PrecheckConfig, PrecheckFormState } from "./precheck-fields";
import PrecheckFields, { EMPTY_PRECHECK, precheckFormFromRow, precheckFromForm, precheckIsIncomplete } from "./precheck-fields";
import RotateWebhookSecretDialog from "./rotate-webhook-secret-dialog";
import TriggerComputerFields from "./trigger-computer-fields";
import TriggerRunComputer from "./trigger-run-computer";
import TriggerTypePicker from "./trigger-type-picker";
import type { TriggerWorkflowState } from "./trigger-workflow-fields";
import TriggerWorkflowFields, { NO_WORKFLOW, workflowFromForm } from "./trigger-workflow-fields";
import type { WebhookFormState } from "./webhook-trigger-fields";
import {
    EMPTY_WEBHOOK,
    webhookCreateArgs,
    webhookHasIncompleteFilters,
    WebhookSigningInstructions,
    WebhookTriggerFields,
    webhookUpdateFilters,
} from "./webhook-trigger-fields";

/** The template variable a webhook trigger fills with the request body; code, not copy. */
const PAYLOAD_TOKEN = "{{payload}}";
/** The placeholders the webhook hint names. Interpolated, not written in the message: braces in a Lingui message id are ICU syntax. */
const WEBHOOK_BODY_TOKEN = "{{body.field}}";
const WEBHOOK_HEADER_TOKEN = "{{header.name}}";
const WEBHOOK_QUERY_TOKEN = "{{query.name}}";

// ─── Types ─────────────────────────────────────────────────────────────────

type TriggerType = "event" | "schedule" | "webhook";

interface TriggerFormData {
    botComputer: boolean;
    botId: string;
    /** The agent on a computer of theirs that works on each delivery of a webhook. */
    computer: ComputerChoice | undefined;
    cronExpression: string;
    description: string;
    /** What an event trigger watches. */
    event: EventFormState;
    inputTemplate: string;
    /** It is to be one on their computer, chosen in `computer` or not yet. */
    isOnComputer: boolean;
    model: string;
    name: string;
    /** A scheduled routine's "check first". */
    precheck: PrecheckFormState;
    quietWhenEmpty: boolean;
    systemPrompt: string;
    timezone: string;
    timezoneMode: TimeZoneMode;
    type: TriggerType;
    webhook: WebhookFormState;
    /** The workflow it starts instead of an agent. */
    workflow: TriggerWorkflowState;
}

/**
 * A row of `triggers_functions.getTriggers` / `.getTriggerExecutions`.
 *
 * These mirror the generated return types in `@neore/backend/api`, with one
 * deliberate difference: codegen types `_id` as a bare `string`, losing the
 * `Id&lt;"triggers">` brand that every mutation on this screen requires. The list
 * is asserted to `TriggerRow[]` once, at the `.map` below, to put the brand back.
 *
 * `TriggerExecutionRow` is declared rather than derived because the `crpc` shim
 * still widens the executions query's return type to `{}`.
 */
interface TriggerRow {
    _creationTime: number;
    _id: Id<"triggers">;
    botComputer: boolean;
    botId: string | null;
    computerAgent: SavedComputer | null;
    createdAt: number;
    createdBy: "agent" | null;
    cronExpression: string | null;
    deliverTo: Id<"messengerConnections"> | null;
    description: string | null;
    enabled: boolean;
    eventSource: EventSource | null;
    eventStatus: { checkedAt: number | null; checkFailures: number; firedAt: number | null } | null;
    filters: { op: FilterOp; path: string; value: string | null }[];
    inputTemplate: string | null;
    lastError: string | null;
    lastTriggeredAt: number | null;
    model: string;
    name: string;
    nextTriggerAt: number | null;
    precheck: PrecheckConfig | null;
    quietWhenEmpty: boolean;
    searchMode: string | null;
    sourceThreadId: string | null;
    systemPrompt: string | null;
    timezone: string | null;
    timezoneMode: TimeZoneMode | null;
    triggerCount: number;
    type: string;
    updatedAt: number;
    webhookPreviousSecretExpiresAt: number | null;
    webhookSignatureScheme: WebhookSignatureScheme | null;
    workflow: { inputs?: Record<string, string>; projectId: string } | null;
}

interface TriggerExecutionRow {
    _id: string;
    completedAt: number | null;
    computer: ComponentProps<typeof TriggerRunComputer>["computer"] | null;
    error: string | null;
    prompt: string | null;
    startedAt: number;
    status: string;
    threadId: string | null;
    workflowExecutionId: string | null;
}

/** Stands in for "no bot" in the picker: a select value cannot be empty. */
const NO_BOT = "__no_bot__";

const EMPTY_FORM: TriggerFormData = {
    botComputer: false,
    botId: "",
    computer: undefined,
    cronExpression: "0 8 * * *",
    description: "",
    event: EMPTY_EVENT,
    inputTemplate: "",
    isOnComputer: false,
    model: "",
    name: "",
    precheck: EMPTY_PRECHECK,
    quietWhenEmpty: false,
    systemPrompt: "",
    timezone: browserTimeZone(),
    timezoneMode: "fixed",
    type: "schedule",
    webhook: EMPTY_WEBHOOK,
    workflow: NO_WORKFLOW,
};

/**
 * What the routine uses that it cannot also use with check first; the computer is named first. A computer flag the bot can no longer use is not
 * one: its switch is hidden, so the owner could not turn it off (the server agrees, and drops the flag when the check is saved).
 */
const precheckConflict = (form: TriggerFormData, botHasComputer: boolean): "computer" | "quiet" | undefined => {
    if (form.botComputer && botHasComputer) {
        return "computer";
    }

    return form.quietWhenEmpty ? "quiet" : undefined;
};

type ZoneChoice = Pick<TriggerFormData, "timezone" | "timezoneMode">;

/**
 * The zone fields an edit sends: none while the person left them as they were (`start`), since a zone sent with a rename would move the
 * run time.
 */
const zoneChange = (form: ZoneChoice, start: ZoneChoice): { timezone?: string; timezoneMode?: TimeZoneMode } => {
    if (form.timezoneMode === "follow") {
        return start.timezoneMode === "follow" ? {} : { timezoneMode: "follow" };
    }

    return start.timezoneMode === "fixed" && form.timezone.trim() === start.timezone ? {} : { timezone: form.timezone.trim() };
};

/**
 * Only a scheduled routine with a bot can use a computer or stay quiet when it has nothing to report.
 * Applied wherever the bot or the type changes, so the form never holds a flag its routine cannot have.
 */
const withBotOptions = (form: TriggerFormData): TriggerFormData =>
    form.type === "schedule" && form.botId !== "" ? form : { ...form, botComputer: false, quietWhenEmpty: false };

/** The options of a run of ours do not go with an agent on the person's computer either. */
const withComputer = (form: TriggerFormData): TriggerFormData => {
    return { ...withBotOptions({ ...form, botId: "", precheck: EMPTY_PRECHECK }), isOnComputer: true, workflow: NO_WORKFLOW };
};

/** The options of an agent's run do not go with a workflow, so choosing one clears them. */
const withWorkflow = (form: TriggerFormData, workflow: TriggerWorkflowState): TriggerFormData => {
    const chosen = { ...form, isOnComputer: false, workflow };

    return workflow.projectId === "" ? chosen : withBotOptions({ ...chosen, botId: "", precheck: EMPTY_PRECHECK });
};

/** An agent on a computer needs its place, and words of the person's: the webhook's alone say nothing it may act on. */
const computerIsIncomplete = ({ computer, inputTemplate }: TriggerFormData): boolean => computer === undefined || inputTemplate.trim() === "";

const CRON_PRESETS: { expression: string; label: MessageDescriptor }[] = [
    { expression: "0 8 * * *", label: msg`Every day at 8 AM` },
    { expression: "0 8 * * 1-5", label: msg`Weekdays at 8 AM` },
    { expression: "0 */6 * * *", label: msg`Every 6 hours` },
    { expression: "0 0 * * 0", label: msg`Every Sunday at midnight` },
    { expression: "0 9 1 * *", label: msg`First of each month at 9 AM` },
    { expression: "0 9-17 * * 1-5", label: msg`Hourly from 9 AM to 5 PM on weekdays` },
];

const EXECUTION_STATUS_LABELS: Partial<Record<string, MessageDescriptor>> = {
    completed: msg`Completed`,
    failed: msg`Failed`,
    filtered: msg`Skipped`,
    finished: msg`Finished`,
    pending: msg`Pending`,
    running: msg`Running`,
    stopped: msg`Stopped`,
};

// ─── Component ─────────────────────────────────────────────────────────────

// ─── Shared Trigger Form ────────────────────────────────────────────────────

interface TriggerFormProps {
    /** An existing routine's id and current "deliver to" choice; the control is saved on change, so a new routine has none. */
    delivery?: { triggerId: Id<"triggers">; value: Id<"messengerConnections"> | null };
    formData: TriggerFormData;
    /** Drawn as a row of the box it is in (an edit in the trigger list), not as a box of its own. */
    inline?: boolean;
    /** An existing trigger keeps its type and the scheme its secret was issued for. */
    isExisting?: boolean;
    isPending: boolean;
    onCancel: () => void;
    onChange: (data: TriggerFormData) => void;
    onSubmit: () => void;
    /** The agent the trigger has now, which stays in the list whatever became of it. */
    savedComputer?: SavedComputer | null;
    title: string;
}

const TriggerForm: FC<TriggerFormProps> = ({
    delivery,
    formData,
    inline = false,
    isPending,
    onCancel,
    onChange,
    onSubmit,
    isExisting = false,
    savedComputer = null,
    title,
}) => {
    // Generated ids: the create and edit forms can be open together, and fixed ids would make their labels ambiguous.
    const botPickerId = useId();
    const botComputerId = useId();
    const quietId = useId();
    const obstacleId = useId();
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const { zone: personZone } = usePersonZone();
    const [openedAt] = useState(() => Date.now());
    const { data: bots = [] } = useQuery(crpc.bots.functions.listBots.queryOptions({}));
    const bodyLimit = i18n.number(MAX_PAYLOAD_LENGTH);
    const fieldLimit = i18n.number(MAX_RENDERED_VALUE_LENGTH);
    const promptLimit = i18n.number(MAX_RENDERED_PROMPT_LENGTH);
    const startsWorkflow = formData.workflow.projectId !== "";
    // The type can change after the choice was made, and only a webhook starts one.
    const isOnComputer = formData.type === "webhook" && formData.isOnComputer;
    const computers = useComputerPlaces({ byWebhook: true, choice: formData.computer, isWanted: isOnComputer, saved: savedComputer });

    const fields = (
        <>
            <SettingsRow htmlFor="trigger-name" title={t`Name`}>
                <Input
                    id="trigger-name"
                    maxLength={100}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...formData, name: e.target.value })}
                    placeholder={t`Daily inbox summary`}
                    value={formData.name}
                />
            </SettingsRow>

            {/* Type: before what it starts, since a webhook alone can start an agent on a computer. */}
            <SettingsRow title={t`Trigger type`}>
                <TriggerTypePicker disabled={isExisting} onSelect={(type) => onChange(withBotOptions({ ...formData, type }))} value={formData.type} />
            </SettingsRow>

            {/* A mail trigger starts no workflow: the run would keep a copy of other people's mail. */}
            {(startsWorkflow || formData.type !== "event" || formData.event.kind !== "connector") && (
                <TriggerWorkflowFields
                    isOnComputer={isOnComputer}
                    onChange={(workflow) => onChange(withWorkflow(formData, workflow))}
                    onChooseComputer={formData.type === "webhook" ? () => onChange(withComputer(formData)) : undefined}
                    triggerType={formData.type}
                    workflow={formData.workflow}
                />
            )}
            {isOnComputer && (
                <TriggerComputerFields listed={computers} onChange={(computer) => onChange({ ...formData, computer })} value={formData.computer} />
            )}

            {/* Bot: a routine that names a bot runs on the bot's model and instructions */}
            {!startsWorkflow && !isOnComputer && (
                <SettingsRow
                    control={
                        <Select
                            items={[
                                { label: t`No bot`, value: NO_BOT },
                                ...bots.map((bot) => {
                                    return { label: bot.name, value: bot._id };
                                }),
                            ]}
                            onValueChange={(value) =>
                                onChange(withBotOptions({ ...formData, botComputer: false, botId: value === NO_BOT ? "" : (value ?? "") }))
                            }
                            value={formData.botId || NO_BOT}
                        >
                            <SelectTrigger id={botPickerId}>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value={NO_BOT}>{t`No bot`}</SelectItem>
                                {bots.map((bot) => (
                                    <SelectItem key={bot._id} value={bot._id}>
                                        {bot.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    }
                    htmlFor={botPickerId}
                    title={t`Run as bot (optional)`}
                />
            )}
            {formData.type === "schedule" && bots.some((bot) => bot._id === formData.botId && bot.computerEnabled) && (
                <SettingsRow
                    control={
                        <Switch
                            checked={formData.botComputer}
                            disabled={formData.precheck.enabled && !formData.botComputer}
                            id={botComputerId}
                            onCheckedChange={(checked: boolean) => onChange({ ...formData, botComputer: checked })}
                        />
                    }
                    description={
                        formData.precheck.enabled && !formData.botComputer
                            ? t`A routine that checks first cannot use the bot's computer: text from a page or a shared chat must never drive a shell.`
                            : t`Scheduled runs can run shell commands and edit files on the bot's computer, unless you turn those tools off in your tool settings.`
                    }
                    htmlFor={botComputerId}
                    title={t`Let the bot use its computer`}
                />
            )}
            {formData.type === "schedule" && bots.some((bot) => bot._id === formData.botId) && (
                <SettingsRow
                    control={
                        <Switch
                            checked={formData.quietWhenEmpty}
                            disabled={formData.precheck.enabled && !formData.quietWhenEmpty}
                            id={quietId}
                            onCheckedChange={(checked: boolean) => onChange({ ...formData, quietWhenEmpty: checked })}
                        />
                    }
                    description={
                        formData.precheck.enabled && !formData.quietWhenEmpty
                            ? t`A routine that checks first cannot also be quiet: its sources already decide when it runs.`
                            : t`Skips a run when your workspace has had no new activity since the routine last posted. A skipped run creates no chat and sends no notification.`
                    }
                    htmlFor={quietId}
                    title={t`Only post when there is something to report`}
                />
            )}

            {delivery && !isOnComputer && <DeliverToSelect kind="trigger" triggerId={delivery.triggerId} value={delivery.value} />}

            <SettingsRow htmlFor="trigger-desc" title={t`Description (optional)`}>
                <Input
                    id="trigger-desc"
                    maxLength={500}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...formData, description: e.target.value })}
                    placeholder={t`Summarize my email inbox every morning`}
                    value={formData.description}
                />
            </SettingsRow>

            {/* Schedule config */}
            {formData.type === "schedule" && (
                <>
                    <SettingsRow htmlFor="trigger-cron" title={t`Cron expression`}>
                        <Input
                            id="trigger-cron"
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...formData, cronExpression: e.target.value })}
                            placeholder="0 8 * * *"
                            value={formData.cronExpression}
                        />
                        <div aria-label={t`Cron presets`} className="flex flex-wrap gap-1.5 pt-2" role="group">
                            {CRON_PRESETS.map((preset) => (
                                <button
                                    className="text-muted-foreground hover:text-foreground rounded border px-2 py-0.5 text-xs transition-colors"
                                    key={preset.expression}
                                    onClick={() => onChange({ ...formData, cronExpression: preset.expression })}
                                    type="button"
                                >
                                    {i18n._(preset.label)}
                                </button>
                            ))}
                        </div>
                        {/* Days of the month and hour windows are picked here, and written into the expression above. */}
                        <div className="max-w-sm pt-2">
                            <ScheduleFields cron={formData.cronExpression} onChange={(cronExpression) => onChange({ ...formData, cronExpression })} />
                        </div>
                    </SettingsRow>
                    <div className="border-border/50 py-3 not-first:border-t">
                        <ScheduleZoneField
                            mode={formData.timezoneMode}
                            nextRunIn={(zone) =>
                                isValidCronExpression(formData.cronExpression) ? (findNextCronTime(formData.cronExpression, openedAt, zone) ?? null) : undefined
                            }
                            onChange={({ mode, timezone }) => onChange({ ...formData, timezone, timezoneMode: mode })}
                            personZone={personZone}
                            timezone={formData.timezone}
                        />
                    </div>
                    {!startsWorkflow && (
                        <PrecheckFields
                            conflict={precheckConflict(
                                formData,
                                bots.some((bot) => bot._id === formData.botId && bot.computerEnabled),
                            )}
                            onChange={(precheck) => onChange({ ...formData, precheck })}
                            precheck={formData.precheck}
                        />
                    )}
                </>
            )}

            {/* Webhook info */}
            {formData.type === "webhook" && (
                <div className="border-border/50 py-3 text-sm not-first:border-t">
                    <p className="text-muted-foreground">
                        <Trans>
                            A unique webhook URL and secret will be generated when you create this trigger. Use the URL as the target for external services
                            (Zapier, n8n, your own code, etc.).
                        </Trans>
                    </p>
                    <WebhookTriggerFields isExisting={isExisting} onChange={(webhook) => onChange({ ...formData, webhook })} webhook={formData.webhook} />
                </div>
            )}

            {/* Event config */}
            {formData.type === "event" && (
                <div className="border-border/50 py-3 not-first:border-t">
                    <EventTriggerFields event={formData.event} onChange={(event) => onChange({ ...formData, event })} />
                </div>
            )}

            {/* Agent config */}
            {!startsWorkflow && (
                <>
                    {!isOnComputer && (
                        <SettingsRow htmlFor="trigger-prompt" title={t`System prompt (optional)`}>
                            <Textarea
                                id="trigger-prompt"
                                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => onChange({ ...formData, systemPrompt: e.target.value })}
                                placeholder={t`You are a helpful assistant that summarizes emails...`}
                                rows={3}
                                value={formData.systemPrompt}
                            />
                        </SettingsRow>
                    )}

                    <SettingsRow htmlFor="trigger-input" title={isOnComputer ? t`What the agent should do` : t`Input template`}>
                        <Textarea
                            aria-describedby={formData.type === "webhook" ? "trigger-input-hint" : undefined}
                            id="trigger-input"
                            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => onChange({ ...formData, inputTemplate: e.target.value })}
                            placeholder={
                                isOnComputer
                                    ? t`Look into the reported error, fix it, and add a test.`
                                    : t`Summarize my inbox and highlight urgent items. Use ${PAYLOAD_TOKEN} for webhook data.`
                            }
                            rows={isOnComputer ? 4 : 2}
                            value={formData.inputTemplate}
                        />
                        {formData.type === "webhook" && (
                            <p className="text-muted-foreground mt-1.5 text-xs" id="trigger-input-hint">
                                {isOnComputer
                                    ? t`Your own words, sent as they are. What the webhook brought follows them as one quoted text, marked as written by others: at most ${bodyLimit} characters, and no placeholder is filled in. Do not name a slash command or a skill.`
                                    : t`Placeholders: ${PAYLOAD_TOKEN} inserts the whole body, framed as raw text. ${WEBHOOK_BODY_TOKEN} inserts a JSON field, ${WEBHOOK_HEADER_TOKEN} a header and ${WEBHOOK_QUERY_TOKEN} a query parameter, each as quoted data. Headers and the query are not signed, and a credential-looking name is never read. With every value at its longest (${bodyLimit} characters for the body, ${fieldLimit} for a field), a template must fit in ${promptLimit} characters.`}
                            </p>
                        )}
                    </SettingsRow>
                </>
            )}

            {/* Actions */}
            <div className="border-border/50 flex flex-wrap justify-end gap-2 py-3 not-first:border-t">
                <ComputerObstacleNote id={obstacleId} obstacle={computers.obstacle} />
                <Button onClick={onCancel} variant="outline">
                    {t`Cancel`}
                </Button>
                <Button
                    aria-describedby={computers.obstacle && obstacleId}
                    disabled={
                        isPending ||
                        computers.obstacle !== undefined ||
                        (isOnComputer && computerIsIncomplete(formData)) ||
                        !formData.name.trim() ||
                        (formData.type === "event" && eventIsIncomplete(formData.event)) ||
                        (formData.type === "schedule" && precheckIsIncomplete(formData.precheck)) ||
                        (formData.type === "webhook" && webhookHasIncompleteFilters(formData.webhook))
                    }
                    onClick={onSubmit}
                >
                    {isPending && <CircleNotchIcon aria-hidden="true" className="mr-1.5 size-4 animate-spin" />}
                    {title}
                </Button>
            </div>
        </>
    );

    if (inline) {
        return (
            <div className="border-border/50 py-3 not-first:border-t">
                <Heading className="text-sm font-medium" fallbackLevel={4}>
                    {title}
                </Heading>
                <p className="text-muted-foreground text-xs">{t`Set up a new automated agent execution`}</p>
                {fields}
            </div>
        );
    }

    return (
        <SettingsCard description={t`Set up a new automated agent execution`} title={title}>
            {fields}
        </SettingsCard>
    );
};

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Of a delivery on the person's computer: one that waits for that computer has not begun, and what an agent there has completed was checked by nobody. */
const shownStatusOf = ({ computer, status }: TriggerExecutionRow): string => {
    if (computer?.run?.state === "waiting_for_computer") {
        return "pending";
    }

    return computer !== null && status === "completed" ? "finished" : status;
};

const ExecutionStatusIcon = ({ status }: { status: string }) => {
    switch (status) {
        case "completed": {
            return <CheckCircleIcon aria-hidden="true" className="text-success-foreground size-3" />;
        }
        case "failed": {
            return <XCircleIcon aria-hidden="true" className="text-destructive size-3" />;
        }
        case "filtered": {
            return <FunnelIcon aria-hidden="true" className="text-muted-foreground size-3" />;
        }
        case "finished": {
            // No tick: nobody checked it.
            return <FlagCheckeredIcon aria-hidden="true" className="text-muted-foreground size-3" />;
        }
        case "running": {
            return <CircleNotchIcon aria-hidden="true" className="text-info-foreground size-3 animate-spin" />;
        }
        case "stopped": {
            return <StopCircleIcon aria-hidden="true" className="text-muted-foreground size-3" />;
        }
        default: {
            return <ClockIcon aria-hidden="true" className="text-muted-foreground size-3" />;
        }
    }
};

const TriggerTypeBadge = ({ type }: { type: string }) => {
    const { t } = useLingui();

    switch (type) {
        case "event": {
            return (
                <Badge variant="outline">
                    <LightningIcon aria-hidden="true" className="mr-1 size-3" />
                    {t`Event`}
                </Badge>
            );
        }
        case "schedule": {
            return (
                <Badge variant="outline">
                    <CalendarBlankIcon aria-hidden="true" className="mr-1 size-3" />
                    {t`Schedule`}
                </Badge>
            );
        }
        case "webhook": {
            return (
                <Badge variant="outline">
                    <GlobeIcon aria-hidden="true" className="mr-1 size-3" />
                    {t`Webhook`}
                </Badge>
            );
        }
        default: {
            return <Badge variant="outline">{type}</Badge>;
        }
    }
};

const TriggerSettings: FC = () => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const describeEventSource = useDescribeEventSource();
    const executionStatusLabel = (status: string): string => {
        const label = EXECUTION_STATUS_LABELS[status];

        return label ? i18n._(label) : status;
    };
    const [showCreateForm, setShowCreateForm] = useState(false);
    const [formData, setFormData] = useState<TriggerFormData>(EMPTY_FORM);
    // Both ids are only ever set from `trigger._id` of the triggers list, so they carry the row brand.
    const [editingTriggerId, setEditingTriggerId] = useState<Id<"triggers"> | null>(null);
    const [editFormData, setEditFormData] = useState<TriggerFormData>(EMPTY_FORM);
    const [editStart, setEditStart] = useState<ZoneChoice>({ timezone: "", timezoneMode: "fixed" });
    const { ensureSaved } = usePersonZone();
    const [expandedTriggerId, setExpandedTriggerId] = useState<Id<"triggers"> | null>(null);
    // The plaintext webhook secret is returned only by `createTrigger`, so it is shown once, here.
    const { dismiss: dismissWebhookSecret, secrets: shownWebhookSecrets, show: showWebhookSecret } = useShownWebhookSecrets();
    const [deletingTrigger, setDeletingTrigger] = useState<TriggerRow | null>(null);
    const [rotatingTrigger, setRotatingTrigger] = useState<TriggerRow | null>(null);

    // Queries
    const { data: triggers, isLoading, refetch } = useQuery(crpc.triggers.functions.getTriggers.queryOptions({}));

    // Execution history query — only fetches when a trigger card is expanded
    // `skipToken` goes through `queryOptions` (the codebase convention) rather than
    // through a ternary over two differently-shaped options objects — the union of a
    // real options object and a hand-rolled skipped one has no matching `useQuery` overload.
    const { data: executions, isLoading: executionsLoading } = useQuery(
        crpc.triggers.functions.getTriggerExecutions.queryOptions(expandedTriggerId ? { limit: 10, triggerId: expandedTriggerId } : skipToken),
    );

    // Mutations
    const createMutation = useMutation(crpc.triggers.functions.createTrigger.mutationOptions());
    const updateMutation = useMutation(crpc.triggers.functions.updateTrigger.mutationOptions());
    const deleteMutation = useMutation(crpc.triggers.functions.deleteTrigger.mutationOptions());
    const enableMutation = useMutation(crpc.triggers.functions.setTriggerEnabled.mutationOptions());
    const rotateMutation = useMutation(crpc.triggers.functions.rotateWebhookSecret.mutationOptions());
    const { mutate: createTrigger } = createMutation;
    const { mutate: updateTrigger } = updateMutation;
    const { mutate: deleteTrigger } = deleteMutation;
    const { mutate: setTriggerEnabled } = enableMutation;
    const { mutate: rotateSecret } = rotateMutation;

    // Test run action (uses useAction since it's a Lunora action, not a mutation)
    const testRunAction = useAction(api.triggers.functions.testRunTrigger);
    const [testRunning, setTestRunning] = useState<null | string>(null);

    /** Refuses a schedule in a zone that does not exist. One that follows the person's needs theirs saved before it is. */
    const withZoneSaved = useCallback(
        (form: TriggerFormData, send: () => void) => {
            if (form.type === "schedule" && form.timezoneMode === "fixed" && !isKnownTimeZone(form.timezone.trim())) {
                toast.error(t`Use a time zone name such as Europe/Berlin or UTC.`);

                return;
            }

            if (form.type !== "schedule" || form.timezoneMode !== "follow") {
                send();

                return;
            }

            void ensureSaved()
                .then(send)
                .catch(() => toast.error(t`Your time zone could not be changed.`));
        },
        [ensureSaved, t],
    );

    const handleCreate = useCallback(() => {
        if (!formData.name.trim()) {
            toast.error(t`Trigger name is required`);

            return;
        }

        const send = () =>
            createTrigger(
                {
                    botComputer: formData.botComputer || undefined,
                    botId: formData.botId || undefined,
                    computerAgent: formData.type === "webhook" && formData.isOnComputer ? formData.computer : undefined,
                    cronExpression: formData.type === "schedule" ? formData.cronExpression : undefined,
                    description: formData.description || undefined,
                    eventSource: formData.type === "event" ? eventSourceFromForm(formData.event) : undefined,
                    inputTemplate: formData.inputTemplate || undefined,
                    model: formData.model || "anthropic/claude-sonnet-4-20250514",
                    name: formData.name,
                    precheck: formData.type === "schedule" ? precheckFromForm(formData.precheck) : undefined,
                    quietWhenEmpty: formData.quietWhenEmpty || undefined,
                    systemPrompt: formData.systemPrompt || undefined,
                    ...(formData.type === "schedule" &&
                        (formData.timezoneMode === "follow" ? { timezoneMode: "follow" as const } : { timezone: formData.timezone.trim() })),
                    type: formData.type,
                    // A provider sends its event and the server compiles the filters and the scheme; a custom trigger sends its own.
                    ...webhookCreateArgs(formData.type, formData.webhook),
                    workflow: workflowFromForm(formData.workflow),
                },
                {
                    onError: (error) => toast.error(error.message || t`Failed to create trigger`),
                    onSuccess: (data) => {
                        toast.success(t`Trigger created`);
                        setShowCreateForm(false);
                        setFormData(EMPTY_FORM);
                        void refetch();

                        if (data.webhookSecret) showWebhookSecret({ id: String(data.triggerId), name: formData.name, secret: data.webhookSecret });
                    },
                },
            );

        withZoneSaved(formData, send);
    }, [createTrigger, formData, refetch, showWebhookSecret, t, withZoneSaved]);

    const handleUpdate = useCallback(() => {
        if (!editingTriggerId || !editFormData.name.trim()) return;

        // A stored row may carry a flag its type cannot have (the switches are hidden there): send it as off, which the backend accepts and clears.
        const { botComputer, quietWhenEmpty } = withBotOptions(editFormData);

        const send = () =>
            updateTrigger(
                {
                    // `null` clears the bot; the form always carries the row's current botId, so this is never "leave unchanged".
                    botComputer,
                    botId: editFormData.botId || null,
                    // `null` turns the trigger back to an agent of ours; the form always carries the stored choice.
                    computerAgent: editFormData.isOnComputer ? editFormData.computer : null,
                    cronExpression: editFormData.type === "schedule" ? editFormData.cronExpression : undefined,
                    description: editFormData.description || undefined,
                    // The server compares it with the stored one: watching something else starts over with a new baseline.
                    eventSource: editFormData.type === "event" ? eventSourceFromForm(editFormData.event) : undefined,
                    // The whole set replaces the stored one; an empty set clears it.
                    filters: editFormData.type === "webhook" ? webhookUpdateFilters(editFormData.webhook) : undefined,
                    // The form always carries the stored template, so an empty one is a deliberate clear.
                    inputTemplate: editFormData.inputTemplate,
                    model: editFormData.model || undefined,
                    name: editFormData.name,
                    // `null` switches the check off and forgets where it last looked; the form always carries the stored option.
                    precheck: editFormData.type === "schedule" ? (precheckFromForm(editFormData.precheck) ?? null) : undefined,
                    quietWhenEmpty,
                    systemPrompt: editFormData.systemPrompt || undefined,
                    ...(editFormData.type === "schedule" && zoneChange(editFormData, editStart)),
                    triggerId: editingTriggerId,
                    // `null` turns the trigger back to its agent; the form always carries the stored choice.
                    workflow: workflowFromForm(editFormData.workflow) ?? null,
                },
                {
                    onError: (error) => toast.error(error.message || t`Failed to update trigger`),
                    onSuccess: () => {
                        toast.success(t`Trigger updated`);
                        setEditingTriggerId(null);
                        void refetch();
                    },
                },
            );

        withZoneSaved(editFormData, send);
    }, [editingTriggerId, editFormData, editStart, updateTrigger, refetch, t, withZoneSaved]);

    const handleToggleEnabled = useCallback(
        (triggerId: Id<"triggers">, enabled: boolean) => {
            setTriggerEnabled(
                { enabled, triggerId },
                {
                    onError: (error) => toast.error(error.message || t`Failed to update trigger`),
                    onSuccess: () => {
                        toast.success(enabled ? t`Trigger enabled` : t`Trigger disabled`);
                        void refetch();
                    },
                },
            );
        },
        [setTriggerEnabled, refetch, t],
    );

    const handleConfirmDelete = useCallback(() => {
        if (!deletingTrigger) return;

        const triggerId = deletingTrigger._id;

        deleteTrigger(
            { triggerId },
            {
                onError: () => toast.error(t`Failed to delete trigger`),
                onSuccess: () => {
                    toast.success(t`Trigger deleted`);
                    setDeletingTrigger(null);

                    if (expandedTriggerId === triggerId) setExpandedTriggerId(null);

                    if (editingTriggerId === triggerId) setEditingTriggerId(null);

                    void refetch();
                },
            },
        );
    }, [deleteTrigger, deletingTrigger, refetch, expandedTriggerId, editingTriggerId, t]);

    const handleConfirmRotate = useCallback(
        (keepOldFor24h: boolean) => {
            if (!rotatingTrigger) return;

            rotateSecret(
                { keepOldFor24h, triggerId: rotatingTrigger._id },
                {
                    onError: () => toast.error(t`Failed to rotate the secret`),
                    onSuccess: (data) => {
                        toast.success(t`Secret rotated`);
                        setRotatingTrigger(null);
                        showWebhookSecret({ id: rotatingTrigger._id, name: rotatingTrigger.name, secret: data.webhookSecret });
                        void refetch();
                    },
                },
            );
        },
        [rotateSecret, rotatingTrigger, refetch, showWebhookSecret, t],
    );

    const handleCopyWebhookSecret = useCallback(
        async (secret: string) => {
            try {
                await navigator.clipboard.writeText(secret);
                toast.success(t`Webhook secret copied to clipboard`);
            } catch {
                toast.error(t`Could not copy the secret. Select it and copy it manually.`);
            }
        },
        [t],
    );

    const handleTestRun = useCallback(
        async (triggerId: Id<"triggers">) => {
            setTestRunning(triggerId);

            try {
                await testRunAction({ triggerId });
                toast.success(t`Test run scheduled — check your chats for the result`);
                void refetch();
            } catch {
                toast.error(t`Failed to start test run`);
            } finally {
                setTestRunning(null);
            }
        },
        [testRunAction, refetch, t],
    );

    const startEditing = useCallback((trigger: TriggerRow) => {
        // A schedule stored without a zone runs in UTC, not in the browser's zone.
        const zone = trigger.timezone ?? "UTC";

        setEditingTriggerId(trigger._id);
        setEditStart({ timezone: zone, timezoneMode: trigger.timezoneMode ?? "fixed" });
        setEditFormData({
            botComputer: trigger.botComputer,
            botId: trigger.botId ?? "",
            computer: trigger.computerAgent ? computerChoiceOf(trigger.computerAgent) : undefined,
            cronExpression: trigger.cronExpression ?? "0 8 * * *",
            description: trigger.description ?? "",
            event: eventFormFromSource(trigger.eventSource),
            inputTemplate: trigger.inputTemplate ?? "",
            isOnComputer: trigger.computerAgent !== null,
            model: trigger.model,
            name: trigger.name,
            precheck: precheckFormFromRow(trigger.precheck),
            quietWhenEmpty: trigger.quietWhenEmpty,
            systemPrompt: trigger.systemPrompt ?? "",
            timezone: zone,
            timezoneMode: trigger.timezoneMode ?? "fixed",
            type: trigger.type as TriggerType,
            workflow: { inputs: trigger.workflow?.inputs ?? {}, projectId: trigger.workflow?.projectId ?? "" },
            // A stored trigger keeps its own filters and scheme; the provider it came from is not stored.
            webhook: {
                filters: trigger.filters.map((filter) => {
                    return { op: filter.op, path: filter.path, value: filter.value ?? "" };
                }),
                provider: "custom",
                scheme: trigger.webhookSignatureScheme ?? "timestamped",
            },
        });
    }, []);

    const handleCopyWebhookUrl = useCallback(
        (triggerId: string) => {
            const url = `${env.VITE_LUNORA_URL}/triggers/webhook/${triggerId}`;

            void navigator.clipboard.writeText(url);
            toast.success(t`Webhook URL copied to clipboard`);
        },
        [t],
    );

    if (isLoading) {
        return (
            <div className="flex items-center gap-2 py-8">
                <CircleNotchIcon className="text-muted-foreground size-4 animate-spin" />
                <span className="text-muted-foreground text-sm">{t`Loading triggers...`}</span>
            </div>
        );
    }

    return (
        <div className="space-y-8">
            {/* Create Form */}
            {showCreateForm && (
                <TriggerForm
                    formData={formData}
                    isPending={createMutation.isPending}
                    onCancel={() => {
                        setShowCreateForm(false);
                        setFormData(EMPTY_FORM);
                    }}
                    onChange={setFormData}
                    onSubmit={handleCreate}
                    title={t`Create trigger`}
                />
            )}

            {shownWebhookSecrets.map((shown) => (
                <SettingsCard
                    description={t`Copy this secret now and store it with your webhook sender. It will not be shown again.`}
                    key={shown.id}
                    title={t`Webhook secret for "${shown.name}"`}
                >
                    <div className="flex items-center gap-2 py-3">
                        <code className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1 font-mono text-xs select-all">
                            <Private label={t`Secret`}>{shown.secret}</Private>
                        </code>
                        <Button
                            onClick={() => {
                                void handleCopyWebhookSecret(shown.secret);
                            }}
                            size="sm"
                            variant="outline"
                        >
                            <CopyIcon aria-hidden="true" className="mr-1.5 size-3" />
                            {t`Copy`}
                        </Button>
                        <Button aria-label={t`Dismiss webhook secret`} onClick={() => dismissWebhookSecret(shown.id)} size="sm" variant="ghost">
                            <XIcon aria-hidden="true" className="size-4" />
                        </Button>
                    </div>
                </SettingsCard>
            ))}

            {/* Trigger List */}
            <SettingsCard
                action={showCreateForm ? undefined : () => setShowCreateForm(true)}
                actionLabel={
                    showCreateForm ? undefined : (
                        <>
                            <PlusIcon aria-hidden="true" className="mr-1.5 size-4" />
                            {t`New trigger`}
                        </>
                    )
                }
                description={t`Automate agent execution on schedules, webhooks or events`}
                title={t`Triggers`}
            >
                {triggers && triggers.length > 0 ? (
                    <>
                        {(
                            triggers.map((trigger) => {
                                return { ...trigger, _id: trigger._id as Id<"triggers"> };
                            }) as TriggerRow[]
                        ).map((trigger) => {
                            const isEditing = editingTriggerId === trigger._id;

                            if (isEditing) {
                                return (
                                    <TriggerForm
                                        delivery={{ triggerId: trigger._id, value: trigger.deliverTo }}
                                        formData={editFormData}
                                        inline
                                        isExisting
                                        isPending={updateMutation.isPending}
                                        key={trigger._id}
                                        onCancel={() => setEditingTriggerId(null)}
                                        onChange={setEditFormData}
                                        onSubmit={handleUpdate}
                                        savedComputer={trigger.computerAgent}
                                        title={t`Edit trigger`}
                                    />
                                );
                            }

                            const isExpanded = expandedTriggerId === trigger._id;
                            const runCount = trigger.triggerCount;
                            const lastRunAt = trigger.lastTriggeredAt ? formatDateTime(trigger.lastTriggeredAt, i18n.locale) : null;

                            return (
                                <div className="border-border/50 @container/settings-row py-3 not-first:border-t" key={trigger._id}>
                                    <div className="flex flex-col gap-3 @lg/settings-row:grid @lg/settings-row:grid-cols-[minmax(0,1fr)_auto] @lg/settings-row:items-start @lg/settings-row:gap-8">
                                        <div className="min-w-0">
                                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                                <CardHeading className="min-w-0 font-medium break-words">{trigger.name}</CardHeading>
                                                <TriggerTypeBadge type={trigger.type} />
                                                {trigger.enabled ? (
                                                    <Badge variant="default">{t`Active`}</Badge>
                                                ) : (
                                                    <Badge variant="secondary">{t`Disabled`}</Badge>
                                                )}
                                            </div>
                                            {trigger.description && <p className="text-muted-foreground mt-0.5 text-sm">{trigger.description}</p>}
                                            {trigger.createdBy === "agent" && (
                                                <p className="text-muted-foreground mt-0.5 text-xs">{t`Set up by the assistant, with your approval`}</p>
                                            )}

                                            <div className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                                                {trigger.cronExpression && (
                                                    <span className="flex items-center gap-1">
                                                        <ClockIcon aria-hidden="true" className="size-3" />
                                                        {trigger.cronExpression}
                                                        {` (${trigger.timezone ?? "UTC"})`}
                                                        {trigger.timezoneMode === "follow" && ` · ${t`follows your time zone`}`}
                                                    </span>
                                                )}
                                                {trigger.computerAgent && (
                                                    <span className="flex items-center gap-1">
                                                        <LaptopIcon aria-hidden="true" className="size-3 shrink-0" />
                                                        <span className="min-w-0 break-words">
                                                            {trigger.computerAgent.agentLabel} · {trigger.computerAgent.folderLabel} ·{" "}
                                                            {trigger.computerAgent.deviceName}
                                                        </span>
                                                    </span>
                                                )}
                                                {trigger.eventSource && (
                                                    <span className="flex items-center gap-1">
                                                        <LightningIcon aria-hidden="true" className="size-3" />
                                                        {describeEventSource(trigger.eventSource)}
                                                    </span>
                                                )}
                                                {trigger.eventStatus?.checkedAt ? (
                                                    <span
                                                        suppressHydrationWarning
                                                    >{t`Checked: ${formatDateTime(trigger.eventStatus.checkedAt, i18n.locale)}`}</span>
                                                ) : null}
                                                <span>
                                                    <Trans>Runs: {runCount}</Trans>
                                                </span>
                                                {lastRunAt && (
                                                    <span suppressHydrationWarning>
                                                        <Trans>Last: {lastRunAt}</Trans>
                                                    </span>
                                                )}
                                            </div>

                                            {/* Webhook URL display */}
                                            {trigger.type === "webhook" && (
                                                <div className="mt-2 flex min-w-0 items-center gap-1.5">
                                                    <code
                                                        className="bg-muted min-w-0 truncate rounded px-1.5 py-0.5 text-xs"
                                                        title={`${env.VITE_LUNORA_URL}/triggers/webhook/${trigger._id}`}
                                                    >
                                                        {env.VITE_LUNORA_URL}/triggers/webhook/{trigger._id}
                                                    </code>
                                                    <button
                                                        aria-label={t`Copy webhook URL`}
                                                        className="text-muted-foreground hover:text-foreground shrink-0 transition-colors"
                                                        onClick={() => handleCopyWebhookUrl(trigger._id)}
                                                        type="button"
                                                    >
                                                        <CopyIcon className="size-3" />
                                                    </button>
                                                </div>
                                            )}
                                            {trigger.type === "webhook" && trigger.webhookPreviousSecretExpiresAt !== null && (
                                                <p className="text-muted-foreground mt-1 text-xs">
                                                    {t`The previous secret is still accepted until ${formatDateTime(trigger.webhookPreviousSecretExpiresAt, i18n.locale)}.`}
                                                </p>
                                            )}
                                            {trigger.type === "webhook" && (
                                                <div className="text-xs">
                                                    <WebhookSigningInstructions scheme={trigger.webhookSignatureScheme ?? "timestamped"} />
                                                </div>
                                            )}

                                            {trigger.lastError && (
                                                <div className="text-destructive mt-2 flex items-start gap-1.5 text-xs">
                                                    <WarningIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                                                    <span className="line-clamp-2">{trigger.lastError}</span>
                                                </div>
                                            )}
                                        </div>

                                        <div className="flex flex-wrap items-center gap-1">
                                            {/* Test run */}
                                            <Button
                                                aria-label={t`Test run trigger`}
                                                disabled={testRunning === trigger._id}
                                                onClick={() => {
                                                    void handleTestRun(trigger._id);
                                                }}
                                                size="sm"
                                                variant="ghost"
                                            >
                                                {testRunning === trigger._id ? (
                                                    <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                                                ) : (
                                                    <PlayIcon aria-hidden="true" className="size-4" />
                                                )}
                                            </Button>

                                            {/* Edit */}
                                            <Button aria-label={t`Edit trigger`} onClick={() => startEditing(trigger)} size="sm" variant="ghost">
                                                <PencilSimpleIcon aria-hidden="true" className="size-4" />
                                            </Button>

                                            {/* Enable/disable */}
                                            <Switch
                                                aria-label={trigger.enabled ? t`Disable trigger` : t`Enable trigger`}
                                                checked={trigger.enabled}
                                                disabled={enableMutation.isPending}
                                                onCheckedChange={(checked: boolean) => handleToggleEnabled(trigger._id, checked)}
                                                size="sm"
                                            />

                                            {/* Rotate the webhook secret */}
                                            {trigger.type === "webhook" && (
                                                <Button
                                                    aria-label={t`Rotate webhook secret`}
                                                    onClick={() => setRotatingTrigger(trigger)}
                                                    size="sm"
                                                    variant="ghost"
                                                >
                                                    <KeyIcon aria-hidden="true" className="size-4" />
                                                </Button>
                                            )}

                                            {/* Delete */}
                                            <Button
                                                aria-label={t`Delete trigger`}
                                                disabled={deleteMutation.isPending}
                                                onClick={() => setDeletingTrigger(trigger)}
                                                size="sm"
                                                variant="ghost"
                                            >
                                                <TrashIcon aria-hidden="true" className="text-destructive size-4" />
                                            </Button>
                                        </div>
                                    </div>

                                    {/* Expandable execution history */}
                                    <button
                                        className="text-muted-foreground hover:text-foreground mt-3 flex w-full items-center gap-1 border-t pt-3 text-xs transition-colors"
                                        onClick={() => setExpandedTriggerId(isExpanded ? null : trigger._id)}
                                        type="button"
                                    >
                                        {isExpanded ? (
                                            <CaretDownIcon aria-hidden="true" className="size-3" />
                                        ) : (
                                            <CaretRightIcon aria-hidden="true" className="size-3" />
                                        )}
                                        {t`Execution history`}
                                    </button>

                                    {isExpanded && (
                                        <div className="mt-2 space-y-1.5">
                                            {executionsLoading && (
                                                <div className="flex items-center gap-2 py-2">
                                                    <CircleNotchIcon className="text-muted-foreground size-3 animate-spin" />
                                                    <span className="text-muted-foreground text-xs">{t`Loading...`}</span>
                                                </div>
                                            )}
                                            {!executionsLoading &&
                                                executions &&
                                                executions.length > 0 &&
                                                executions.map((exec: TriggerExecutionRow) => (
                                                    <div className="bg-muted/50 space-y-1.5 rounded-md px-3 py-2 text-xs" key={exec._id}>
                                                        <div className="flex items-center justify-between">
                                                            <div className="flex items-center gap-2">
                                                                <ExecutionStatusIcon status={shownStatusOf(exec)} />
                                                                <span className="capitalize">{executionStatusLabel(shownStatusOf(exec))}</span>
                                                                <span className="text-muted-foreground" suppressHydrationWarning>
                                                                    {formatDateTime(exec.startedAt, i18n.locale)}
                                                                </span>
                                                                {exec.completedAt && (
                                                                    <span className="text-muted-foreground">
                                                                        ({Math.round((exec.completedAt - exec.startedAt) / 1000)}s)
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="flex items-center gap-2">
                                                                {exec.error && exec.computer === null && trigger.computerAgent === null && (
                                                                    <span
                                                                        className={`max-w-[200px] truncate ${exec.status === "filtered" ? "text-muted-foreground" : "text-destructive"}`}
                                                                        title={exec.error}
                                                                    >
                                                                        {exec.error}
                                                                    </span>
                                                                )}
                                                                {exec.threadId && (
                                                                    <a
                                                                        className="text-primary-text flex items-center gap-0.5 hover:underline"
                                                                        href={`/chat/${exec.threadId}`}
                                                                    >
                                                                        <ArrowSquareOutIcon aria-hidden="true" className="size-3" />
                                                                        {t`Chat`}
                                                                    </a>
                                                                )}
                                                                {exec.workflowExecutionId && trigger.workflow && (
                                                                    <a
                                                                        className="text-primary-text flex items-center gap-0.5 hover:underline"
                                                                        href={`/workflow/${trigger.workflow.projectId}/runs/${exec.workflowExecutionId}`}
                                                                    >
                                                                        <ArrowSquareOutIcon aria-hidden="true" className="size-3" />
                                                                        {t`Workflow run`}
                                                                    </a>
                                                                )}
                                                            </div>
                                                        </div>
                                                        {exec.computer && (
                                                            <TriggerRunComputer computer={exec.computer} error={exec.error} status={exec.status} />
                                                        )}
                                                        {/* Of one the computer could not take: why, and what to do about it. */}
                                                        {exec.error && exec.computer === null && trigger.computerAgent && (
                                                            <p className="text-muted-foreground break-words">{exec.error}</p>
                                                        )}
                                                        {exec.prompt && (
                                                            <details className="text-muted-foreground">
                                                                <summary className="flex min-h-11 min-w-11 cursor-pointer items-center hover:underline">{t`Prompt`}</summary>
                                                                <pre className="mt-1 max-h-48 overflow-auto font-mono text-xs break-words whitespace-pre-wrap">
                                                                    {exec.prompt}
                                                                </pre>
                                                            </details>
                                                        )}
                                                    </div>
                                                ))}
                                            {!executionsLoading && !(executions && executions.length > 0) && (
                                                <p className="text-muted-foreground py-2 text-xs">{t`No executions yet`}</p>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </>
                ) : (
                    !showCreateForm && (
                        <div className="flex flex-col items-center justify-center py-8 text-center">
                            <LightningIcon aria-hidden="true" className="text-muted-foreground mb-3 size-8 opacity-40" />
                            <CardHeading className="text-sm font-medium">{t`No triggers yet`}</CardHeading>
                            <p className="text-muted-foreground mt-1 max-w-sm text-xs">
                                {t`Create your first trigger to automate agent execution on a schedule or via webhooks.`}
                            </p>
                        </div>
                    )
                )}
            </SettingsCard>

            <SettingsCard title={t`How triggers work`}>
                <div className="text-muted-foreground space-y-3 py-3 text-sm">
                    <div className="flex items-start gap-2">
                        <CalendarBlankIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                        <div>
                            <Trans>
                                <span className="text-foreground font-medium">Schedule</span> — Run on a cron schedule (e.g., daily at 8 AM). Uses standard
                                5-field cron expressions.
                            </Trans>
                        </div>
                    </div>
                    <div className="flex items-start gap-2">
                        <GlobeIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                        <div>
                            <Trans>
                                <span className="text-foreground font-medium">Webhook</span> — Receive HTTP POST requests from external services (Stripe,
                                GitHub, Zapier). Requests are signed with a timestamped HMAC and replays are rejected.
                            </Trans>
                        </div>
                    </div>
                    <p className="border-t pt-3 text-xs">
                        <Trans>Each trigger creates a new chat, and your agent may take up to 25 steps in it. Results are visible in your chat list.</Trans>
                    </p>
                </div>
            </SettingsCard>

            <RotateWebhookSecretDialog
                loading={rotateMutation.isPending}
                name={rotatingTrigger?.name ?? ""}
                onConfirm={handleConfirmRotate}
                onOpenChange={(open) => !open && !rotateMutation.isPending && setRotatingTrigger(null)}
                open={rotatingTrigger !== null}
            />

            <ConfirmDialog
                confirmLabel={t`Delete`}
                description={t`The trigger stops running and its execution history is removed. This cannot be undone.`}
                destructive
                loading={deleteMutation.isPending}
                onConfirm={handleConfirmDelete}
                onOpenChange={(open) => !open && !deleteMutation.isPending && setDeletingTrigger(null)}
                open={deletingTrigger !== null}
                title={deletingTrigger ? t`Delete "${deletingTrigger.name}"?` : t`Delete trigger?`}
            />
        </div>
    );
};

export default TriggerSettings;
