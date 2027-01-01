"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import type { OrganizationPolicy, PolicyListWarning } from "@neore/ai/organization-policy";
import { CLAUDE_PROVIDER, EMBEDDING_MODEL_ID, MAX_THREAD_MODES, PERMISSION_CAPS, RERANK_MODEL_ID, WORKERS_AI_PROVIDER } from "@neore/ai/organization-policy";
import { Alert, AlertDescription, AlertTitle } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Skeleton } from "@neore/ui/components/skeleton";
import { StatusMessage } from "@neore/ui/components/status-message";
import { Switch } from "@neore/ui/components/switch";
import { Textarea } from "@neore/ui/components/textarea";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useState } from "react";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { useCRPC } from "@/lib/lunora/crpc";

import type { PolicyDraft, SettingChoice } from "../../lib/organization-policy-form";
import {
    draftModelProblems,
    draftToPolicy,
    draftWarnings,
    isDraftDirty,
    MANAGED_SETTING_KEYS,
    parseIdList,
    policyDocument,
    policyRestrictsNothing,
    policyToDraft,
    providerOptions,
    SETTING_CHOICES,
} from "../../lib/organization-policy-form";
import OrganizationPolicyDocumentDialog from "./organization-policy-document-dialog";

/** The policy is a `.global()` row written from other shards: read again each minute and on focus, as `useEffectiveSetting` reads it. */
const POLICY_REFRESH_MS = 60_000;

/** The policy as this screen loaded it: the base every save builds on, and the revision a save must still find. */
interface Loaded {
    /** When the answer behind this was read. A newer answer with another revision means the policy changed since. */
    loadedAt: number;
    organizationId: string;
    policy: OrganizationPolicy | null;
    /** `0`: no policy was stored. */
    revision: number;
    /** The stored policy no longer parses: `policy` is `null`, and a save replaces it over `revision`. */
    unreadable: boolean;
}

type PolicyAnswer = { organizationId: string | null; policy: OrganizationPolicy | null; revision?: number; unreadable?: boolean };

const loadedFrom = (answer: PolicyAnswer, organizationId: string, loadedAt: number): Loaded => {
    return { loadedAt, organizationId, policy: answer.policy, revision: answer.revision ?? 0, unreadable: answer.unreadable === true };
};

interface SaveError {
    code: string | undefined;
    message: string;
}

/** What a failed save says: the server's own message (its validation error is what the owner needs), and its code. */
const saveErrorOf = (error: unknown, fallback: string): SaveError => {
    const { code, message } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; message?: unknown };

    return {
        code: typeof code === "string" ? code : undefined,
        message: typeof message === "string" && message !== "" ? message : fallback,
    };
};

interface Option<Value extends string> {
    label: string;
    value: Value;
}

interface ChoiceSelectProperties<Value extends string> {
    disabled: boolean;
    id: string;
    onChange: (value: Value) => void;
    options: ReadonlyArray<Option<Value>>;
    value: Value;
}

const ChoiceSelect = <Value extends string>({ disabled, id, onChange, options, value }: ChoiceSelectProperties<Value>) => (
    <Select<Value> disabled={disabled} items={[...options]} onValueChange={(next) => onChange(next as Value)} value={value}>
        <SelectTrigger aria-labelledby={id} className="w-72 max-w-full">
            <SelectValue />
        </SelectTrigger>
        <SelectContent>
            {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                    {option.label}
                </SelectItem>
            ))}
        </SelectContent>
    </Select>
);

interface EditorProperties extends Omit<SettingsCardProperties, "action" | "actionLabel" | "children" | "description" | "title"> {
    canEdit: boolean;
    /** The policy the server holds now, which may differ from `loaded`. */
    latest: Loaded;
    loaded: Loaded;
    onLoaded: (next: Loaded) => void;
    /** Asks the server for the policy again and answers what it holds. */
    onRefresh: () => Promise<Loaded | undefined>;
}

const OrganizationPolicyEditor = ({ canEdit, className, classNames, latest, loaded, onLoaded, onRefresh, ...properties }: EditorProperties) => {
    const { toast } = useAuth();
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const ids = useId();
    // What the draft builds on: the loaded policy, until a document from the JSON dialog takes its place.
    const [base, setBase] = useState(loaded.policy);
    const [draft, setDraft] = useState<PolicyDraft>(() => policyToDraft(loaded.policy));
    const [documentOpen, setDocumentOpen] = useState(false);
    const [saveError, setSaveError] = useState<SaveError | null>(null);
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [reloading, setReloading] = useState(false);
    const [reloadFailed, setReloadFailed] = useState(false);
    const mutation = useMutation(crpc.auth.organization_policy.setOrganizationPolicy.mutationOptions());

    // A save builds on the draft as it was submitted: an edit made while it is pending would be dropped when the answer installs the saved
    // policy, so nothing is editable until the answer is in.
    const editable = canEdit && !mutation.isPending;
    const dirty = isDraftDirty(loaded.policy, draft, base);
    const warnings = draftWarnings(base, draft);
    // Any other revision than the one this page built on, lower included (a policy removed or replaced meanwhile). An answer read
    // before this page last saved says nothing about it.
    const behind = latest.loadedAt >= loaded.loadedAt && latest.revision !== loaded.revision;
    const problems = draftModelProblems(base, draft);
    const conflict = saveError?.code === "CONFLICT";
    const policyId = (suffix: string) => `${ids}-${suffix}`;

    // Nothing of the person's is lost by moving to a newer policy while the form is untouched, so it follows without asking. An open
    // document is theirs too: it stays, and the banner says what changed once it is in the form.
    useEffect(() => {
        if (behind && !dirty && !documentOpen) {
            onLoaded(latest);
        }
    }, [behind, dirty, documentOpen, latest, onLoaded]);

    const update = (patch: Partial<PolicyDraft>) => {
        setDraft((previous) => {
            return { ...previous, ...patch };
        });
    };

    const save = () => {
        const policy = draftToPolicy(base, draft);

        setSaveError(null);
        mutation.mutate(
            { document: policyDocument(policy), expectedRevision: loaded.revision, organizationId: loaded.organizationId },
            {
                onError: (error) => {
                    const failure = saveErrorOf(error, t`The policy could not be saved.`);

                    setSaveError(failure);

                    if (failure.code === "CONFLICT") {
                        // Ask for what is there now, so the banner can offer it; the person's edits stay as they are.
                        void queryClient.invalidateQueries({ queryKey: crpc.auth.organization_policy.getOrganizationPolicy.queryKey({}) });
                    }
                },
                onSuccess: ({ revision }) => {
                    toast({ message: t`Organization policy saved`, variant: "success" });
                    void queryClient.invalidateQueries({ queryKey: crpc.auth.organization_policy.getOrganizationPolicy.queryKey({}) });
                    // This page sends analytics by it too (`hooks/use-posthog-identity.ts`).
                    void queryClient.invalidateQueries({ queryKey: crpc.auth.organization_policy.getTelemetryPolicy.queryKey({}) });
                    onLoaded({ loadedAt: Date.now(), organizationId: loaded.organizationId, policy, revision, unreadable: false });
                },
            },
        );
    };

    const loadLatest = async () => {
        setReloading(true);
        setReloadFailed(false);

        const next = await onRefresh();

        setReloading(false);

        if (next) {
            setSaveError(null);
            onLoaded(next);
        } else {
            setReloadFailed(true);
        }
    };

    const capLabels = {
        ask: t`Ask: a person approves each tool call`,
        auto: t`Auto: tools may run without asking`,
        off: t`Off: no tool calls`,
    } as const;
    const modeLabels = { auto: t`Auto: up to automatic approvals`, supervised: t`Supervised: a person at every step` } as const;
    const permissionCapOptions: Option<PolicyDraft["permissionCap"]>[] = [
        { label: t`No cap`, value: "" },
        ...PERMISSION_CAPS.map((cap) => {
            return { label: capLabels[cap], value: cap };
        }),
    ];
    const modeOptions: Option<PolicyDraft["maxThreadMode"]>[] = [
        { label: t`No ceiling`, value: "" },
        ...MAX_THREAD_MODES.map((mode) => {
            return { label: modeLabels[mode], value: mode };
        }),
    ];
    const choiceLabels: Record<SettingChoice, string> = {
        "default-off": t`Off by default`,
        "default-on": t`On by default`,
        "locked-off": t`Locked off`,
        "locked-on": t`Locked on`,
        unmanaged: t`Not managed`,
    };
    const choiceOptions = SETTING_CHOICES.map((choice) => {
        return { label: choiceLabels[choice], value: choice };
    });
    const settingLabels: Record<string, { description: string; title: string }> = {
        autoApproveLowRisk: {
            description: t`Whether a short model check may approve low-risk tool calls.`,
            title: t`Let a quick check approve low-risk calls`,
        },
        memoryEnabled: { description: t`Whether chats read and write memory.`, title: t`Enable memory` },
        resumeInterruptedRuns: { description: t`Whether a reply cut off by an update or an outage continues.`, title: t`Continue interrupted replies` },
        sensitiveTermsInMedia: {
            description: t`Whether sensitive terms are replaced by placeholders in media prompts.`,
            title: t`Keep sensitive terms out of image, video, music and speech`,
        },
        threadSummariesEnabled: { description: t`Whether long chats that sit idle are summarised.`, title: t`Summarise long chats` },
    };

    const addSearchModels = () => {
        const missing = [EMBEDDING_MODEL_ID, RERANK_MODEL_ID].filter((id) => !parseIdList(draft.modelsText).includes(id));

        update({ modelsText: [...parseIdList(draft.modelsText), ...missing].join("\n") });
    };

    const addSearchProvider = () => {
        update({ providers: [...draft.providers, WORKERS_AI_PROVIDER] });
    };

    const warningText = (warning: PolicyListWarning): string => {
        switch (warning) {
            case "embedding-model-missing": {
                return t`The model list does not include ${EMBEDDING_MODEL_ID}, the search embedding model. Memory and knowledge search falls back to keywords.`;
            }
            case "rerank-model-missing": {
                return t`The model list does not include ${RERANK_MODEL_ID}, the search reranker. Search results are not reranked.`;
            }
            default: {
                return t`The provider list does not include ${WORKERS_AI_PROVIDER}, which serves ${EMBEDDING_MODEL_ID} and ${RERANK_MODEL_ID}. Search falls back to keywords.`;
            }
        }
    };

    const unknownIds = problems.unknownModels.join(", ");
    const noUsableText = t`No chat model would be usable: no id on the lists is a chat model from an allowed provider, so members could not chat.`;
    const unknownText = t`Not a known model: ${unknownIds}. An id that no model has allows nothing.`;
    // Saving over a stored policy that cannot be read replaces what it held, which cannot be shown or compared: always asked.
    const replacesUnreadableText = t`This replaces the whole stored policy. What it held cannot be shown, so it cannot be compared with the new one.`;
    const noLimitsText = t`The new policy sets no limits, so members will have no limits.`;
    const confirmReasons = [
        ...(loaded.unreadable ? [replacesUnreadableText] : []),
        ...(loaded.unreadable && policyRestrictsNothing(draftToPolicy(base, draft)) ? [noLimitsText] : []),
        ...warnings.map((warning) => warningText(warning)),
        ...(problems.noUsableChatModel ? [noUsableText] : []),
        ...(problems.unknownModels.length > 0 ? [unknownText] : []),
    ];
    const requestSave = () => {
        if (confirmReasons.length > 0) {
            setConfirmOpen(true);

            return;
        }

        save();
    };

    const modelsWarnings = warnings.filter((warning) => warning !== "workers-ai-provider-missing");
    const providerWarnings = warnings.filter((warning) => warning === "workers-ai-provider-missing");
    const modelsId = policyId("models");
    const providersId = policyId("providers");
    // What the lists point to while the warning is shown: a person in the field hears it, without a live region that would speak at every keystroke.
    const unknownId = `${modelsId}-unknown`;
    const modelsDescribedBy = [
        `${modelsId}-hint`,
        ...(problems.unknownModels.length > 0 ? [unknownId] : []),
        ...modelsWarnings.map((warning) => `${modelsId}-${warning}`),
    ].join(" ");
    const providersDescribedBy = providerWarnings.map((warning) => `${providersId}-${warning}`).join(" ");

    return (
        <>
            <SettingsCard
                action={canEdit ? requestSave : undefined}
                actionLabel={canEdit ? t`Save policy` : undefined}
                className={className}
                classNames={classNames}
                description={
                    canEdit
                        ? t`What members of this organization may use. These limits apply to everyone, you included.`
                        : t`What members of this organization may use. Only an organization owner can change it.`
                }
                disabled={!dirty && !loaded.unreadable}
                instructions={canEdit && dirty ? t`You have unsaved changes.` : undefined}
                isSubmitting={mutation.isPending}
                title={t`Organization policy`}
                {...properties}
            >
                {loaded.unreadable && (
                    <div className="py-3">
                        <Alert variant="destructive">
                            <AlertTitle>{t`The stored policy cannot be read`}</AlertTitle>
                            <AlertDescription>
                                {canEdit
                                    ? t`Runs treat this organization as restricted until it is replaced. Set the policy below and save to replace it.`
                                    : t`Runs treat this organization as restricted until an organization owner replaces it.`}{" "}
                                {t`Telemetry is off for every member until then.`}
                            </AlertDescription>
                        </Alert>
                    </div>
                )}

                {(conflict || (behind && dirty)) && (
                    <div className="py-3">
                        <Alert>
                            <AlertTitle>{t`The policy changed since you opened it`}</AlertTitle>
                            <AlertDescription>
                                <StatusMessage className="text-destructive pb-1">
                                    {reloadFailed && t`The current policy could not be loaded. Your edits are still here; try again.`}
                                </StatusMessage>
                                <p>{t`The stored policy changed after you opened this page. Nothing was overwritten, and a save is refused until you load the current policy. Your edits are still shown here; loading it replaces them.`}</p>
                                <Button
                                    className="mt-2"
                                    disabled={reloading || mutation.isPending}
                                    onClick={() => {
                                        void loadLatest();
                                    }}
                                    size="sm"
                                    type="button"
                                    variant="outline"
                                >
                                    {t`Load the current policy`}
                                </Button>
                            </AlertDescription>
                        </Alert>
                    </div>
                )}

                {!canEdit && loaded.policy === null && !loaded.unreadable && (
                    <p className="text-muted-foreground py-3 text-xs">{t`This organization has set no policy: members may use any model, provider and setting.`}</p>
                )}

                {(canEdit || loaded.policy !== null) && (
                    <>
                        <p className="text-muted-foreground py-3 text-xs leading-normal text-pretty">
                            <Trans>
                                A model list must include <code>{EMBEDDING_MODEL_ID}</code> and <code>{RERANK_MODEL_ID}</code>, and a provider list must include{" "}
                                <code>{WORKERS_AI_PROVIDER}</code>, or memory and knowledge search falls back to keywords. Claude models come through the{" "}
                                <code>{CLAUDE_PROVIDER}</code> provider.
                            </Trans>
                        </p>

                        {problems.noUsableChatModel && <p className="text-warning-foreground pb-3 text-xs">{noUsableText}</p>}

                        <SettingsRow
                            control={
                                <Switch
                                    aria-labelledby={`${modelsId}-title`}
                                    checked={draft.modelsEnabled}
                                    disabled={!editable}
                                    onCheckedChange={(checked) => update({ modelsEnabled: checked })}
                                />
                            }
                            description={t`When on, only these models run. Off: every model is allowed.`}
                            title={t`Allowed models`}
                            titleId={`${modelsId}-title`}
                        >
                            {draft.modelsEnabled && (
                                <div className="space-y-2">
                                    <Textarea
                                        aria-describedby={modelsDescribedBy}
                                        aria-label={t`Allowed model ids, one per line`}
                                        className="font-mono text-xs"
                                        onChange={(event) => update({ modelsText: event.target.value })}
                                        readOnly={!editable}
                                        rows={6}
                                        spellCheck={false}
                                        value={draft.modelsText}
                                    />
                                    <p className="text-muted-foreground text-xs" id={`${modelsId}-hint`}>
                                        {t`One model id per line.`}
                                    </p>
                                    {problems.unknownModels.length > 0 && (
                                        <p className="text-warning-foreground text-xs" id={unknownId}>
                                            {unknownText}
                                        </p>
                                    )}
                                    {modelsWarnings.map((warning) => (
                                        <p className="text-warning-foreground text-xs" id={`${modelsId}-${warning}`} key={warning}>
                                            {warningText(warning)}
                                        </p>
                                    ))}
                                    {canEdit && modelsWarnings.length > 0 && (
                                        <Button disabled={!editable} onClick={addSearchModels} size="sm" type="button" variant="outline">
                                            {t`Add the search models`}
                                        </Button>
                                    )}
                                </div>
                            )}
                        </SettingsRow>

                        <SettingsRow
                            control={
                                <Switch
                                    aria-labelledby={`${providersId}-title`}
                                    checked={draft.providersEnabled}
                                    disabled={!editable}
                                    onCheckedChange={(checked) => update({ providersEnabled: checked })}
                                />
                            }
                            description={t`When on, only models from these providers run. Off: every provider is allowed.`}
                            title={t`Allowed providers`}
                            titleId={`${providersId}-title`}
                        >
                            {draft.providersEnabled && (
                                <div className="space-y-2">
                                    <div
                                        aria-describedby={providersDescribedBy === "" ? undefined : providersDescribedBy}
                                        aria-labelledby={`${providersId}-title`}
                                        className="grid grid-cols-2 gap-2 @lg/settings-row:grid-cols-3"
                                        role="group"
                                    >
                                        {providerOptions(draft.providers).map((provider) => (
                                            <div className="flex items-center gap-2 text-xs" key={provider}>
                                                <Checkbox
                                                    checked={draft.providers.includes(provider)}
                                                    disabled={!editable}
                                                    id={`${providersId}-${provider}`}
                                                    onCheckedChange={(checked) =>
                                                        update({
                                                            providers: checked
                                                                ? [...draft.providers, provider]
                                                                : draft.providers.filter((id) => id !== provider),
                                                        })
                                                    }
                                                />
                                                <label htmlFor={`${providersId}-${provider}`}>
                                                    <code>{provider}</code>
                                                </label>
                                            </div>
                                        ))}
                                    </div>
                                    {providerWarnings.map((warning) => (
                                        <p className="text-warning-foreground text-xs" id={`${providersId}-${warning}`} key={warning}>
                                            {warningText(warning)}
                                        </p>
                                    ))}
                                    {canEdit && providerWarnings.length > 0 && (
                                        <Button disabled={!editable} onClick={addSearchProvider} size="sm" type="button" variant="outline">
                                            {t`Add ${WORKERS_AI_PROVIDER}`}
                                        </Button>
                                    )}
                                </div>
                            )}
                        </SettingsRow>

                        <SettingsRow
                            control={
                                <ChoiceSelect
                                    disabled={!editable}
                                    id={policyId("cap-title")}
                                    onChange={(permissionCap) => update({ permissionCap })}
                                    options={permissionCapOptions}
                                    value={draft.permissionCap}
                                />
                            }
                            description={t`The broadest tool mode any run in this organization may use.`}
                            title={t`Tool permission cap`}
                            titleId={policyId("cap-title")}
                        />

                        <SettingsRow
                            control={
                                <ChoiceSelect
                                    disabled={!editable}
                                    id={policyId("mode-title")}
                                    onChange={(maxThreadMode) => update({ maxThreadMode })}
                                    options={modeOptions}
                                    value={draft.maxThreadMode}
                                />
                            }
                            description={t`The broadest permission mode a member's chats may use. Under Supervised, nothing acts without a person at each step.`}
                            title={t`Chat mode ceiling`}
                            titleId={policyId("mode-title")}
                        />

                        {MANAGED_SETTING_KEYS.map((key) => (
                            <SettingsRow
                                control={
                                    <ChoiceSelect
                                        disabled={!editable}
                                        id={policyId(`${key}-title`)}
                                        onChange={(choice) => update({ settings: { ...draft.settings, [key]: choice } })}
                                        options={choiceOptions}
                                        value={draft.settings[key] ?? "unmanaged"}
                                    />
                                }
                                description={settingLabels[key]?.description}
                                key={key}
                                title={settingLabels[key]?.title ?? key}
                                titleId={policyId(`${key}-title`)}
                            />
                        ))}

                        <SettingsRow
                            control={
                                <Switch
                                    aria-labelledby={policyId("telemetry-title")}
                                    checked={draft.telemetryOff}
                                    disabled={!editable}
                                    onCheckedChange={(telemetryOff) => update({ telemetryOff })}
                                />
                            }
                            description={t`When on, no usage analytics, recordings or crash reports about what members do here are sent, whatever they chose themselves. Off: each member's own choice decides.`}
                            title={t`Turn telemetry off for members`}
                            titleId={policyId("telemetry-title")}
                        />

                        {canEdit && (
                            <SettingsRow
                                control={
                                    <Button disabled={!editable} onClick={() => setDocumentOpen(true)} size="sm" type="button" variant="outline">
                                        {t`Edit as JSON`}
                                    </Button>
                                }
                                description={t`Load the policy from a file, or copy it as text.`}
                                title={t`Policy document`}
                            />
                        )}
                    </>
                )}

                {saveError && !conflict && (
                    <div className="py-3">
                        <Alert variant="destructive">
                            <AlertTitle>{saveError.code === "BAD_REQUEST" ? t`The server did not accept this policy` : t`The policy was not saved`}</AlertTitle>
                            <AlertDescription>{saveError.message}</AlertDescription>
                        </Alert>
                    </div>
                )}
            </SettingsCard>

            <OrganizationPolicyDocumentDialog
                onApply={(policy) => {
                    setBase(policy);
                    setDraft(policyToDraft(policy));
                }}
                onOpenChange={setDocumentOpen}
                open={documentOpen}
                policy={draftToPolicy(base, draft)}
            />

            <ConfirmDialog
                confirmLabel={t`Save anyway`}
                description={confirmReasons.join(" ")}
                onConfirm={() => {
                    setConfirmOpen(false);
                    save();
                }}
                onOpenChange={setConfirmOpen}
                open={confirmOpen}
                title={t`Save this policy anyway?`}
            />
        </>
    );
};

const OrganizationPolicyCard = ({ className, classNames, ...properties }: SettingsCardProperties) => {
    const crpc = useCRPC();
    const { t } = useLingui();
    const { data: session } = useAuthSession();
    const { data: organization, refetch: refetchOrganization } = useAuthActiveOrganization();
    const userId = session?.user?.id ?? null;
    const organizationId = organization?.id ?? null;
    const options = crpc.auth.organization_policy.getOrganizationPolicy.queryOptions({});
    const {
        data: answer,
        dataUpdatedAt,
        isError,
        refetch,
    } = useQuery({
        ...options,
        enabled: organizationId !== null,
        queryKey: [...options.queryKey, userId, organizationId],
        refetchInterval: POLICY_REFRESH_MS,
        refetchOnWindowFocus: "always",
        staleTime: 0,
    });
    const [loaded, setLoaded] = useState<Loaded | null>(null);

    // The server answers for the session's active organization, which another tab may have switched since this one asked: an answer
    // for another space is no answer for this one, whatever it holds, and is never shown or saved over.
    const answeredForAnother = answer != null && answer.organizationId !== organizationId;
    const latest = answer != null && answer.organizationId === organizationId ? answer : undefined;
    const current = loaded !== null && loaded.organizationId === organizationId ? loaded : null;

    if (latest && organizationId !== null && current === null) {
        setLoaded(loadedFrom(latest, organizationId, dataUpdatedAt));
    }

    const refresh = useCallback(async (): Promise<Loaded | undefined> => {
        const result = await refetch();
        const next = result.data;

        // A failed refetch still carries the data it held before: that is no read of the current policy.
        if (!result.isError && next && next.organizationId === organizationId && organizationId !== null) {
            return loadedFrom(next, organizationId, result.dataUpdatedAt);
        }

        return undefined;
    }, [organizationId, refetch]);

    if (organizationId === null) {
        return null;
    }

    if (current === null || latest === undefined) {
        // The server answers for the session's active organization; this tab's lookup says another. Nothing is shown or saved until
        // the two agree, and the person is told why instead of waiting.
        if (answeredForAnother) {
            return (
                <SettingsCard
                    className={className}
                    classNames={classNames}
                    description={t`The active organization was changed in another tab, so this policy is not the one for the organization shown here.`}
                    title={t`Organization policy`}
                    {...properties}
                >
                    <div className="py-3">
                        <Button
                            onClick={() => {
                                void refetchOrganization?.();
                                void refetch();
                            }}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {t`Check again`}
                        </Button>
                    </div>
                </SettingsCard>
            );
        }

        if (isError) {
            return (
                <SettingsCard
                    className={className}
                    classNames={classNames}
                    description={t`The policy could not be read.`}
                    title={t`Organization policy`}
                    {...properties}
                >
                    <div className="py-3">
                        <Button
                            onClick={() => {
                                void refetch();
                            }}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {t`Try again`}
                        </Button>
                    </div>
                </SettingsCard>
            );
        }

        return (
            <SettingsCard className={className} classNames={classNames} isPending title={t`Organization policy`} {...properties}>
                <div aria-busy="true" className="space-y-3 py-3">
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-full" />
                </div>
            </SettingsCard>
        );
    }

    return (
        <OrganizationPolicyEditor
            canEdit={latest.canEdit === true}
            className={className}
            classNames={classNames}
            key={`${current.organizationId}:${current.revision}`}
            latest={loadedFrom(latest, current.organizationId, dataUpdatedAt)}
            loaded={current}
            onLoaded={setLoaded}
            onRefresh={refresh}
            {...properties}
        />
    );
};

export default OrganizationPolicyCard;
