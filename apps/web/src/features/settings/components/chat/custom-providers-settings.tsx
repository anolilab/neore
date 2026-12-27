"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { buildCustomModelId, LM_STUDIO_DEFAULT_BASE_URL, OLLAMA_DEFAULT_BASE_URL, validateLocalEndpointUrl } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Heading } from "@neore/ui/components/heading";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Switch } from "@neore/ui/components/switch";
import { Textarea } from "@neore/ui/components/textarea";
import {
    ArrowsClockwiseIcon,
    CheckCircleIcon,
    CircleNotchIcon,
    HardDriveIcon,
    HardDrivesIcon,
    PencilSimpleIcon,
    PlugChargingIcon,
    PlusIcon,
    SlidersHorizontalIcon,
    TrashIcon,
    WarningIcon,
    XIcon,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useCallback, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import LocalServerFinder from "@/features/local-models/components/local-server-finder";
import LocalSetupGuide from "@/features/local-models/components/local-setup-guide";
import OllamaModelManager from "@/features/local-models/components/ollama-model-manager";
import type { FoundServer } from "@/features/local-models/lib/find-local-servers";
import { listLocalModels } from "@/features/local-models/lib/local-client";
import { describeLocalError, diagnoseLocalError } from "@/features/local-models/lib/local-errors";
import { endpointKey } from "@/features/local-models/lib/network-servers";
import type { CustomProviderView } from "@/features/settings/lib/custom-models";
import { isNativeProviderView, parseModelListInput } from "@/features/settings/lib/custom-models";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

/** A compatible endpoint; provider-native accounts have their own card (`native-providers-settings.tsx`). */
type EndpointView = CustomProviderView & { type: "anthropic" | "local-browser" | "openai" };

type EndpointType = EndpointView["type"];

const isEndpointView = (provider: CustomProviderView): provider is EndpointView => !isNativeProviderView(provider);

interface FormState {
    apiKey: string;
    baseUrl: string;
    /** Set when editing; `undefined` = adding a new endpoint. */
    id?: string;
    /** The saved key should be deleted on save. */
    isClearingKey: boolean;
    leanTools: boolean;
    modelsText: string;
    name: string;
    supportsTools: boolean;
    type: EndpointType;
}

type ProbeState = { error: string; status: "error" } | { latencyMs: number; modelCount: number; status: "ok" } | { status: "idle" };

const EMPTY_FORM: FormState = {
    apiKey: "",
    baseUrl: "",
    isClearingKey: false,
    leanTools: false,
    modelsText: "",
    name: "",
    supportsTools: false,
    type: "openai",
};

const toForm = (provider: EndpointView): FormState => {
    return {
        apiKey: "",
        baseUrl: provider.baseUrl,
        id: provider.id,
        isClearingKey: false,
        leanTools: provider.leanTools,
        modelsText: provider.models.map((m) => m.id).join("\n"),
        name: provider.name,
        supportsTools: provider.supportsTools,
        type: provider.type,
    };
};

const URL_PLACEHOLDERS: Record<EndpointType, string> = {
    anthropic: "https://api.example.com/anthropic",
    "local-browser": OLLAMA_DEFAULT_BASE_URL,
    openai: "https://ollama.example.com/v1",
};

const errorMessage = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);

const CustomProvidersSettings: FC = () => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const formId = useId();
    const { data: allProviders = [], isLoading } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions({}));
    const providers = useMemo(() => allProviders.filter(isEndpointView), [allProviders]);
    const { mutateAsync: saveProvider } = useMutation(crpc.chat.custom_providers.saveCustomProvider.mutationOptions());
    const { isPending: isDeleting, mutateAsync: deleteProvider } = useMutation(crpc.chat.custom_providers.deleteCustomProvider.mutationOptions());
    const { data: preferences } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));
    const savedDefaultModels = preferences?.defaultModels as Record<string, string> | undefined;
    const { mutateAsync: updatePreferences } = useMutation(crpc.auth.functions.updateAIUserPreferences.mutationOptions());
    const probeAction = useAction(api.chat.custom_providers.probeCustomProvider);
    const { isPending: isProbing, mutateAsync: probe } = useMutation({ mutationFn: probeAction });

    const [form, setForm] = useState<FormState | null>(null);
    const [probeState, setProbeState] = useState<ProbeState>({ status: "idle" });
    const [isSaving, setIsSaving] = useState(false);
    const [deleting, setDeleting] = useState<CustomProviderView | null>(null);
    /** The local endpoint whose Ollama model manager is open. */
    const [managingId, setManagingId] = useState<string | null>(null);
    const [isProbingLocal, setIsProbingLocal] = useState(false);
    const isTesting = isProbing || isProbingLocal;

    const editing = form?.id ? providers.find((p) => p.id === form.id) : undefined;
    const hasSavedKey = Boolean(editing?.hasApiKey) && !form?.isClearingKey;

    const closeForm = useCallback(() => {
        setForm(null);
        setProbeState({ status: "idle" });
    }, []);

    const update = useCallback((patch: Partial<FormState>) => {
        setForm((previous) => (previous ? { ...previous, ...patch } : previous));
    }, []);

    /** "Test connection" and "Fetch models" are the same request; fetching also fills the list. */
    const runProbe = useCallback(
        async (shouldFillModels: boolean) => {
            if (!form?.baseUrl.trim()) {
                toast.error(t`Enter the endpoint URL first`);

                return;
            }

            const typedKey = form.apiKey.trim();

            // A local endpoint is probed from this browser: the server cannot reach it.
            if (form.type === "local-browser") {
                // Anything but loopback would be blocked by the CSP with no useful error.
                const checked = validateLocalEndpointUrl(form.baseUrl);

                if ("error" in checked) {
                    setProbeState({ error: checked.error, status: "error" });

                    return;
                }

                const started = performance.now();

                setIsProbingLocal(true);

                try {
                    const ids = await listLocalModels(checked.url);

                    setProbeState({ latencyMs: Math.round(performance.now() - started), modelCount: ids.length, status: "ok" });

                    if (shouldFillModels) {
                        if (ids.length === 0) {
                            toast.warning(t`The server lists no models yet — pull or load one first`);
                        } else {
                            update({ modelsText: ids.join("\n") });
                        }
                    }
                } catch (error) {
                    const info = await diagnoseLocalError(error, checked.url);

                    setProbeState({ error: i18n._(describeLocalError(info)), status: "error" });
                } finally {
                    setIsProbingLocal(false);
                }

                return;
            }

            try {
                const result = await probe({
                    apiKey: typedKey || (form.isClearingKey ? "" : undefined),
                    baseUrl: form.baseUrl.trim(),
                    id: typedKey ? undefined : form.id,
                    type: form.type,
                });

                if (!result.ok) {
                    setProbeState({ error: result.error, status: "error" });

                    return;
                }

                setProbeState({ latencyMs: result.latencyMs, modelCount: result.models.length, status: "ok" });

                if (shouldFillModels) {
                    if (result.models.length === 0) {
                        toast.warning(t`The endpoint listed no models — add model ids by hand`);
                    } else {
                        update({ modelsText: result.models.map((m) => m.id).join("\n") });
                    }
                }
            } catch (error) {
                setProbeState({ error: errorMessage(error, t`Connection test failed`), status: "error" });
            }
        },
        [form, i18n, probe, t, update],
    );

    const handleSave = useCallback(async () => {
        if (!form) {
            return;
        }

        if (!form.name.trim()) {
            toast.error(t`Name is required`);

            return;
        }

        if (!form.baseUrl.trim()) {
            toast.error(t`Endpoint URL is required`);

            return;
        }

        const models = parseModelListInput(form.modelsText);

        if (models.length === 0) {
            toast.error(t`Add at least one model — use "Fetch models" or type the ids`);

            return;
        }

        const typedKey = form.apiKey.trim();
        const existingNames = new Map((editing?.models ?? []).map((m) => [m.id, m.name]));

        setIsSaving(true);

        try {
            const isLocal = form.type === "local-browser";
            // Local endpoints take no key; elsewhere `undefined` keeps the saved one and `""` removes it.
            let apiKey: string | undefined;

            if (!isLocal) {
                apiKey = typedKey || (form.isClearingKey ? "" : undefined);
            }

            await saveProvider({
                apiKey,
                baseUrl: form.baseUrl.trim(),
                enabled: editing?.enabled ?? true,
                id: form.id,
                leanTools: !isLocal && form.supportsTools && form.leanTools,
                // Keep display names the server reported for ids that survived the edit.
                models: models.map((m) => {
                    return { id: m.id, name: existingNames.get(m.id) };
                }),
                name: form.name.trim(),
                supportsTools: isLocal ? false : form.supportsTools,
                type: form.type,
            });
            toast.success(form.id ? t`Endpoint updated` : t`Endpoint added — its models are now in the model picker`);
            closeForm();
        } catch (error) {
            toast.error(errorMessage(error, t`Failed to save endpoint`));
        } finally {
            setIsSaving(false);
        }
    }, [closeForm, editing, form, saveProvider, t]);

    const handleToggle = useCallback(
        async (provider: CustomProviderView, enabled: boolean) => {
            try {
                await saveProvider({
                    baseUrl: provider.baseUrl,
                    enabled,
                    id: provider.id,
                    models: provider.models,
                    name: provider.name,
                    supportsTools: provider.supportsTools,
                    type: provider.type,
                });
            } catch (error) {
                toast.error(errorMessage(error, t`Failed to update endpoint`));
            }
        },
        [saveProvider, t],
    );

    /** Local endpoints by what tells their addresses apart (`endpointKey`). */
    const localEndpoints = useMemo(
        () => new Map(providers.filter((provider) => provider.type === "local-browser").map((provider) => [endpointKey(provider.baseUrl), provider])),
        [providers],
    );

    const addFoundServer = useCallback(
        async ({ baseUrl, models, name }: FoundServer): Promise<string | undefined> => {
            try {
                const { id } = await saveProvider({
                    baseUrl,
                    enabled: true,
                    models: models.map((model) => {
                        return { id: model };
                    }),
                    name,
                    supportsTools: false,
                    type: "local-browser",
                });

                return id;
            } catch (error) {
                toast.error(errorMessage(error, t`Failed to save endpoint`));

                return undefined;
            }
        },
        [saveProvider, t],
    );

    const handleAddFound = useCallback(
        async (server: FoundServer) => {
            if ((await addFoundServer(server)) !== undefined) {
                toast.success(t`Endpoint added — its models are now in the model picker`);
            }
        },
        [addFoundServer, t],
    );

    const handleMakeDefault = useCallback(
        async (server: FoundServer, modelId: string) => {
            const existing = localEndpoints.get(endpointKey(server.baseUrl));
            // An endpoint added before may be off, or not list a model pulled since: the default must be one the picker offers.
            const isOffered = existing?.enabled === true && existing.models.some((model) => model.id === modelId);
            const providerId = existing ? existing.id : await addFoundServer(server);

            if (providerId === undefined) {
                return;
            }

            try {
                if (existing && !isOffered) {
                    await saveProvider({
                        baseUrl: existing.baseUrl,
                        enabled: true,
                        id: existing.id,
                        models: existing.models.some((model) => model.id === modelId) ? existing.models : [...existing.models, { id: modelId }],
                        name: existing.name,
                        supportsTools: false,
                        type: existing.type,
                    });
                }

                await updatePreferences({
                    defaultModels: {
                        ...savedDefaultModels,
                        textToText: buildCustomModelId(providerId, modelId),
                    },
                });
                toast.success(t`New chats now start on ${modelId}`);
            } catch (error) {
                toast.error(errorMessage(error, t`Failed to update default model`));
            }
        },
        [addFoundServer, localEndpoints, savedDefaultModels, saveProvider, t, updatePreferences],
    );

    /** The Ollama manager's "show installed models in picker": replace the endpoint's list. */
    const syncPickerModels = useCallback(
        async (provider: CustomProviderView, modelIds: string[]) => {
            const names = new Map(provider.models.map((m) => [m.id, m.name]));

            try {
                await saveProvider({
                    baseUrl: provider.baseUrl,
                    enabled: provider.enabled,
                    id: provider.id,
                    models: modelIds.map((id) => {
                        return { id, name: names.get(id) };
                    }),
                    name: provider.name,
                    supportsTools: false,
                    type: provider.type,
                });
                toast.success(t`The model picker now lists ${modelIds.length} models from ${provider.name}`);
            } catch (error) {
                toast.error(errorMessage(error, t`Failed to update endpoint`));
            }
        },
        [saveProvider, t],
    );

    const handleConfirmDelete = useCallback(async () => {
        if (!deleting) {
            return;
        }

        try {
            await deleteProvider({ id: deleting.id });
            toast.success(t`Endpoint removed`);

            if (form?.id === deleting.id) {
                closeForm();
            }
        } catch (error) {
            toast.error(errorMessage(error, t`Failed to remove endpoint`));
        } finally {
            setDeleting(null);
        }
    }, [closeForm, deleteProvider, deleting, form, t]);

    const fieldId = (name: string) => `${formId}-${name}`;
    const keyPlaceholder = form?.type === "anthropic" ? "sk-ant-..." : "sk-...";
    const isLocalForm = form?.type === "local-browser";

    return (
        <>
            <SettingsCard
                action={form ? undefined : () => setForm(EMPTY_FORM)}
                actionLabel={
                    form ? undefined : (
                        <>
                            <PlusIcon aria-hidden="true" className="mr-1 size-4" />
                            {t`Add Endpoint`}
                        </>
                    )
                }
                description={t`Connect any OpenAI- or Anthropic-compatible server — Ollama, LM Studio, vLLM or a hosted proxy. Its models appear in the chat model picker.`}
                title={t`Custom Endpoints`}
            >
                <div className="space-y-1 py-3">
                    <p className="text-sm font-medium">{t`Two ways to connect`}</p>
                    <p className="text-muted-foreground max-w-2xl text-xs">
                        {t`OpenAI- and Anthropic-compatible endpoints are called from our servers, so they must be public HTTPS URLs. For Ollama or LM Studio on this computer, choose "On this computer": your browser then talks to it directly — no tools, not billed, and only in this browser.`}
                    </p>
                </div>

                {!isLoading && preferences !== undefined && (
                    <LocalServerFinder addedUrls={new Set(localEndpoints.keys())} onAdd={handleAddFound} onMakeDefault={handleMakeDefault} />
                )}

                {isLoading && <p className="text-muted-foreground py-3 text-sm">{t`Loading...`}</p>}

                {!isLoading && providers.length === 0 && !form && <p className="text-muted-foreground py-3 text-sm">{t`No custom endpoints yet.`}</p>}

                {providers.length > 0 && (
                    <ul aria-label={t`Custom endpoints`}>
                        {providers.map((provider) => (
                            <li className="border-border/50 py-3 not-first:border-t" key={provider.id}>
                                <div className="flex items-start justify-between gap-4">
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <HardDrivesIcon aria-hidden="true" className="text-muted-foreground size-4" />
                                            <span className="text-sm font-medium">{provider.name}</span>
                                            <Badge className="text-xs" variant="secondary">
                                                <Plural one="# model" other="# models" value={provider.models.length} />
                                            </Badge>
                                            {provider.type === "anthropic" && (
                                                <Badge className="text-xs" variant="outline">
                                                    {t`Anthropic API`}
                                                </Badge>
                                            )}
                                            {provider.type === "local-browser" && (
                                                <Badge className="text-xs" variant="outline">
                                                    <HardDriveIcon aria-hidden="true" className="mr-1 size-3" />
                                                    {t`This computer`}
                                                </Badge>
                                            )}
                                            {provider.supportsTools && (
                                                <Badge className="text-xs" variant="outline">
                                                    {t`Tools`}
                                                </Badge>
                                            )}
                                        </div>
                                        <p className="text-muted-foreground mt-0.5 truncate font-mono text-xs">{provider.baseUrl}</p>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                        {provider.type === "local-browser" && (
                                            <Button
                                                aria-controls={fieldId(`manage-${provider.id}`)}
                                                aria-expanded={managingId === provider.id}
                                                aria-label={t`Manage models on ${provider.name}`}
                                                onClick={() => setManagingId((current) => (current === provider.id ? null : provider.id))}
                                                size="sm"
                                                variant="ghost"
                                            >
                                                <SlidersHorizontalIcon aria-hidden="true" className="size-4" />
                                            </Button>
                                        )}
                                        <Switch
                                            aria-label={t`Enable ${provider.name}`}
                                            checked={provider.enabled}
                                            onCheckedChange={(checked) => handleToggle(provider, checked)}
                                        />
                                        <Button
                                            aria-label={t`Edit ${provider.name}`}
                                            onClick={() => {
                                                setProbeState({ status: "idle" });
                                                setForm(toForm(provider));
                                            }}
                                            size="sm"
                                            variant="ghost"
                                        >
                                            <PencilSimpleIcon aria-hidden="true" className="size-4" />
                                        </Button>
                                        <Button aria-label={t`Remove ${provider.name}`} onClick={() => setDeleting(provider)} size="sm" variant="ghost">
                                            <TrashIcon aria-hidden="true" className="text-destructive size-4" />
                                        </Button>
                                    </div>
                                </div>
                                {provider.type === "local-browser" && managingId === provider.id && (
                                    <div className="mt-3 rounded-md border p-3" id={fieldId(`manage-${provider.id}`)}>
                                        <OllamaModelManager
                                            baseUrl={provider.baseUrl}
                                            onSyncPicker={async (modelIds) => await syncPickerModels(provider, modelIds)}
                                            pickerModelIds={provider.models.map((m) => m.id)}
                                        />
                                    </div>
                                )}
                            </li>
                        ))}
                    </ul>
                )}

                {form && (
                    <form
                        aria-labelledby={fieldId("title")}
                        className="border-border/50 space-y-4 py-3 not-first:border-t"
                        noValidate
                        onSubmit={(event) => {
                            event.preventDefault();
                            void handleSave();
                        }}
                    >
                        <div className="flex items-center justify-between">
                            <Heading className="text-sm font-medium" fallbackLevel={4} id={fieldId("title")}>
                                {form.id ? t`Edit Endpoint` : t`Add Endpoint`}
                            </Heading>
                            <Button aria-label={t`Close`} onClick={closeForm} size="sm" type="button" variant="ghost">
                                <XIcon aria-hidden="true" className="size-4" />
                            </Button>
                        </div>

                        <div aria-labelledby={fieldId("type-label")} className="space-y-2" role="group">
                            <p className="text-xs font-medium" id={fieldId("type-label")}>
                                {t`API format`}
                            </p>
                            <RadioGroup
                                aria-labelledby={fieldId("type-label")}
                                className="sm:grid-cols-3"
                                onValueChange={(value) => {
                                    // A probe result belongs to the format it was run with.
                                    setProbeState({ status: "idle" });
                                    update({ type: value as EndpointType });
                                }}
                                value={form.type}
                            >
                                {(
                                    [
                                        {
                                            description: t`Chat Completions (/v1/chat/completions) — Ollama, LM Studio, vLLM and most proxies.`,
                                            label: t`OpenAI-compatible`,
                                            value: "openai",
                                        },
                                        {
                                            description: t`Messages API (/v1/messages) — Anthropic and services that mirror it.`,
                                            label: t`Anthropic-compatible`,
                                            value: "anthropic",
                                        },
                                        {
                                            description: t`Ollama or LM Studio on localhost, called by your browser. Text only, not billed.`,
                                            label: t`On this computer`,
                                            value: "local-browser",
                                        },
                                    ] satisfies { description: string; label: string; value: EndpointType }[]
                                ).map((option) => (
                                    // eslint-disable-next-line jsx-a11y/label-has-associated-control -- the label wraps the Base UI radio, which renders the control
                                    <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3" key={option.value}>
                                        <RadioGroupItem value={option.value} />
                                        <span className="grid gap-0.5">
                                            <span className="text-sm font-medium">{option.label}</span>
                                            <span className="text-muted-foreground text-xs">{option.description}</span>
                                        </span>
                                    </label>
                                ))}
                            </RadioGroup>
                        </div>

                        <div className="grid gap-4 sm:grid-cols-2">
                            <div className="space-y-2">
                                <Label className="text-xs" htmlFor={fieldId("name")}>
                                    {t`Name`}
                                </Label>
                                <Input
                                    id={fieldId("name")}
                                    maxLength={60}
                                    onChange={(e) => update({ name: e.target.value })}
                                    placeholder={t`Home Ollama`}
                                    value={form.name}
                                />
                            </div>
                            <div className="space-y-2">
                                <Label className="text-xs" htmlFor={fieldId("url")}>
                                    {t`Base URL`}
                                </Label>
                                <Input
                                    aria-describedby={fieldId("url-hint")}
                                    className="font-mono text-sm"
                                    id={fieldId("url")}
                                    inputMode="url"
                                    onChange={(e) => update({ baseUrl: e.target.value })}
                                    placeholder={URL_PLACEHOLDERS[form.type]}
                                    type="url"
                                    value={form.baseUrl}
                                />
                                <p className="text-muted-foreground text-xs" id={fieldId("url-hint")}>
                                    {isLocalForm &&
                                        t`localhost or 127.0.0.1 only. Ollama: ${OLLAMA_DEFAULT_BASE_URL} · LM Studio: ${LM_STUDIO_DEFAULT_BASE_URL}`}
                                    {!isLocalForm && hasSavedKey && t`Changing the URL requires entering the API key again.`}
                                    {!isLocalForm &&
                                        !hasSavedKey &&
                                        (form.type === "anthropic"
                                            ? t`HTTPS only. The server root, as in ANTHROPIC_BASE_URL — /v1 is added for you.`
                                            : t`HTTPS only. Usually ends in /v1.`)}
                                </p>
                            </div>
                        </div>

                        {!isLocalForm && (
                            <div className="space-y-2">
                                <Label className="text-xs" htmlFor={fieldId("key")}>
                                    {t`API key (optional)`}
                                </Label>
                                <div className="flex items-center gap-2">
                                    <Input
                                        aria-describedby={fieldId("key-hint")}
                                        autoComplete="off"
                                        className="font-mono text-sm"
                                        id={fieldId("key")}
                                        onChange={(e) => update({ apiKey: e.target.value })}
                                        placeholder={hasSavedKey ? "••••••••" : keyPlaceholder}
                                        type="password"
                                        value={form.apiKey}
                                    />
                                    {hasSavedKey && (
                                        <Button onClick={() => update({ apiKey: "", isClearingKey: true })} size="sm" type="button" variant="ghost">
                                            {t`Remove key`}
                                        </Button>
                                    )}
                                </div>
                                <p className="text-muted-foreground text-xs" id={fieldId("key-hint")}>
                                    {hasSavedKey
                                        ? t`A key is saved. Leave blank to keep it.`
                                        : t`Encrypted at rest and never shown again. Local servers such as Ollama usually need none.`}
                                </p>
                            </div>
                        )}

                        <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                                <Label className="text-xs" htmlFor={fieldId("models")}>
                                    {t`Models`}
                                </Label>
                                <Button disabled={isTesting} onClick={() => runProbe(true)} size="sm" type="button" variant="outline">
                                    {isTesting ? (
                                        <CircleNotchIcon aria-hidden="true" className="mr-1 size-4 animate-spin" />
                                    ) : (
                                        <ArrowsClockwiseIcon aria-hidden="true" className="mr-1 size-4" />
                                    )}
                                    {t`Fetch models`}
                                </Button>
                            </div>
                            <Textarea
                                aria-describedby={fieldId("models-hint")}
                                className="min-h-24 font-mono text-sm"
                                id={fieldId("models")}
                                onChange={(e) => update({ modelsText: e.target.value })}
                                placeholder={form.type === "anthropic" ? "claude-sonnet-4-5\nclaude-haiku-4-5" : "llama3.1:8b\nqwen2.5:14b"}
                                spellCheck={false}
                                value={form.modelsText}
                            />
                            <p className="text-muted-foreground text-xs" id={fieldId("models-hint")}>
                                {t`One model id per line, exactly as the server names it.`}
                            </p>
                        </div>

                        {!isLocalForm && (
                            <div className="flex items-start justify-between gap-4">
                                <div>
                                    <Label className="text-sm" htmlFor={fieldId("tools")}>
                                        {t`Models support tool calling`}
                                    </Label>
                                    <p className="text-muted-foreground text-xs" id={fieldId("tools-hint")}>
                                        {t`Enables web search, MCP and other tools. Leave off unless you know the models handle function calls — many local models reject requests that include tools.`}
                                    </p>
                                </div>
                                <Switch
                                    aria-describedby={fieldId("tools-hint")}
                                    checked={form.supportsTools}
                                    id={fieldId("tools")}
                                    onCheckedChange={(checked) => update({ supportsTools: checked })}
                                />
                            </div>
                        )}

                        {!isLocalForm && form.supportsTools && (
                            <div className="flex items-start justify-between gap-4">
                                <div>
                                    <Label className="text-sm" htmlFor={fieldId("lean")}>
                                        {t`Start with a few tools`}
                                    </Label>
                                    <p className="text-muted-foreground text-xs" id={fieldId("lean-hint")}>
                                        {t`For small models: sends a short list of tools with each request and lets the model search for the others. Shorter prompts, same tools.`}
                                    </p>
                                </div>
                                <Switch
                                    aria-describedby={fieldId("lean-hint")}
                                    checked={form.leanTools}
                                    id={fieldId("lean")}
                                    onCheckedChange={(checked) => update({ leanTools: checked })}
                                />
                            </div>
                        )}

                        {isLocalForm && (
                            <details className="rounded-md border p-3" open={!form.id}>
                                <summary className="cursor-pointer text-sm font-medium">{t`Setup guide: Ollama and LM Studio`}</summary>
                                <div className="pt-3">
                                    <LocalSetupGuide />
                                </div>
                            </details>
                        )}

                        <div aria-live="polite" role="status">
                            {probeState.status === "ok" && (
                                <p className="flex items-center gap-2 text-xs text-green-700 dark:text-green-400">
                                    <CheckCircleIcon aria-hidden="true" className="size-3.5" />
                                    {t`Connected — ${probeState.modelCount} models listed (${probeState.latencyMs}ms)`}
                                </p>
                            )}
                            {probeState.status === "error" && (
                                <p className="text-destructive flex items-center gap-2 text-xs">
                                    <WarningIcon aria-hidden="true" className="size-3.5" />
                                    {probeState.error}
                                </p>
                            )}
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2">
                            <Button disabled={isTesting} onClick={() => runProbe(false)} size="sm" type="button" variant="outline">
                                <PlugChargingIcon aria-hidden="true" className="mr-1 size-4" />
                                {t`Test connection`}
                            </Button>
                            <Button onClick={closeForm} size="sm" type="button" variant="ghost">
                                {t`Cancel`}
                            </Button>
                            <Button aria-busy={isSaving} disabled={isSaving} size="sm" type="submit">
                                {isSaving ? t`Saving...` : t`Save`}
                            </Button>
                        </div>
                    </form>
                )}

                <p className="text-muted-foreground border-border/50 py-3 text-xs not-first:border-t">
                    {t`Tokens used on your own endpoint are not charged as credits. Daily message limits still apply.`}
                </p>
            </SettingsCard>

            <ConfirmDialog
                confirmLabel={t`Remove`}
                description={t`Chats that use its models will stop working until you pick another model.`}
                destructive
                loading={isDeleting}
                onConfirm={handleConfirmDelete}
                onOpenChange={(open) => !open && !isDeleting && setDeleting(null)}
                open={deleting !== null}
                title={deleting ? t`Remove "${deleting.name}"?` : t`Remove endpoint?`}
            />
        </>
    );
};

export default CustomProvidersSettings;
