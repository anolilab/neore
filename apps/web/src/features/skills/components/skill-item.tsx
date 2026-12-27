"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Doc } from "@neore/backend/dataModel";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@neore/ui/components/card";
import { Switch } from "@neore/ui/components/switch";
import cn from "@neore/ui/utils/cn";
import { DownloadSimpleIcon, FileArrowDownIcon, GitForkIcon, LightningIcon, NotePencilIcon, PackageIcon, TrashIcon } from "@phosphor-icons/react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { useCRPCClient } from "@/lib/lunora/crpc";

export type ListedSkill = {
    /** Owner, or an admin of the organization it is shared with. Decided by the backend. */
    canEdit?: boolean;
    /** May offer a change someone else approves. Decided by the backend. */
    canSuggest?: boolean;
    enabled?: boolean;
    /** Another user's marketplace skill this user installed. Read-only here — fork to change it. */
    isInstalled?: boolean;
} & Doc<"skills">;

interface SkillItemProps {
    /** Owners may delete; organization admins may only edit (see `ListedSkill.canEdit`). */
    canDelete: boolean;
    /** Disables the fork/uninstall buttons while one of them is in flight. */
    isBusy?: boolean;
    onDelete: (skill: ListedSkill) => void;
    onEdit: (skill: ListedSkill) => void;
    /** Downloads the skill as SKILL.md (or a .zip with its files). */
    onExport: (skill: ListedSkill) => void;
    onFork: (skill: ListedSkill) => void;
    onSuggest: (skill: ListedSkill) => void;
    /** Opens the skill's suggestions. */
    onSuggestions: (skill: ListedSkill) => void;
    onUninstall: (skill: ListedSkill) => void;
    /** Suggestions on this skill waiting on the caller. */
    pendingSuggestions?: number;
    skill: ListedSkill;
}

const SkillItem = ({
    canDelete,
    isBusy = false,
    onDelete,
    onEdit,
    onExport,
    onFork,
    onSuggest,
    onSuggestions,
    onUninstall,
    pendingSuggestions = 0,
    skill,
}: SkillItemProps) => {
    const { t } = useLingui();
    const crpcClient = useCRPCClient();
    // Enabled state comes from the skill (joined from userSkills table). A local override holds
    // the optimistic value until the server value catches up, so no effect syncs prop -> state.
    // Off when unknown: a skill shared with the organization is opt-in per member.
    const serverEnabled = skill.enabled ?? false;
    const [enabledOverride, setEnabledOverride] = useState<boolean | null>(null);
    const [syncedEnabled, setSyncedEnabled] = useState(serverEnabled);

    if (syncedEnabled !== serverEnabled) {
        setSyncedEnabled(serverEnabled);
        setEnabledOverride(null);
    }

    const isEnabled = enabledOverride ?? serverEnabled;

    const handleToggleEnabled = useCallback(
        async (checked: boolean) => {
            try {
                setEnabledOverride(checked); // Optimistic update

                // Lunora flattens namespaces: `skills/functions` -> `api.skills.functions`.
                await crpcClient.mutation(api.skills.functions.setSkillEnabled, {
                    enabled: checked,
                    skillId: skill._id,
                });

                toast.success(checked ? t`Skill enabled` : t`Skill disabled`);
            } catch {
                setEnabledOverride(null); // Revert to the server value on error
                toast.error(t`Failed to update skill`);
            }
        },
        [crpcClient, skill._id, t],
    );

    const sourceType = skill.source.type;
    const sourceLabel =
        (
            {
                editor: t`Created`,
                github: t`GitHub`,
                official: t`Official`,
                plugin: t`Plugin`,
                upload: t`Uploaded`,
            } as Record<string, string>
        )[sourceType] || sourceType;

    return (
        <Card className={cn("group relative", isEnabled && "outline-primary/30 -outline-offset-1 outline-1")}>
            <CardHeader className="space-y-3 pb-3">
                <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <div aria-hidden="true" className="surface-well text-primary-text flex size-8 items-center justify-center rounded-lg">
                            {skill.icon || <LightningIcon className="size-4" />}
                        </div>
                        <div>
                            <CardTitle className="text-base">{skill.name}</CardTitle>
                            <code className="text-muted-foreground text-xs">/{skill.slug}</code>
                        </div>
                    </div>
                    <Switch aria-label={t`Enable ${skill.name}`} checked={isEnabled} className="shrink-0" onCheckedChange={handleToggleEnabled} />
                </div>
                <CardDescription className="line-clamp-2 text-sm">{skill.description}</CardDescription>
            </CardHeader>

            <CardContent className="space-y-3 pt-0">
                {/* Metadata */}
                <div className="flex flex-wrap gap-2">
                    {skill.category && (
                        <Badge className="text-xs" variant="secondary">
                            {skill.category}
                        </Badge>
                    )}
                    <Badge className="text-xs" variant="outline">
                        {sourceLabel}
                    </Badge>
                    {skill.isInstalled && (
                        <Badge className="text-xs" variant="secondary">
                            <DownloadSimpleIcon aria-hidden="true" className="mr-1 size-3" />
                            {t`Installed`}
                        </Badge>
                    )}
                    {skill.visibility === "public" && !skill.isInstalled && (
                        <Badge className="text-xs" variant="outline">
                            {t`Public`}
                        </Badge>
                    )}
                    {skill.visibility === "organization" && (
                        <Badge className="text-xs" variant="outline">
                            {t`Organization`}
                        </Badge>
                    )}
                    {/* Who may edit it, where the owner said so. */}
                    {skill.visibility === "organization" && skill.orgAccess === "edit" && (
                        <Badge className="text-xs" variant="outline">
                            {t`Members can edit`}
                        </Badge>
                    )}
                    {skill.visibility === "organization" && skill.orgAccess === "suggest" && (
                        <Badge className="text-xs" variant="outline">
                            {t`Members can suggest changes`}
                        </Badge>
                    )}
                    {skill.visibility === "organization" && skill.orgAccess === "view" && (
                        <Badge className="text-xs" variant="outline">
                            {t`View only for members`}
                        </Badge>
                    )}
                    {skill.config?.searchMode && (
                        <Badge className="text-xs" variant="outline">
                            {skill.config.searchMode}
                        </Badge>
                    )}
                </div>

                {/* Suggestions: offered to members who may not edit, decided by those who may. */}
                {(skill.canSuggest || pendingSuggestions > 0 || (skill.canEdit && skill.visibility === "organization" && skill.orgAccess === "suggest")) && (
                    <div className="flex flex-wrap gap-2">
                        {skill.canSuggest && (
                            <Button onClick={() => onSuggest(skill)} size="sm" variant="outline">
                                {t`Suggest a change`}
                            </Button>
                        )}
                        <Button onClick={() => onSuggestions(skill)} size="sm" variant="ghost">
                            {pendingSuggestions > 0 ? t`Suggestions (${pendingSuggestions})` : t`Suggestions`}
                        </Button>
                    </div>
                )}

                {/* Actions */}
                <div className="flex items-center justify-between pt-1">
                    <div className="text-muted-foreground flex items-center gap-2 font-mono text-xs">
                        <span>{skill.category || t`Uncategorized`}</span>
                    </div>
                    {skill.isInstalled ? (
                        <div className="flex items-center gap-1">
                            <Button
                                aria-label={t`Fork ${skill.name} to edit a copy`}
                                className="size-8 p-0"
                                disabled={isBusy}
                                onClick={() => onFork(skill)}
                                size="sm"
                                title={t`Fork to edit`}
                                variant="ghost"
                            >
                                <GitForkIcon aria-hidden="true" className="size-4" />
                            </Button>
                            <Button
                                aria-label={t`Uninstall ${skill.name}`}
                                className="size-8 p-0"
                                disabled={isBusy}
                                onClick={() => onUninstall(skill)}
                                size="sm"
                                title={t`Uninstall`}
                                variant="ghost"
                            >
                                <PackageIcon aria-hidden="true" className="size-4" />
                            </Button>
                        </div>
                    ) : (
                        <div className="flex items-center gap-1">
                            <Button
                                aria-label={t`Export ${skill.name}`}
                                className="size-8 p-0"
                                disabled={isBusy}
                                onClick={() => onExport(skill)}
                                size="sm"
                                title={t`Export as SKILL.md`}
                                variant="ghost"
                            >
                                <FileArrowDownIcon aria-hidden="true" className="size-4" />
                            </Button>
                            {skill.canEdit && (
                                <Button aria-label={t`Edit ${skill.name}`} className="size-8 p-0" onClick={() => onEdit(skill)} size="sm" variant="ghost">
                                    <NotePencilIcon aria-hidden="true" className="size-4" />
                                </Button>
                            )}
                            {canDelete && (
                                <Button
                                    aria-label={t`Delete ${skill.name}`}
                                    className="text-destructive hover:text-destructive size-8 p-0"
                                    onClick={() => onDelete(skill)}
                                    size="sm"
                                    variant="ghost"
                                >
                                    <TrashIcon aria-hidden="true" className="size-4" />
                                </Button>
                            )}
                        </div>
                    )}
                </div>
            </CardContent>
        </Card>
    );
};

export default SkillItem;
