import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Doc, Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { useAppForm } from "@neore/ui/components/form";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { Textarea } from "@neore/ui/components/textarea";
import { CaretDownIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { findModelById } from "@/components/model-picker/utilities";
import { EFFORT_LABEL_MESSAGES, ReasoningEffortSelector } from "@/features/chat/model-settings/reasoning-effort-selector";
import useFeatureFlaggedModels, { useFeatureFlaggedModelsSettled } from "@/hooks/use-feature-flagged-models";
import { useGatewayModelsLoaded } from "@/hooks/use-gateway-models";
import { useAction } from "@/lib/lunora/crpc";

import promptSettingsMessage from "../lib/prompt-settings-message";
import validatePromptSettings, { promptEffortApplies, promptFeaturesToApply } from "../lib/prompt-validation";
import type { PromptVariable } from "../lib/prompt-variables";
import { syncVariablesWithContent } from "../lib/prompt-variables";
import PromptModelSelector from "./prompt-model-selector";
import type { PromptTag } from "./prompt-tags-field";
import PromptTagsField from "./prompt-tags-field";
import VariableDefinitions from "./variable-definitions";
import VariableInsertion from "./variable-insertion";

/** Literal `{{…}}` must reach the message as a value: inside a lingui message it would parse as an ICU argument. */
const VARIABLE_PLACEHOLDER = "{{variableName}}";
const EXAMPLE_PLACEHOLDER = "{{username}}";

("use client");

/** What the form holds; `null` is a field left or made empty. */
export interface PromptFormData {
    content: string;
    description: string | null;
    enabledFeatures: string[] | null;
    isFavorite: boolean;
    model: string | null;
    name: string;
    promptId?: Id<"prompts">;
    reasoningEffort: number | null;
    tags: string[] | null;
    variables: PromptVariable[] | null;
}

interface PromptFormDialogProps {
    editingPrompt?: Doc<"prompts"> | null;
    onClose: () => void;
    onSubmit: (data: PromptFormData) => Promise<void>;
    open: boolean;
}

interface FormValues {
    content: string;
    description: string;
    enabledFeatures: string[];
    isFavorite: boolean;
    model?: string;
    name: string;
    reasoningEffort?: number;
    tags: PromptTag[];
    variables: PromptVariable[];
}

const getDefaultValues = (editingPrompt?: Doc<"prompts"> | null): FormValues => {
    return {
        content: editingPrompt?.content || "",
        description: editingPrompt?.description || "",
        enabledFeatures: editingPrompt?.enabledFeatures || [],
        isFavorite: editingPrompt?.isFavorite || false,
        model: editingPrompt?.model ?? undefined,
        name: editingPrompt?.name || "",
        reasoningEffort: editingPrompt?.reasoningEffort ?? undefined,
        tags:
            editingPrompt?.tags?.map((tag: string, index: number) => {
                return {
                    id: String(Date.now() + index),
                    text: tag,
                };
            }) || [],
        variables: editingPrompt?.variables || [],
    };
};

type PromptFormDialogBodyProps = Omit<PromptFormDialogProps, "open">;

const PromptFormDialogBody = ({ editingPrompt, onClose, onSubmit }: PromptFormDialogBodyProps) => {
    const { i18n, t } = useLingui();
    const models = useFeatureFlaggedModels();
    // Until the list is complete, a model it leaves out may still be one the person has.
    const modelsSettled = useFeatureFlaggedModelsSettled();
    const modelsLoaded = useGatewayModelsLoaded();
    const [variablesOpen, setVariablesOpen] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // Fetch user's existing tags for autocomplete. Read through useQuery so the result is
    // cached and deduplicated across dialog opens; tags are optional, so errors stay silent.
    const getPromptTags = useAction(api.prompts.functions.getPromptTags);
    const { data: existingTags } = useQuery({
        queryFn: () => getPromptTags({}),
        queryKey: ["prompts", "getPromptTags"],
    });

    /** Why the prompt cannot be saved with its model, its effort and its features, which have no message of their own. */
    const describeModelProblem = ({ enabledFeatures, model, reasoningEffort }: FormValues): string | undefined => {
        if (!model || !modelsSettled) {
            return undefined;
        }

        if (!modelsLoaded) {
            return t`Couldn't load the model list.`;
        }

        const [problem] = validatePromptSettings(model, reasoningEffort, enabledFeatures, models);

        return problem && promptSettingsMessage(problem, i18n);
    };

    const form = useAppForm({
        defaultValues: getDefaultValues(editingPrompt),
        onSubmit: async ({ value }) => {
            const tagsArray = value.tags.flatMap((tag) => tag.text.trim() || []);

            // Sync variables with content to ensure we only save variables that are actually used
            const syncedVariables = syncVariablesWithContent(value.content, value.variables);

            const data: PromptFormData = {
                content: value.content.trim(),
                description: value.description.trim() || null,
                enabledFeatures: value.enabledFeatures.length > 0 ? value.enabledFeatures : null,
                isFavorite: value.isFavorite,
                model: value.model ?? null,
                name: value.name.trim(),
                promptId: editingPrompt?._id,
                reasoningEffort: value.reasoningEffort ?? null,
                tags: tagsArray.length > 0 ? tagsArray : null,
                variables: syncedVariables.length > 0 ? syncedVariables : null,
            };

            try {
                await onSubmit(data);
            } catch {
                // `onSubmit` has said what went wrong; the dialog stays open with what was typed.
                return;
            }

            onClose();
        },
        validators: {
            onChange: ({ value }) => {
                const modelError = describeModelProblem(value);
                const fields = {
                    ...(!value.name.trim() && { name: { message: t`Name is required` } }),
                    ...(!value.content.trim() && { content: { message: t`Content is required` } }),
                    ...(modelError && { model: { message: modelError } }),
                };

                return Object.keys(fields).length > 0 ? { fields } : undefined;
            },
        },
    });

    // The model list can arrive after the dialog opened, and a saved prompt can hold what its model no longer takes: say so
    // without waiting for an edit.
    useEffect(() => {
        if (form.getFieldValue("model")) {
            void form.validate("change");
        }
    }, [form, models, modelsLoaded, modelsSettled]);

    const handleInsertVariable = useCallback(
        (variable: string) => {
            const textarea = textareaRef.current;
            const currentContent = form.state.values.content;

            if (textarea) {
                const start = textarea.selectionStart;
                const end = textarea.selectionEnd;
                const newContent = currentContent.slice(0, start) + variable + currentContent.slice(end);

                form.setFieldValue("content", newContent);

                // Set cursor position after the inserted variable
                requestAnimationFrame(() => {
                    textarea.focus();
                    const newPosition = start + variable.length;

                    textarea.setSelectionRange(newPosition, newPosition);
                });
            } else {
                form.setFieldValue("content", currentContent + variable);
            }
        },
        [form],
    );

    return (
        <form.AppForm>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>{editingPrompt ? t`Edit Prompt` : t`Create Prompt`}</DialogTitle>
                    <DialogDescription>
                        {editingPrompt ? t`Update your prompt details below.` : t`Create a new prompt to use as a system prompt.`}
                    </DialogDescription>
                </DialogHeader>
                {/* Inside the popup, which is portalled: around it, the form would not hold the submit button in the DOM. */}
                <form
                    autoComplete="off"
                    className="contents"
                    noValidate
                    onSubmit={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void form.handleSubmit();
                    }}
                >
                    <DialogPanel className="divide-border/50 max-h-[60vh] min-h-0 flex-1 divide-y overflow-y-scroll *:py-3 *:first:pt-0 *:last:pb-0">
                        <div className="divide-border/50 divide-y *:py-3 *:first:pt-0 *:last:pb-0">
                            <form.AppField name="name">
                                {(field) => (
                                    <field.FormItem required>
                                        <field.FormLabel>{t`Name`}</field.FormLabel>
                                        <field.FormControl>
                                            <Input
                                                autoComplete="off"
                                                name="prompt-name"
                                                onBlur={field.handleBlur}
                                                onChange={(e) => field.handleChange(e.target.value)}
                                                placeholder={t`e.g., Professional Writer`}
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
                                                name="prompt-description"
                                                onBlur={field.handleBlur}
                                                onChange={(e) => field.handleChange(e.target.value)}
                                                placeholder={t`Brief description of this prompt`}
                                                value={field.state.value}
                                            />
                                        </field.FormControl>
                                        <field.FormMessage />
                                    </field.FormItem>
                                )}
                            </form.AppField>

                            <form.AppField name="tags">
                                {(field) => (
                                    <field.FormItem>
                                        <field.FormLabel>{t`Tags`}</field.FormLabel>
                                        <field.FormControl>
                                            <PromptTagsField onChange={field.handleChange} options={existingTags ?? []} value={field.state.value} />
                                        </field.FormControl>
                                        <field.FormMessage />
                                    </field.FormItem>
                                )}
                            </form.AppField>

                            <form.AppField name="isFavorite">
                                {(field) => (
                                    <div className="flex items-center gap-2">
                                        <Checkbox
                                            checked={field.state.value}
                                            id="favorite"
                                            onCheckedChange={(checked) => field.handleChange(checked === true)}
                                        />
                                        <Label className="cursor-pointer" htmlFor="favorite">
                                            {t`Mark as favorite`}
                                        </Label>
                                    </div>
                                )}
                            </form.AppField>
                        </div>

                        <form.AppField name="content">
                            {(field) => (
                                <form.Subscribe
                                    selector={(state) => {
                                        return {
                                            content: state.values.content,
                                            variables: state.values.variables,
                                        };
                                    }}
                                >
                                    {({ content, variables }) => {
                                        const syncedVariables = syncVariablesWithContent(content, variables);

                                        return (
                                            <field.FormItem required>
                                                <div className="flex items-center justify-between">
                                                    <field.FormLabel>{t`Content`}</field.FormLabel>
                                                    <VariableInsertion customVariables={syncedVariables} onInsert={handleInsertVariable} />
                                                </div>
                                                <field.FormControl>
                                                    <Textarea
                                                        autoComplete="off"
                                                        className="font-mono text-sm"
                                                        name="prompt-content"
                                                        onBlur={field.handleBlur}
                                                        onChange={(e) => field.handleChange(e.target.value)}
                                                        placeholder={t`Enter your prompt content here... Use ${VARIABLE_PLACEHOLDER} for dynamic content.`}
                                                        ref={textareaRef}
                                                        value={field.state.value}
                                                    />
                                                </field.FormControl>
                                                <field.FormDescription>
                                                    {t`Use ${VARIABLE_PLACEHOLDER} syntax to add dynamic content. Example: "Hello ${EXAMPLE_PLACEHOLDER}!"`}
                                                </field.FormDescription>
                                                <field.FormMessage />
                                            </field.FormItem>
                                        );
                                    }}
                                </form.Subscribe>
                            )}
                        </form.AppField>

                        <div className="space-y-4">
                            {/* Chat Settings Section */}
                            <div className="space-y-4">
                                <div className="space-y-1">
                                    <Label>{t`Chat Settings (Optional)`}</Label>
                                    <p className="text-muted-foreground text-xs">
                                        {t`Configure model, reasoning effort, and features to preconfigure chat when using this prompt.`}
                                    </p>
                                </div>

                                <div className="space-y-4">
                                    <form.AppField name="model">
                                        {(field) => (
                                            <field.FormItem>
                                                <field.FormLabel>{t`Model`}</field.FormLabel>
                                                <field.FormControl>
                                                    <PromptModelSelector onChange={field.handleChange} value={field.state.value} />
                                                </field.FormControl>
                                                <field.FormMessage />
                                            </field.FormItem>
                                        )}
                                    </form.AppField>

                                    <form.Subscribe selector={(state) => state.values.model}>
                                        {(model) => {
                                            const selectedModel = findModelById(models, model);

                                            if (!selectedModel) {
                                                return null;
                                            }

                                            return (
                                                <>
                                                    <form.AppField name="reasoningEffort">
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

                                {/* Settings Preview */}
                                <form.Subscribe
                                    selector={(state) => {
                                        return {
                                            enabledFeatures: state.values.enabledFeatures,
                                            model: state.values.model,
                                            reasoningEffort: state.values.reasoningEffort,
                                        };
                                    }}
                                >
                                    {({ enabledFeatures, model, reasoningEffort }) => {
                                        const selectedModel = findModelById(models, model);

                                        if (!model && reasoningEffort === undefined && enabledFeatures.length === 0) {
                                            return null;
                                        }

                                        // A saved effort the replacement of a retired model cannot take is not promised here.
                                        const effortApplies = promptEffortApplies(model, reasoningEffort, models);
                                        // The features follow the same cut and de-duplication as applying the prompt.
                                        const shownFeatures = promptFeaturesToApply(model, enabledFeatures, models) ?? [];

                                        const effortMessage = reasoningEffort === undefined ? undefined : EFFORT_LABEL_MESSAGES[reasoningEffort];
                                        const effortLabel = effortMessage ? i18n._(effortMessage) : t`Custom`;

                                        return (
                                            <div className="surface-well rounded-lg p-3 text-sm">
                                                <p className="font-medium">{t`This prompt will configure:`}</p>
                                                <ul className="mt-1 list-disc space-y-1 pl-5">
                                                    {model && <li>{t`Model: ${selectedModel?.name || model}`}</li>}
                                                    {reasoningEffort !== undefined && effortApplies && <li>{t`Reasoning: ${effortLabel}`}</li>}
                                                    {shownFeatures.length > 0 && <li>{t`Features: ${shownFeatures.join(", ")}`}</li>}
                                                </ul>
                                            </div>
                                        );
                                    }}
                                </form.Subscribe>
                            </div>
                        </div>

                        {/* Variable definitions - collapsible */}
                        <form.Subscribe
                            selector={(state) => {
                                return {
                                    content: state.values.content,
                                    variables: state.values.variables,
                                };
                            }}
                        >
                            {({ content, variables }) => {
                                const syncedVariables = syncVariablesWithContent(content, variables);

                                if (syncedVariables.length === 0) {
                                    return null;
                                }

                                return (
                                    <Collapsible onOpenChange={setVariablesOpen} open={variablesOpen}>
                                        <CollapsibleTrigger
                                            render={
                                                <Button className="w-full justify-between" type="button" variant="outline">
                                                    <span>
                                                        {t`Configure Variables`} ({syncedVariables.length})
                                                    </span>
                                                    <CaretDownIcon className={`size-4 transition-transform ${variablesOpen ? "rotate-180" : ""}`} />
                                                </Button>
                                            }
                                        />
                                        <CollapsibleContent className="pt-3">
                                            <form.AppField name="variables">
                                                {(field) => <VariableDefinitions onChange={field.handleChange} variables={syncedVariables} />}
                                            </form.AppField>
                                        </CollapsibleContent>
                                    </Collapsible>
                                );
                            }}
                        </form.Subscribe>
                    </DialogPanel>
                    <DialogFooter className="border-border/50 border-t" variant="bare">
                        <Button onClick={onClose} type="button" variant="outline">
                            {t`Cancel`}
                        </Button>
                        <form.Subscribe
                            selector={(state) => {
                                return { canSubmit: state.canSubmit, isSubmitting: state.isSubmitting, model: state.values.model };
                            }}
                        >
                            {({ canSubmit, isSubmitting, model }) => {
                                const submitLabel = editingPrompt ? t`Update Prompt` : t`Create Prompt`;

                                return (
                                    // A chosen model is not saved before it can be checked against the list.
                                    <DialogAction disabled={isSubmitting || !canSubmit || (!!model && !modelsSettled)} shortcut="mod-enter" type="submit">
                                        {isSubmitting ? t`Saving...` : submitLabel}
                                    </DialogAction>
                                );
                            }}
                        </form.Subscribe>
                    </DialogFooter>
                </form>
            </DialogContent>
        </form.AppForm>
    );
};

const PromptFormDialog = ({ editingPrompt, onClose, onSubmit, open }: PromptFormDialogProps) => (
    <Dialog onOpenChange={(nextOpen) => !nextOpen && onClose()} open={open}>
        <PromptFormDialogBody editingPrompt={editingPrompt} key={`${String(open)}|${editingPrompt?._id ?? "new"}`} onClose={onClose} onSubmit={onSubmit} />
    </Dialog>
);

export default PromptFormDialog;
