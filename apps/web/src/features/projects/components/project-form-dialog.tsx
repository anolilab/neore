"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { ColorPicker } from "@neore/ui/components/color-picker";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { useAppForm } from "@neore/ui/components/form";
import type { IconName } from "@neore/ui/components/icon-picker";
import { IconPicker } from "@neore/ui/components/icon-picker";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import LucideIconByName from "@neore/ui/components/lucide-icon-by-name";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@neore/ui/components/responsive-alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Textarea } from "@neore/ui/components/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@neore/ui/components/tooltip";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import * as z from "zod";

import { findModelById } from "@/components/model-picker/utilities";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import { ReasoningEffortSelector } from "@/features/chat/model-settings/reasoning-effort-selector";
import ProjectKnowledgeCollections from "@/features/knowledge/components/project-knowledge-collections";
import ProjectRepositories from "@/features/projects/components/project-repositories";
import ProjectRuleFiles from "@/features/projects/components/project-rule-files";
import ProjectTeamNotes from "@/features/projects/components/project-team-notes";
import ProjectToolsOption from "@/features/projects/components/project-tools-option";
import ProjectUsageSummary from "@/features/projects/components/project-usage-summary";
import ProjectWorktreeOption from "@/features/projects/components/project-worktree-option";
import PromptModelSelector from "@/features/prompts/components/prompt-model-selector";
import ProjectSharingHistory from "@/features/sharing-history/components/project-sharing-history";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useCRPC } from "@/lib/lunora/crpc";

interface ProjectFormDialogProps {
    editingProject?: {
        _id: string;
        color?: string;
        context?: string;
        defaultEnabledFeatures?: string[];
        defaultModel?: string;
        defaultReasoningEffort?: number;
        description?: string;
        icon?: string;
        organizationId?: string;
        title: string;
    } | null;
    onClose: () => void;
    open: boolean;
}

interface FormValues {
    color?: string;
    context: string;
    defaultEnabledFeatures: string[];
    defaultModel?: string;
    defaultReasoningEffort?: number;
    description: string;
    icon?: string;
    title: string;
}

const formSchema = z.object({
    color: z.string().optional(),
    context: z.string().optional(),
    defaultEnabledFeatures: z.array(z.string()).default([]),
    defaultModel: z.string().optional(),
    defaultReasoningEffort: z.number().optional(),
    description: z.string().optional(),
    icon: z.string().optional(),
    title: z.string().min(1, "Title is required"),
});

const getDefaultValues = (editingProject?: ProjectFormDialogProps["editingProject"]): FormValues => {
    return {
        color: editingProject?.color,
        context: editingProject?.context || "",
        defaultEnabledFeatures: editingProject?.defaultEnabledFeatures || [],
        defaultModel: editingProject?.defaultModel,
        defaultReasoningEffort: editingProject?.defaultReasoningEffort,
        description: editingProject?.description || "",
        icon: editingProject?.icon,
        title: editingProject?.title || "",
    };
};

const ProjectFormDialog = ({ editingProject, onClose, open }: ProjectFormDialogProps) => {
    const { t } = useLingui();
    const models = useFeatureFlaggedModels();
    const crpc = useCRPC();
    const { mutateAsync: createProject } = useMutation(crpc.projects.functions.createProject.mutationOptions());
    const { mutateAsync: updateProject } = useMutation(crpc.projects.functions.updateProject.mutationOptions());
    // Whether the rule files section holds unsaved changes: closing would drop them.
    const ruleFilesDirty = useRef(false);
    // Whether a rule-file save is on its way: it lands whatever happens here, so closing never offers to drop it.
    const ruleFilesSaving = useRef(false);
    // Whether a team note is being written: closing would drop it too. And whether one is on its way, as a rule-file save.
    const teamNoteDirty = useRef(false);
    const teamNoteSaving = useRef(false);
    // Asking whether to drop those changes, after a close (Cancel, Escape, outside click, the close button) while they are open.
    const [confirmingDiscard, setConfirmingDiscard] = useState(false);
    // Whether that question is about a team note alone, so it is worded for one.
    const [discardingNote, setDiscardingNote] = useState(false);
    // How many project saves were refused for those changes: the section holding them says why, and focuses its Save.
    const [blockedSaves, setBlockedSaves] = useState(0);
    const [wasOpen, setWasOpen] = useState(open);

    // Closed from outside while it asked: the next open starts without the question.
    if (wasOpen !== open) {
        setWasOpen(open);

        if (!open) {
            setConfirmingDiscard(false);
        }
    }

    const requestClose = () => {
        if (editingProject && ruleFilesSaving.current) {
            toast.info(t`Your rule files are still saving.`);

            return;
        }

        if (editingProject && teamNoteSaving.current) {
            toast.info(t`Your team note is still saving.`);

            return;
        }

        if (editingProject && (ruleFilesDirty.current || teamNoteDirty.current)) {
            setDiscardingNote(!ruleFilesDirty.current);
            setConfirmingDiscard(true);

            return;
        }

        onClose();
    };

    const form = useAppForm({
        defaultValues: getDefaultValues(editingProject),
        onSubmit: async ({ value }) => {
            if (editingProject && ruleFilesSaving.current) {
                toast.info(t`Your rule files are still saving.`);

                return;
            }

            if (editingProject && teamNoteSaving.current) {
                toast.info(t`Your team note is still saving.`);

                return;
            }

            if (editingProject && (ruleFilesDirty.current || teamNoteDirty.current)) {
                setBlockedSaves((count) => count + 1);

                return;
            }

            try {
                if (editingProject) {
                    // `patch` fields are `v.optional(...)` nested inside a `v.object`, which
                    // codegen emits as required keys with an `| undefined` value — every key
                    // (including `organizationId`, which this dialog never edits) must be present.
                    const patch = {
                        color: value.color ?? "", // "" clears the colour on the backend
                        // An existing project's instructions are its rule files, saved by their own section below.
                        context: undefined,
                        defaultEnabledFeatures: value.defaultEnabledFeatures.length > 0 ? value.defaultEnabledFeatures : undefined,
                        defaultModel: value.defaultModel || undefined,
                        defaultReasoningEffort: value.defaultReasoningEffort,
                        description: value.description.trim() || undefined,
                        icon: value.icon ?? "", // "" removes the icon on the backend
                        organizationId: undefined,
                        title: value.title.trim() || undefined,
                    };

                    await updateProject({
                        patch,
                        // The dialog receives `_id` as a plain `string` from the thread-list
                        // store; it is always an id the backend returned for a `projects` row.
                        projectId: editingProject._id as Id<"projects">,
                    });
                } else {
                    const projectData = {
                        color: value.color,
                        context: value.context.trim() || undefined,
                        defaultEnabledFeatures: value.defaultEnabledFeatures.length > 0 ? value.defaultEnabledFeatures : undefined,
                        defaultModel: value.defaultModel,
                        defaultReasoningEffort: value.defaultReasoningEffort,
                        description: value.description.trim() || undefined,
                        icon: value.icon,
                        title: value.title.trim(),
                    };

                    await createProject(projectData);
                }

                form.reset(getDefaultValues(undefined));

                onClose();
            } catch (error) {
                toast.error(getLocalizedError({ error, t }));
            }
        },
        validators: {
            onChange: ({ value }) => {
                const result = formSchema.safeParse(value);

                if (!result.success) {
                    return z.treeifyError(result.error);
                }

                return undefined;
            },
            onSubmit: ({ value }) => {
                const result = formSchema.safeParse(value);

                if (!result.success) {
                    return z.treeifyError(result.error);
                }

                return undefined;
            },
        },
    });

    const resetToProject = useEffectEvent((project: typeof editingProject) => {
        form.reset(getDefaultValues(project));
    });

    useEffect(() => {
        if (!open) {
            return;
        }

        resetToProject(editingProject);
    }, [editingProject, open]);

    return (
        <Dialog onOpenChange={(nextOpen) => !nextOpen && requestClose()} open={open}>
            <DialogContent className="max-h-screen max-w-2xl overflow-y-auto">
                <form.AppForm>
                    <form
                        autoComplete="off"
                        className="flex flex-col"
                        id="project-form"
                        onSubmit={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void form.handleSubmit();
                        }}
                    >
                        <DialogHeader>
                            <DialogTitle>{editingProject ? t`Edit Project` : t`Create Project`}</DialogTitle>
                            <DialogDescription>
                                {editingProject ? t`Update your project details below.` : t`Create a new project to group related chats with shared context.`}
                            </DialogDescription>
                        </DialogHeader>
                        <DialogPanel className="min-h-0 flex-1 space-y-6">
                            <div className="space-y-6">
                                <div className="divide-border/50 divide-y *:py-3 *:first:pt-0 *:last:pb-0">
                                    <form.AppField name="title">
                                        {(field) => (
                                            <field.FormItem required>
                                                <field.FormLabel>{t`Title`}</field.FormLabel>
                                                <field.FormControl>
                                                    <Input
                                                        autoComplete="off"
                                                        name="project-title"
                                                        onBlur={field.handleBlur}
                                                        onChange={(e) => field.handleChange(e.target.value)}
                                                        placeholder={t`e.g., Financial Planning`}
                                                        value={field.state.value}
                                                    />
                                                </field.FormControl>
                                                <field.FormMessage />
                                            </field.FormItem>
                                        )}
                                    </form.AppField>

                                    <form.AppField name="description">
                                        {(field) => (
                                            <field.FormItem>
                                                <field.FormLabel>{t`Description`}</field.FormLabel>
                                                <field.FormControl>
                                                    <Input
                                                        autoComplete="off"
                                                        name="project-description"
                                                        onBlur={field.handleBlur}
                                                        onChange={(e) => field.handleChange(e.target.value)}
                                                        placeholder={t`Brief description of this project`}
                                                        value={field.state.value}
                                                    />
                                                </field.FormControl>
                                                <field.FormMessage />
                                            </field.FormItem>
                                        )}
                                    </form.AppField>
                                </div>

                                <div className="border-border/50 space-y-4 border-t pt-5">
                                    <div className="space-y-1">
                                        <Label className="text-sm font-medium">{t`Appearance`}</Label>
                                        <p className="text-muted-foreground text-xs">{t`Customize the visual appearance of this project.`}</p>
                                    </div>
                                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                                        <form.AppField name="color">
                                            {(field) => (
                                                <div aria-labelledby="project-color-label" className="space-y-2" role="group">
                                                    <span className="text-sm font-medium" id="project-color-label">{t`Color`}</span>
                                                    <div className="flex items-center gap-2">
                                                        <ColorPicker
                                                            hideContrastRatio
                                                            onValueChange={(value) => {
                                                                field.handleChange(value.hex);
                                                            }}
                                                            swatches={["#AEDEAE", "#FFD3B6", "#FFB6B9", "#FFC0CB", "#FFD1DC"]}
                                                            value={field.state.value as `#${string}` | undefined}
                                                        >
                                                            <Button
                                                                aria-labelledby="project-color-label"
                                                                className="border-input size-10"
                                                                style={{
                                                                    backgroundColor: field.state.value,
                                                                    borderColor: field.state.value || undefined,
                                                                }}
                                                                type="button"
                                                                variant="outline"
                                                            >
                                                                {!field.state.value && (
                                                                    <span aria-hidden="true" className="text-muted-foreground text-xs">
                                                                        ×
                                                                    </span>
                                                                )}
                                                            </Button>
                                                        </ColorPicker>
                                                        {field.state.value && (
                                                            <Button onClick={() => field.handleChange(undefined)} size="sm" type="button" variant="ghost">
                                                                {t`Remove`}
                                                            </Button>
                                                        )}
                                                    </div>
                                                </div>
                                            )}
                                        </form.AppField>

                                        <form.AppField name="icon">
                                            {(iconField) => (
                                                <div aria-labelledby="project-icon-label" className="space-y-2" role="group">
                                                    <span className="text-sm font-medium" id="project-icon-label">{t`Icon`}</span>
                                                    <div className="flex items-center gap-2">
                                                        <TooltipProvider>
                                                            <Tooltip>
                                                                <TooltipTrigger
                                                                    render={
                                                                        <IconPicker
                                                                            onValueChange={(value) => iconField.handleChange(value)}
                                                                            value={iconField.state.value as IconName | undefined}
                                                                        >
                                                                            <Button
                                                                                className="border-input size-10 p-0"
                                                                                title={iconField.state.value || t`Select an icon`}
                                                                                type="button"
                                                                                variant="outline"
                                                                            >
                                                                                {iconField.state.value ? (
                                                                                    <LucideIconByName className="size-4" name={iconField.state.value} />
                                                                                ) : (
                                                                                    <span className="text-muted-foreground text-xs">×</span>
                                                                                )}
                                                                            </Button>
                                                                        </IconPicker>
                                                                    }
                                                                />
                                                                <TooltipContent>{iconField.state.value || t`Select an icon`}</TooltipContent>
                                                            </Tooltip>
                                                        </TooltipProvider>
                                                        {iconField.state.value && (
                                                            <Button onClick={() => iconField.handleChange(undefined)} size="sm" type="button" variant="ghost">
                                                                {t`Remove`}
                                                            </Button>
                                                        )}
                                                    </div>
                                                </div>
                                            )}
                                        </form.AppField>
                                    </div>
                                </div>

                                {/* A new project starts with one text; once saved, its instructions are edited as rule files. */}
                                {!editingProject && (
                                    <form.AppField name="context">
                                        {(field) => (
                                            <field.FormItem>
                                                <field.FormLabel>{t`Context / Instructions`}</field.FormLabel>
                                                <field.FormControl>
                                                    <Textarea
                                                        autoComplete="off"
                                                        expandable
                                                        expandableDialogTitle={t`Project Context`}
                                                        name="project-context"
                                                        onBlur={field.handleBlur}
                                                        onChange={(e) => field.handleChange(e.target.value)}
                                                        placeholder={t`This context will be automatically added to each chat in your project. You can include instructions, background information, or any shared knowledge.`}
                                                        value={field.state.value}
                                                    />
                                                </field.FormControl>
                                                <field.FormDescription>
                                                    {t`This context will be prepended to the system prompt for all chats in this project.`}
                                                </field.FormDescription>
                                                <field.FormMessage />
                                            </field.FormItem>
                                        )}
                                    </form.AppField>
                                )}
                            </div>

                            <div className="border-border/50 space-y-4 border-t pt-5">
                                <div className="space-y-1">
                                    <Label className="text-sm font-medium">{t`Default AI Settings`}</Label>
                                    <p className="text-muted-foreground text-xs">
                                        {t`Configure default model, reasoning effort, and features for new chats created in this project.`}
                                    </p>
                                </div>

                                <div className="space-y-4">
                                    <form.AppField name="defaultModel">
                                        {(field) => (
                                            <field.FormItem>
                                                <field.FormLabel>{t`Default Model`}</field.FormLabel>
                                                <field.FormControl>
                                                    <PromptModelSelector onChange={field.handleChange} value={field.state.value} />
                                                </field.FormControl>
                                                <field.FormMessage />
                                            </field.FormItem>
                                        )}
                                    </form.AppField>

                                    <form.Subscribe selector={(state) => state.values.defaultModel}>
                                        {(defaultModel) => {
                                            const selectedModel = findModelById(models, defaultModel);

                                            if (!selectedModel) {
                                                return null;
                                            }

                                            return (
                                                <>
                                                    <form.AppField name="defaultReasoningEffort">
                                                        {(effortField) => (
                                                            <ReasoningEffortSelector
                                                                model={selectedModel}
                                                                onChange={effortField.handleChange}
                                                                value={effortField.state.value}
                                                            />
                                                        )}
                                                    </form.AppField>
                                                </>
                                            );
                                        }}
                                    </form.Subscribe>
                                </div>
                            </div>
                            {/* Links, saved as they change — only a saved project has an id to link to. */}
                            {/* Keyed: an unsaved draft for one project never stays for the next one edited. */}
                            {editingProject && (
                                <ProjectRuleFiles
                                    blockedSaveRequest={blockedSaves}
                                    key={`rule-files-${editingProject._id}`}
                                    onDirtyChange={(dirty: boolean) => {
                                        ruleFilesDirty.current = dirty;
                                    }}
                                    onSavingChange={(saving: boolean) => {
                                        ruleFilesSaving.current = saving;

                                        if (saving) {
                                            setConfirmingDiscard(false);
                                        }
                                    }}
                                    projectId={editingProject._id}
                                />
                            )}
                            {editingProject?.organizationId && (
                                <ProjectTeamNotes
                                    blockedSaveRequest={blockedSaves}
                                    key={`team-notes-${editingProject._id}`}
                                    onDirtyChange={(dirty: boolean) => {
                                        teamNoteDirty.current = dirty;
                                    }}
                                    onSavingChange={(saving: boolean) => {
                                        teamNoteSaving.current = saving;

                                        if (saving) {
                                            setConfirmingDiscard(false);
                                        }
                                    }}
                                    organizationId={editingProject.organizationId}
                                    projectId={editingProject._id}
                                />
                            )}
                            {editingProject && <ProjectKnowledgeCollections projectId={editingProject._id} />}
                            {editingProject && <ProjectUsageSummary projectId={editingProject._id} />}
                            {/* Keyed: opened for one project is not opened for the next one edited. */}
                            {editingProject && <ProjectSharingHistory key={`history-${editingProject._id}`} projectId={editingProject._id} />}
                            {/* Keyed: a draft typed for one project never stays for the next one edited. */}
                            {editingProject && <ProjectRepositories key={editingProject._id} projectId={editingProject._id} />}
                            {/* The person's own choice of MCP servers and connected apps for this project, saved as it changes. Keyed like the sections above. */}
                            {editingProject && <ProjectToolsOption key={`tools-${editingProject._id}`} projectId={editingProject._id} />}
                            {/* Behind the `host-worktrees` flag, and read only while this dialog is open. Keyed like the section above. */}
                            {editingProject && <ProjectWorktreeOption key={`worktrees-${editingProject._id}`} projectId={editingProject._id} />}
                        </DialogPanel>
                        <DialogFooter className="border-border/50 border-t" variant="bare">
                            <Button onClick={requestClose} type="button" variant="outline">
                                {t`Cancel`}
                            </Button>
                            <form.Subscribe
                                selector={(state) => {
                                    return {
                                        canSubmit: state.canSubmit,
                                        isSubmitting: state.isSubmitting,
                                        title: state.values.title,
                                    };
                                }}
                            >
                                {({ canSubmit, isSubmitting, title }) => {
                                    const isDisabled = !canSubmit || isSubmitting || !title.trim();
                                    const idleLabel = editingProject ? t`Update Project` : t`Create Project`;

                                    return (
                                        <DialogAction disabled={isDisabled} shortcut="mod-enter" type="submit">
                                            {isSubmitting ? t`Saving...` : idleLabel}
                                        </DialogAction>
                                    );
                                }}
                            </form.Subscribe>
                        </DialogFooter>
                    </form>
                </form.AppForm>
                <AlertDialog onOpenChange={setConfirmingDiscard} open={confirmingDiscard}>
                    <AlertDialogContent>
                        <AlertDialogHeader>
                            <AlertDialogTitle>{discardingNote ? t`Discard your team note?` : t`Discard rule file changes?`}</AlertDialogTitle>
                            <AlertDialogDescription>
                                {discardingNote
                                    ? t`The note you are writing is not saved. Closing drops it.`
                                    : t`Your changes to this project's rule files are not saved. Closing drops them.`}
                            </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                            <AlertDialogCancel>{t`Keep editing`}</AlertDialogCancel>
                            <AlertDialogAction
                                onClick={() => {
                                    ruleFilesDirty.current = false;
                                    teamNoteDirty.current = false;
                                    setConfirmingDiscard(false);
                                    onClose();
                                }}
                                variant="destructive"
                            >
                                {t`Discard changes`}
                            </AlertDialogAction>
                        </AlertDialogFooter>
                    </AlertDialogContent>
                </AlertDialog>
            </DialogContent>
        </Dialog>
    );
};

export default ProjectFormDialog;
