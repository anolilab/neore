"use client";

/**
 * Tool Permissions settings — one Auto / Ask / Off control per tool, grouped by
 * source (built-in categories, then each MCP server).
 *
 * Built-ins come from a query; MCP tools need a live connection to enumerate, so
 * they come from an action and load separately. Overrides are written one key at
 * a time (`setToolPermission`), and "Reset" removes the override so the tool
 * falls back to its default. Tools allowed for an hour or for today
 * (`respondToToolApproval`) are listed with their expiry and can be revoked early.
 */

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { mcpNameKey, storedToolMode } from "@neore/backend/chat/mcp-tool-key";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { Heading, HeadingSection } from "@neore/ui/components/heading";
import { Label } from "@neore/ui/components/label";
import { Switch } from "@neore/ui/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import { CaretRightIcon, InfoIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useState } from "react";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useEffectiveSetting } from "@/features/auth/hooks/use-effective-setting";
import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import NewChatPermissionModeSetting from "./new-chat-permission-mode-setting";

type Mode = "ask" | "auto" | "off";

const MODES: ReadonlyArray<Mode> = ["auto", "ask", "off"];

const isMode = (value: unknown): value is Mode => typeof value === "string" && (MODES as ReadonlyArray<string>).includes(value);

interface ToolRowData {
    /** It sends or pays: Auto is not offered, and a stored Auto counts as Ask. */
    alwaysAsks?: boolean;
    available: boolean;
    defaultMode: Mode;
    description?: string;
    destructive?: boolean;
    key: string;
    name: string;
    readOnly?: boolean;
}

interface ToolRowProps {
    /** A time-boxed allow is running for this tool: choosing its current mode must still end it. */
    hasGrant: boolean;
    isSaving: boolean;
    onChange: (key: string, mode: Mode | null) => void;
    override: Mode | undefined;
    tool: ToolRowData;
}

const ToolRow: FC<ToolRowProps> = ({ hasGrant, isSaving, onChange, override, tool }) => {
    const { t } = useLingui();
    const nameId = useId();
    const effective = tool.alwaysAsks && override === "auto" ? "ask" : (override ?? tool.defaultMode);
    const modeLabels: Record<Mode, string> = { ask: t`Ask`, auto: t`Auto`, off: t`Off` };

    return (
        <SettingsRow
            control={
                <>
                    <ToggleGroup
                        aria-labelledby={nameId}
                        disabled={isSaving}
                        onValueChange={(value) => {
                            // Clicking the pressed mode clears the group's value; with an allow running it is still a choice.
                            const next = value?.[0] ?? (hasGrant ? effective : undefined);

                            if (isMode(next) && (next !== effective || hasGrant)) {
                                // Choosing the default again resets rather than pinning it as a custom setting.
                                onChange(tool.key, override === undefined && next === tool.defaultMode ? null : next);
                            }
                        }}
                        size="sm"
                        value={[effective]}
                        variant="outline"
                    >
                        {MODES.map((mode) => (
                            <ToggleGroupItem
                                aria-label={t`${modeLabels[mode]} for ${tool.name}`}
                                disabled={tool.alwaysAsks && mode === "auto"}
                                key={mode}
                                value={mode}
                            >
                                {modeLabels[mode]}
                            </ToggleGroupItem>
                        ))}
                    </ToggleGroup>
                    {override && (
                        <Button
                            aria-label={t`Reset ${tool.name} to default`}
                            disabled={isSaving}
                            onClick={() => onChange(tool.key, null)}
                            size="sm"
                            variant="ghost"
                        >
                            {t`Reset`}
                        </Button>
                    )}
                </>
            }
            description={
                <>
                    {tool.description && <span className="line-clamp-2 block">{tool.description}</span>}
                    {tool.alwaysAsks && <span className="block">{t`It can send or pay, so it cannot be set to Auto.`}</span>}
                    <span className="block">{override ? t`Custom setting (default: ${modeLabels[tool.defaultMode]})` : t`Default`}</span>
                </>
            }
            title={
                <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono">{tool.name}</span>
                    {tool.readOnly && <Badge variant="secondary">{t`read-only`}</Badge>}
                    {tool.destructive && <Badge variant="destructive">{t`destructive`}</Badge>}
                    {!tool.available && <Badge variant="outline">{t`not configured`}</Badge>}
                </span>
            }
            titleId={nameId}
        />
    );
};

interface ToolGroupProps {
    description?: string;
    error?: string | null;
    grants: Record<string, number>;
    isSaving: boolean;
    onChange: (key: string, mode: Mode | null) => void;
    overrides: Record<string, Mode>;
    title: string;
    tools: ToolRowData[];
}

const ToolGroup: FC<ToolGroupProps> = ({ description, error, grants, isSaving, onChange, overrides, title, tools }) => {
    const { t } = useLingui();
    // By name, as Ask is kept and ends them: an allow can have been given under another address, or for a server of the same name.
    const granted = new Set(Object.keys(grants).map((key) => mcpNameKey(key)));

    return (
        <SettingsCard description={description} title={title}>
            {error && (
                <p className="text-destructive py-3 text-sm" role="alert">
                    {t`Could not load tools: ${error}`}
                </p>
            )}
            {!error && tools.length === 0 && <p className="text-muted-foreground py-3 text-sm">{t`No tools.`}</p>}
            {tools.map((tool) => (
                <ToolRow
                    hasGrant={granted.has(mcpNameKey(tool.key))}
                    isSaving={isSaving}
                    key={tool.key}
                    onChange={onChange}
                    override={storedToolMode(overrides, tool.key)}
                    tool={tool}
                />
            ))}
        </SettingsCard>
    );
};

/** `mcp:<server>:<tool>` / `connector:<slug>:<tool>` / `builtin:<tool>` to a name a person reads. */
const describeGrantKey = (key: string): { server?: string; tool: string } => {
    const [source, ...rest] = mcpNameKey(key).split(":");
    const tool = rest.at(-1) ?? key;

    return source === "builtin" || rest.length < 2 ? { tool } : { server: rest.slice(0, -1).join(":"), tool };
};

interface TimedAllowsProps {
    grants: Record<string, number>;
    isRevoking: boolean;
    onRevoke: (key: string) => void;
}

const TimedAllows: FC<TimedAllowsProps> = ({ grants, isRevoking, onRevoke }) => {
    const { i18n, t } = useLingui();
    // Ticks so an allow that lapses while the page is open drops off the list.
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);

        return () => clearInterval(timer);
    }, []);

    const active = Object.entries(grants)
        .filter(([, expiresAt]) => expiresAt > now)
        .toSorted(([, a], [, b]) => a - b);

    if (active.length === 0) {
        return null;
    }

    return (
        <SettingsCard
            description={t`These tools run without asking until the time shown. Revoke one to be asked again from your next message. This also ends its allow on other servers of the same name.`}
            title={t`Allowed for a limited time`}
        >
            {active.map(([key, expiresAt]) => {
                const { server, tool } = describeGrantKey(key);
                const until = i18n.date(new Date(expiresAt), { dateStyle: "short", timeStyle: "short" });

                return (
                    <SettingsRow
                        control={
                            <Button
                                aria-label={server ? t`Revoke the allow for ${tool} on ${server}` : t`Revoke the allow for ${tool}`}
                                disabled={isRevoking}
                                onClick={() => onRevoke(key)}
                                size="sm"
                                variant="outline"
                            >
                                {t`Revoke`}
                            </Button>
                        }
                        description={server ? t`${server} · until ${until}` : t`Until ${until}`}
                        key={key}
                        title={tool}
                    />
                );
            })}
        </SettingsCard>
    );
};

interface QuickCheckProps {
    checked: boolean;
    /** Locked by the organization, or its policy cannot be read: the switch is read-only. */
    isManaged: boolean;
    isSaving: boolean;
    /** Why the switch is read-only, or a note on the organization's default. */
    note?: string;
    onChange: (enabled: boolean) => void;
}

/** The opt-in quick check for low-risk calls. Says what it covers and what it never does, since it replaces a click. */
const QuickCheckSetting: FC<QuickCheckProps> = ({ checked, isManaged, isSaving, note, onChange }) => {
    const { t } = useLingui();
    const switchId = useId();
    const detailsId = useId();
    const noteId = useId();

    return (
        <SettingsCard
            description={
                <span
                    id={detailsId}
                >{t`Before a connected tool set to Ask pauses the chat, a short model check reads the call. Everything it does not clear still asks you. Off by default.`}</span>
            }
            title={<Label className="text-[15px] font-semibold" htmlFor={switchId}>{t`Let a quick check approve low-risk calls`}</Label>}
        >
            <div className="flex items-start justify-between gap-4 py-3">
                <Collapsible className="min-w-0 flex-1">
                    <CollapsibleTrigger className="text-muted-foreground hover:text-foreground group flex items-center gap-1 text-xs transition-colors">
                        <CaretRightIcon aria-hidden="true" className="size-3 transition-transform group-data-[panel-open]:rotate-90" />
                        {t`Details`}
                    </CollapsibleTrigger>
                    <CollapsibleContent className="space-y-2 pt-2">
                        <p className="text-muted-foreground text-xs leading-normal">{t`Before a connected tool set to Ask pauses the chat, a short model check reads the call. It only looks at tools from MCP servers and connectors you have marked as trusted, and only those whose name starts with a read verb such as get, list, search or fetch, and never after the chat has read your knowledge base, memories, project context, a tool result, an attached file, document or web page, or while any skill is enabled. If it judges the call low risk, the call runs and the chat notes that it was approved automatically, with the reason. Everything else still asks you. Off by default.`}</p>
                        <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-xs">
                            <li>{t`Covers only tools from MCP servers and connectors you trust for auto-approval (a switch on each server in your MCP settings and on each connector), left at their default Ask, in chats only you can write to. A trusted server's tool descriptions reach the model and can influence what is approved, so trust only servers you would let act for you. Changing a server's address ends its trust.`}</li>
                            <li>{t`Never covers a tool you set to Ask yourself, built-in tools, device tools, questions to you, sub-agents or coding agents, or anything that sends, publishes, pays or deletes.`}</li>
                            <li>{t`Never covers a call after the chat has read web pages, attached files, documents or pages, knowledge or other tool results: those can carry hidden instructions.`}</li>
                            <li>{t`Never covers a call while any skill is enabled or invoked. Skills can come from the marketplace, an organization or an import, and there is no reliable way to tell yours apart, so switch your skills off to use the quick check.`}</li>
                            <li>{t`Each check is one small model call on your account and is rate-limited. If it fails or runs out of time, you are asked as usual.`}</li>
                        </ul>
                    </CollapsibleContent>
                </Collapsible>
                <Switch
                    aria-describedby={note ? `${detailsId} ${noteId}` : detailsId}
                    checked={checked}
                    disabled={isSaving || isManaged}
                    id={switchId}
                    onCheckedChange={onChange}
                />
            </div>
            {note && (
                <p className="text-muted-foreground pb-3 text-xs" id={noteId}>
                    {note}
                </p>
            )}
        </SettingsCard>
    );
};

interface MediaMaskProps {
    checked: boolean;
    /** Locked by the organization, or its policy cannot be read: the switch is read-only. */
    isManaged: boolean;
    isSaving: boolean;
    /** Why the switch is read-only, or a note on the organization's default. */
    note?: string;
    onChange: (enabled: boolean) => void;
}

/** Whether the sensitive terms also mask the prompts of image, video and music generation, and speech. Says what the model then cannot see. */
const MediaMaskSetting: FC<MediaMaskProps> = ({ checked, isManaged, isSaving, note, onChange }) => {
    const { t } = useLingui();
    const switchId = useId();
    const detailsId = useId();
    const noteId = useId();

    return (
        <SettingsCard
            description={
                <span
                    id={detailsId}
                >{t`The placeholders stand in for your sensitive terms in image, video and music prompts and in text to speech. The model that draws, films, composes or voices them never sees the words, so the picture, clip, track or voice may not show or say them. Off by default.`}</span>
            }
            title={<Label className="text-[15px] font-semibold" htmlFor={switchId}>{t`Keep sensitive terms out of image, video, music and speech`}</Label>}
        >
            <div className="flex items-start justify-end gap-4 py-3">
                <Switch
                    aria-describedby={note ? `${detailsId} ${noteId}` : detailsId}
                    checked={checked}
                    disabled={isSaving || isManaged}
                    id={switchId}
                    onCheckedChange={onChange}
                />
            </div>
            {note && (
                <p className="text-muted-foreground pb-3 text-xs" id={noteId}>
                    {note}
                </p>
            )}
        </SettingsCard>
    );
};

const ToolPermissionsSettings: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const managed = useEffectiveSetting();
    const settingsOptions = crpc.chat.tool_permissions.getToolPermissionSettings.queryOptions({});
    const { data: settings, isLoading } = useQuery(settingsOptions);
    const { data: preferences, isPending: isPreferencesPending } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));

    const listMcpTools = useAction(api.chat.tool_permissions.listMcpToolPermissions);
    const { data: mcpData, isPending: isMcpPending } = useQuery({
        enabled: !isPreferencesPending,
        queryFn: () => listMcpTools({}),
        // A tool's key holds its server's name and address, so a list from before an edit of the servers names other tools than a run uses.
        queryKey: ["tool-permissions-mcp", preferences?.mcpServers?.map(({ enabled, name, url }) => [name, url, enabled])],
        retry: 1,
        staleTime: 5 * 60 * 1000,
    });

    const { isPending: isSaving, mutate: setToolPermission } = useMutation(crpc.chat.tool_permissions.setToolPermission.mutationOptions());

    const { isPending: isSavingQuickCheck, mutate: setQuickCheck } = useMutation(crpc.chat.tool_permissions.setAutoApproveLowRisk.mutationOptions());

    const { isPending: isSavingMediaMask, mutate: setMediaMask } = useMutation(crpc.chat.sensitive_terms_store.setSensitiveTermsInMedia.mutationOptions());

    const { isPending: isRevoking, mutate: revokeGrant } = useMutation(crpc.chat.tool_permissions.revokeToolPermissionGrant.mutationOptions());

    if (isLoading) {
        return (
            <div className="text-muted-foreground text-sm" role="status">
                {t`Loading...`}
            </div>
        );
    }

    const handleChange = (key: string, mode: Mode | null) => {
        setToolPermission(
            { key, mode },
            {
                onError: (error) => showError(error instanceof Error ? error : t`Failed to update tool permission`),
                onSettled: () => {
                    void queryClient.invalidateQueries({ queryKey: settingsOptions.queryKey });
                },
            },
        );
    };

    const handleQuickCheck = (enabled: boolean) => {
        setQuickCheck(
            { enabled },
            {
                onError: (error) => showError(error instanceof Error ? error : t`Failed to update the quick check`),
                onSettled: () => {
                    void queryClient.invalidateQueries({ queryKey: settingsOptions.queryKey });
                },
            },
        );
    };

    const handleMediaMask = (enabled: boolean) => {
        setMediaMask(
            { enabled },
            {
                onError: (error) => showError(error instanceof Error ? error : t`Failed to update the image, video, music and speech setting`),
                onSettled: () => {
                    void queryClient.invalidateQueries({ queryKey: settingsOptions.queryKey });
                },
            },
        );
    };

    const handleRevoke = (key: string) => {
        revokeGrant(
            { key },
            {
                onError: (error) => showError(error instanceof Error ? error : t`Failed to revoke the allow`),
                onSettled: () => {
                    void queryClient.invalidateQueries({ queryKey: settingsOptions.queryKey });
                },
            },
        );
    };

    const overrides: Record<string, Mode> = {};

    const storedOverrides = Object.entries(settings?.overrides ?? {});

    for (const [key, value] of storedOverrides) {
        if (isMode(value)) {
            overrides[key] = value;
        }
    }

    const builtInByCategory = new Map<string, ToolRowData[]>();

    const builtInTools = settings?.builtIn ?? [];

    for (const tool of builtInTools) {
        const list = builtInByCategory.get(tool.category) ?? [];

        list.push({ available: tool.available, defaultMode: tool.defaultMode, key: tool.key, name: tool.name });
        builtInByCategory.set(tool.category, list);
    }

    return (
        <div className="space-y-8">
            <p className="text-muted-foreground flex items-start gap-1.5 px-1 text-xs leading-normal">
                <InfoIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                <span>{t`Auto: runs without asking. Ask: pauses for your Approve / Deny. Off: the assistant never sees the tool. Automations (triggers, messenger bots, workflows) cannot ask, so "Ask" tools are unavailable there. MCP tools default to Ask unless the server marks them read-only.`}</span>
            </p>

            <NewChatPermissionModeSetting />

            <QuickCheckSetting
                checked={managed.value("autoApproveLowRisk", settings?.autoApproveLowRiskStored) === true}
                isManaged={managed.readOnly("autoApproveLowRisk")}
                isSaving={isSavingQuickCheck}
                note={managed.note("autoApproveLowRisk")}
                onChange={handleQuickCheck}
            />

            <MediaMaskSetting
                checked={managed.value("sensitiveTermsInMedia", settings?.sensitiveTermsInMediaStored) === true}
                // Until the stored value has loaded, the switch shows nothing it could be wrong about: it stays read-only.
                isManaged={managed.readOnly("sensitiveTermsInMedia") || settings === undefined}
                isSaving={isSavingMediaMask}
                note={settings === undefined ? t`Could not load this setting. Reload the page to try again.` : managed.note("sensitiveTermsInMedia")}
                onChange={handleMediaMask}
            />

            <TimedAllows grants={settings?.grants ?? {}} isRevoking={isRevoking} onRevoke={handleRevoke} />

            <HeadingSection>
                <section aria-label={t`Built-in tools`} className="space-y-8">
                    <Heading className="px-1 text-base font-semibold" fallbackLevel={3}>{t`Built-in tools`}</Heading>
                    <HeadingSection>
                        {[...builtInByCategory].map(([category, tools]) => (
                            <ToolGroup
                                grants={settings?.grants ?? {}}
                                isSaving={isSaving}
                                key={category}
                                onChange={handleChange}
                                overrides={overrides}
                                title={category}
                                tools={tools}
                            />
                        ))}
                    </HeadingSection>
                </section>

                <section aria-label={t`MCP tools`} className="space-y-8">
                    <Heading className="px-1 text-base font-semibold" fallbackLevel={3}>{t`MCP tools`}</Heading>
                    <HeadingSection>
                        {isMcpPending && (
                            <p className="text-muted-foreground px-1 text-sm" role="status">
                                {t`Connecting to your MCP servers...`}
                            </p>
                        )}
                        {!isMcpPending && (mcpData?.servers.length ?? 0) === 0 && (
                            <p className="text-muted-foreground px-1 text-sm">{t`No enabled MCP servers.`}</p>
                        )}
                        {mcpData?.servers.map((server) => (
                            <ToolGroup
                                description={t`MCP server`}
                                error={server.error}
                                grants={settings?.grants ?? {}}
                                isSaving={isSaving}
                                key={server.name}
                                onChange={handleChange}
                                overrides={overrides}
                                title={server.name}
                                tools={server.tools.map((tool) => {
                                    return { ...tool, available: true };
                                })}
                            />
                        ))}
                    </HeadingSection>
                </section>
            </HeadingSection>
        </div>
    );
};

export default ToolPermissionsSettings;
